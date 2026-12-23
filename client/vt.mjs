/**
 * vt.mjs - a small VT100/xterm screen model for the rsh client.
 *
 * The remote console is drawn with cursor addressing, so the client cannot use
 * the phone terminal's own scrollback. This keeps a screen grid plus the lines
 * that scrolled off the top, which is what `rsh` scrolls through when you press
 * Ctrl+Up / Ctrl+Down.
 *
 * Deliberately only what a console needs: printable text (with wide and
 * combining characters), CR/LF/BS/TAB, cursor addressing and movement, erase,
 * insert/delete, scroll regions, SGR colours, save/restore cursor. Everything
 * else (OSC titles, private modes, mouse, ...) is skipped.
 */

const BLANK = { ch: ' ', sgr: '' };
const SGR_RESET = '';

function isWide(cp) {
  return (cp >= 0x1100 && cp <= 0x115f)
    || (cp >= 0x2e80 && cp <= 0x303e)
    || (cp >= 0x3041 && cp <= 0x33ff)
    || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x4e00 && cp <= 0x9fff)
    || (cp >= 0xa000 && cp <= 0xa4cf)
    || (cp >= 0xac00 && cp <= 0xd7a3)
    || (cp >= 0xf900 && cp <= 0xfaff)
    || (cp >= 0xfe30 && cp <= 0xfe6f)
    || (cp >= 0xff00 && cp <= 0xff60)
    || (cp >= 0xffe0 && cp <= 0xffe6)
    || (cp >= 0x1f300 && cp <= 0x1f64f)
    || (cp >= 0x1f900 && cp <= 0x1f9ff)
    || (cp >= 0x20000 && cp <= 0x3fffd);
}

function isZeroWidth(cp) {
  return (cp >= 0x0300 && cp <= 0x036f)
    || (cp >= 0x200b && cp <= 0x200f)
    || cp === 0xfeff
    || (cp >= 0xfe00 && cp <= 0xfe0f);
}

export class VirtualScreen {
  /**
   * @param {number} cols
   * @param {number} rows
   * @param {{scrollbackMax?: number}} [opts]
   */
  constructor(cols, rows, opts = {}) {
    this.cols = Math.max(20, cols | 0);
    this.rows = Math.max(5, rows | 0);
    this.scrollbackMax = Number.isFinite(opts.scrollbackMax) ? opts.scrollbackMax : 2000;
    this.decoder = new TextDecoder('utf-8');
    this.reset();
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  reset() {
    this.screen = this.blankGrid(this.cols, this.rows);
    this.scrollback = [];
    this.row = 0;
    this.col = 0;
    this.wrapPending = false;
    this.attr = { bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false, fg: null, bg: null };
    this.sgr = '';
    this.scrollTop = 0;
    this.scrollBottom = this.rows - 1;
    this.cursorVisible = true;
    this.saved = null;
    this.state = 'ground';
    this.csi = { params: '', inter: '' };
    this.osc = '';
    this.dcs = '';
  }

  blankGrid(cols, rows) {
    const grid = new Array(rows);
    for (let r = 0; r < rows; r += 1) grid[r] = this.blankLine(cols);
    return grid;
  }

  blankLine(cols) {
    const line = new Array(cols);
    for (let c = 0; c < cols; c += 1) line[c] = BLANK;
    return line;
  }

  /** Phone rotated / keyboard opened: keep the text, refit the grid. */
  resize(cols, rows) {
    const c = Math.max(20, cols | 0);
    const r = Math.max(5, rows | 0);
    if (c === this.cols && r === this.rows) return;
    if (c === this.cols) {
      // same width: copy the rows that still fit (what the console does when
      // only the height changes)
      const old = this.screen;
      const grid = this.blankGrid(c, r);
      for (let i = 0; i < Math.min(old.length, r); i += 1) {
        const src = old[i];
        const dst = grid[i];
        for (let x = 0; x < Math.min(src.length, c); x += 1) dst[x] = src[x];
        if (src.wrapped) dst.wrapped = true;
      }
      this.rows = r;
      this.screen = grid;
      this.scrollTop = 0;
      this.scrollBottom = r - 1;
      this.row = Math.min(this.row, r - 1);
      this.col = Math.min(this.col, c - 1);
      this.wrapPending = false;
      return;
    }
    this.reflow(c, r);
  }

  /**
   * Width change (rotation, pinch-to-zoom): re-wrap the transcript the way the
   * console and the terminal do. Soft-wrapped rows are joined back into their
   * logical line and split at the new width; hard line breaks stay. Nothing
   * is cut off: rows that no longer fit scroll into the scrollback, and the
   * cursor keeps its place in the text.
   */
  reflow(cols, rows) {
    const oldCols = this.cols;
    const oldScroll = this.scrollback;
    const oldScreen = this.screen;
    const all = oldScroll.concat(oldScreen);
    const cursorIdx = oldScroll.length + this.row;            // transcript row holding the cursor
    const cursorOffsetInRow = Math.min(oldCols, this.col + (this.wrapPending ? 1 : 0));
    const isBlank = (cell) => !cell || !cell.ch || cell.ch === ' ';

    const out = [];                                           // reflowed rows
    let cur = null;
    const startLine = () => { cur = { cells: new Array(cols).fill(BLANK), len: 0, wrapped: false }; out.push(cur); return cur; };
    const emit = (cell) => {
      if (cur.len >= cols) { cur.wrapped = true; startLine(); }
      const pos = { row: out.length - 1, col: cur.len };
      cur.cells[cur.len] = cell;
      cur.len += 1;
      return pos;
    };
    let cursorPos = null;
    let i = 0;
    while (i < all.length) {
      const startIdx = i;
      const cells = [];
      let cursorOffset = -1;
      for (;;) {
        const line = all[i];
        let take = line ? Math.min(oldCols, line.length) : 0;
        if (i === cursorIdx) {
          cursorOffset = cells.length + cursorOffsetInRow;
          // the cursor row: keep the text and the cells up to the cursor,
          // drop the blank tail the grid pads with
          let end = take;
          while (end > 0 && isBlank(line[end - 1])) end -= 1;
          take = Math.max(end, cursorOffsetInRow);
        } else if (!line || !line.wrapped) {
          while (take > 0 && isBlank(line[take - 1])) take -= 1;
        }
        for (let x = 0; x < take; x += 1) cells.push(line[x] || BLANK);
        i += 1;
        if (!line || !line.wrapped || i >= all.length) break;
      }
      // empty rows after the cursor are only the screen's padding
      if (cursorOffset < 0 && startIdx > cursorIdx && cells.every(isBlank)) continue;
      startLine();
      for (let k = 0; k < cells.length; k += 1) {
        const pos = emit(cells[k]);
        if (cursorOffset === k) cursorPos = pos;
      }
      if (cursorOffset === cells.length && cursorOffset >= 0) {
        cursorPos = cur.len >= cols ? { row: out.length, col: 0 } : { row: out.length - 1, col: cur.len };
      }
    }
    if (!out.length) startLine();
    if (!cursorPos) cursorPos = { row: 0, col: 0 };

    // the last `rows` lines are the screen, everything before is scrollback
    const wanted = Math.max(out.length, cursorPos.row + 1, rows);
    const lines = out.map((row) => { const l = row.cells; if (row.wrapped) l.wrapped = true; return l; });
    while (lines.length < wanted) lines.push(this.blankLine(cols));        // padding below the content
    const firstScreen = wanted - rows;
    this.scrollback = lines.slice(0, firstScreen);
    while (this.scrollback.length > this.scrollbackMax) this.scrollback.shift();
    this.screen = lines.slice(firstScreen);
    this.cols = cols;
    this.rows = rows;
    this.scrollTop = 0;
    this.scrollBottom = rows - 1;
    this.row = clamp(cursorPos.row - firstScreen, 0, rows - 1);
    this.col = clamp(cursorPos.col, 0, cols - 1);
    this.wrapPending = false;
  }

  // -------------------------------------------------------------------------
  // feeding output
  // -------------------------------------------------------------------------

  /** @param {Buffer|Uint8Array|string} chunk */
  feed(chunk) {
    const text = typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    for (const ch of text) this.step(ch);
  }

  step(ch) {
    const code = ch.codePointAt(0);
    switch (this.state) {
      case 'ground':
        if (code === 0x1b) { this.state = 'esc'; return; }
        this.control(code);
        return;
      case 'esc':
        this.escape(ch, code);
        return;
      case 'csi':
        this.csiChar(ch, code);
        return;
      case 'osc':
        if (code === 0x07) { this.state = 'ground'; return; }
        if (code === 0x1b) { this.state = 'osc_esc'; return; }
        return;
      case 'osc_esc':
        this.state = 'ground';
        return;
      case 'dcs':
        if (code === 0x1b) this.state = 'dcs_esc';
        return;
      case 'dcs_esc':
        this.state = code === 0x5c ? 'ground' : 'dcs';
        return;
      case 'charset':
        this.state = 'ground';
        return;
      default:
        this.state = 'ground';
    }
  }

  control(code) {
    if (code === 0x0a || code === 0x0b || code === 0x0c) { this.lineFeed(); return; }  // LF VT FF
    if (code === 0x0d) { this.col = 0; this.wrapPending = false; return; }              // CR
    if (code === 0x08) { if (this.col > 0) this.col -= 1; this.wrapPending = false; return; }  // BS
    if (code === 0x09) { const next = (Math.floor(this.col / 8) + 1) * 8; this.col = Math.min(this.cols - 1, next); return; } // TAB
    if (code === 0x07 || code < 0x20) return;                                          // BEL and the rest
    this.print(code);
  }

  escape(ch, code) {
    this.state = 'ground';
    switch (ch) {
      case '[':
        this.state = 'csi';
        this.csi = { params: '', inter: '' };
        return;
      case ']':
        this.state = 'osc';
        return;
      case '(': case ')': case '*': case '+': case '#':
        this.state = 'charset';
        return;
      case 'P': case '^': case '_': case 'X':
        this.state = 'dcs';
        return;
      case '7':
        this.saved = { row: this.row, col: this.col, attr: { ...this.attr }, sgr: this.sgr };
        return;
      case '8':
        if (this.saved) {
          this.row = Math.min(this.saved.row, this.rows - 1);
          this.col = Math.min(this.saved.col, this.cols - 1);
          this.attr = { ...this.saved.attr };
          this.sgr = this.saved.sgr;
        }
        return;
      case 'D':                                    // index
        this.lineFeed();
        return;
      case 'M':                                    // reverse index
        if (this.row === this.scrollTop) this.scrollDown(1);
        else if (this.row > 0) this.row -= 1;
        return;
      case 'E':                                    // next line
        this.col = 0;
        this.lineFeed();
        return;
      case 'c':                                    // full reset
        this.reset();
        return;
      default:
        return;
    }
  }

  csiChar(ch, code) {
    if (code >= 0x30 && code <= 0x3f) { this.csi.params += ch; return; }
    if (code >= 0x20 && code <= 0x2f) { this.csi.inter += ch; return; }
    if (code < 0x40 || code > 0x7e) { this.state = 'ground'; return; }
    this.state = 'ground';
    this.csiDispatch(ch);
  }

  // -------------------------------------------------------------------------
  // CSI commands
  // -------------------------------------------------------------------------

  params(defaultValue = 1) {
    const raw = this.csi.params;
    if (!raw) return [defaultValue];
    return raw.split(';').map((p) => (p === '' ? defaultValue : Number.parseInt(p, 10)));
  }

  csiDispatch(final) {
    const privateMode = this.csi.params.startsWith('?');
    if (privateMode) {
      // DEC private: cursor show/hide is the only one worth remembering
      if (final === 'h' || final === 'l') {
        const nums = this.csi.params.slice(1).split(';').map((n) => Number.parseInt(n, 10));
        if (nums.includes(25)) this.cursorVisible = final === 'h';
      }
      return;
    }

    // SGR and DECSC do not move the cursor: a wrap that is pending because the
    // last column was just filled has to survive them (PSReadLine puts a
    // colour change between the last cell and the character that wraps)
    if (final === 'm') { this.sgrCommand(this.csi.params); return; }
    if (final === 's') { this.saved = { row: this.row, col: this.col, attr: { ...this.attr }, sgr: this.sgr }; return; }

    switch (final) {
      case 'A': this.row = Math.max(this.scrollTop, this.row - this.params()[0]); break;
      case 'B': this.row = Math.min(this.scrollBottom, this.row + this.params()[0]); break;
      case 'C': this.col = Math.min(this.cols - 1, this.col + this.params()[0]); break;
      case 'D': this.col = Math.max(0, this.col - this.params()[0]); break;
      case 'E': this.col = 0; this.row = Math.min(this.scrollBottom, this.row + this.params()[0]); break;
      case 'F': this.col = 0; this.row = Math.max(this.scrollTop, this.row - this.params()[0]); break;
      case 'G': case '`': this.col = clamp(this.params()[0] - 1, 0, this.cols - 1); break;
      case 'd': this.row = clamp(this.params()[0] - 1, 0, this.rows - 1); break;
      case 'H': case 'f': {
        // ESC[H means ESC[1;1H, ESC[7H means ESC[7;1H - missing parts are 1
        const p = this.params();
        const r = p[0] === undefined ? 1 : p[0];
        const c = p[1] === undefined ? 1 : p[1];
        this.row = clamp(r - 1, 0, this.rows - 1);
        this.col = clamp(c - 1, 0, this.cols - 1);
        break;
      }
      case 'J': this.eraseDisplay(this.params(0)[0]); break;
      case 'K': this.eraseLine(this.params(0)[0]); break;
      case 'L': this.insertLines(this.params()[0]); break;
      case 'M': this.deleteLines(this.params()[0]); break;
      case 'P': this.deleteChars(this.params()[0]); break;
      case '@': this.insertChars(this.params()[0]); break;
      case 'X': this.eraseChars(this.params()[0]); break;
      case 'S': this.scrollUp(this.params()[0]); break;
      case 'T': this.scrollDown(this.params()[0]); break;
      case 'm': this.sgrCommand(this.csi.params); break;
      case 'r': {
        const [top, bottom] = this.params();
        const t = clamp((top || 1) - 1, 0, this.rows - 1);
        const b = clamp((bottom || this.rows) - 1, 0, this.rows - 1);
        if (t < b) { this.scrollTop = t; this.scrollBottom = b; }
        this.row = 0;
        this.col = 0;
        break;
      }
      case 's': this.saved = { row: this.row, col: this.col, attr: { ...this.attr }, sgr: this.sgr }; break;
      case 'u':
        if (this.saved) {
          this.row = Math.min(this.saved.row, this.rows - 1);
          this.col = Math.min(this.saved.col, this.cols - 1);
          this.attr = { ...this.saved.attr };
          this.sgr = this.saved.sgr;
        }
        break;
      default:
        break;
    }
    this.wrapPending = false;
  }

  // -------------------------------------------------------------------------
  // printing
  // -------------------------------------------------------------------------

  print(code) {
    const width = isZeroWidth(code) ? 0 : (isWide(code) ? 2 : 1);
    if (width === 0) {
      // combining mark: stick it on the cell to the left
      const c = this.col > 0 ? this.col - 1 : 0;
      const cell = this.screen[this.row][c];
      if (cell && cell.ch) this.screen[this.row][c] = { ch: cell.ch + String.fromCodePoint(code), sgr: cell.sgr };
      return;
    }

    if (this.wrapPending || this.col + width > this.cols) {
      // the text continues on the next row: remember that this row was
      // soft-wrapped, so a width change can join and re-split it
      if (this.screen[this.row]) this.screen[this.row].wrapped = true;
      this.col = 0;
      this.lineFeed();
    }
    this.wrapPending = false;

    const line = this.screen[this.row];
    line[this.col] = { ch: String.fromCodePoint(code), sgr: this.sgr };
    if (width === 2 && this.col + 1 < this.cols) {
      line[this.col + 1] = { ch: '', sgr: this.sgr };   // continuation cell
    }
    this.col += width;
    if (this.col >= this.cols) {
      this.col = this.cols - 1;
      this.wrapPending = true;
    }
  }

  lineFeed() {
    this.wrapPending = false;
    if (this.row === this.scrollBottom) this.scrollUp(1);
    else if (this.row < this.rows - 1) this.row += 1;
  }

  scrollUp(n) {
    for (let i = 0; i < n; i += 1) {
      if (this.scrollTop === 0) {
        // the line leaving the top of the screen becomes scrollback
        this.scrollback.push(this.screen[0]);
        if (this.scrollback.length > this.scrollbackMax) this.scrollback.shift();
      }
      for (let r = this.scrollTop; r < this.scrollBottom; r += 1) this.screen[r] = this.screen[r + 1];
      this.screen[this.scrollBottom] = this.blankLine(this.cols);
    }
  }

  scrollDown(n) {
    for (let i = 0; i < n; i += 1) {
      for (let r = this.scrollBottom; r > this.scrollTop; r -= 1) this.screen[r] = this.screen[r - 1];
      this.screen[this.scrollTop] = this.blankLine(this.cols);
    }
  }

  insertLines(n) {
    if (this.row < this.scrollTop || this.row > this.scrollBottom) return;
    for (let i = 0; i < n; i += 1) {
      for (let r = this.scrollBottom; r > this.row; r -= 1) this.screen[r] = this.screen[r - 1];
      this.screen[this.row] = this.blankLine(this.cols);
    }
  }

  deleteLines(n) {
    if (this.row < this.scrollTop || this.row > this.scrollBottom) return;
    for (let i = 0; i < n; i += 1) {
      for (let r = this.row; r < this.scrollBottom; r += 1) this.screen[r] = this.screen[r + 1];
      this.screen[this.scrollBottom] = this.blankLine(this.cols);
    }
  }

  insertChars(n) {
    const line = this.screen[this.row];
    for (let i = 0; i < n; i += 1) {
      line.splice(this.col, 0, BLANK);
      line.pop();
    }
  }

  deleteChars(n) {
    const line = this.screen[this.row];
    for (let i = 0; i < n; i += 1) {
      line.splice(this.col, 1);
      line.push(BLANK);
    }
  }

  eraseChars(n) {
    const line = this.screen[this.row];
    for (let i = 0; i < n && this.col + i < this.cols; i += 1) line[this.col + i] = BLANK;
  }

  eraseLine(mode) {
    const line = this.screen[this.row];
    if (mode === 0) { for (let i = this.col; i < this.cols; i += 1) line[i] = BLANK; line.wrapped = false; }
    else if (mode === 1) { for (let i = 0; i <= Math.min(this.col, this.cols - 1); i += 1) line[i] = BLANK; line.wrapped = false; }
    else if (mode === 2) { this.screen[this.row] = this.blankLine(this.cols); }
  }

  eraseDisplay(mode) {
    if (mode === 0) {
      this.eraseLine(0);
      for (let r = this.row + 1; r < this.rows; r += 1) this.screen[r] = this.blankLine(this.cols);
    } else if (mode === 1) {
      this.eraseLine(1);
      for (let r = 0; r < this.row; r += 1) this.screen[r] = this.blankLine(this.cols);
    } else if (mode === 2 || mode === 3) {
      this.screen = this.blankGrid(this.cols, this.rows);
      if (mode === 3) this.scrollback = [];
    }
  }

  // -------------------------------------------------------------------------
  // SGR
  // -------------------------------------------------------------------------

  sgrCommand(raw) {
    const parts = raw === '' ? ['0'] : raw.split(';').map((p) => (p === '' ? 0 : Number.parseInt(p, 10)));
    for (let i = 0; i < parts.length; i += 1) {
      const p = parts[i];
      if (p === 0) this.attr = { bold: false, dim: false, italic: false, underline: false, inverse: false, strike: false, fg: null, bg: null };
      else if (p === 1) this.attr.bold = true;
      else if (p === 2) this.attr.dim = true;
      else if (p === 3) this.attr.italic = true;
      else if (p === 4) this.attr.underline = true;
      else if (p === 7) this.attr.inverse = true;
      else if (p === 9) this.attr.strike = true;
      else if (p === 22) { this.attr.bold = false; this.attr.dim = false; }
      else if (p === 23) this.attr.italic = false;
      else if (p === 24) this.attr.underline = false;
      else if (p === 27) this.attr.inverse = false;
      else if (p === 29) this.attr.strike = false;
      else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) this.attr.fg = String(p);
      else if (p === 39) this.attr.fg = null;
      else if ((p >= 40 && p <= 47) || (p >= 100 && p <= 107)) this.attr.bg = String(p);
      else if (p === 49) this.attr.bg = null;
      else if (p === 38 || p === 48) {
        const target = p === 38 ? 'fg' : 'bg';
        const mode = parts[i + 1];
        if (mode === 5) { this.attr[target] = `${p};5;${parts[i + 2]}`; i += 2; }
        else if (mode === 2) { this.attr[target] = `${p};2;${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`; i += 4; }
      }
    }
    this.sgr = this.buildSgr();
  }

  buildSgr() {
    const codes = [];
    if (this.attr.bold) codes.push('1');
    if (this.attr.dim) codes.push('2');
    if (this.attr.italic) codes.push('3');
    if (this.attr.underline) codes.push('4');
    if (this.attr.inverse) codes.push('7');
    if (this.attr.strike) codes.push('9');
    if (this.attr.fg) codes.push(this.attr.fg);
    if (this.attr.bg) codes.push(this.attr.bg);
    return codes.length ? `\x1b[${codes.join(';')}m` : SGR_RESET;
  }

  // -------------------------------------------------------------------------
  // rendering
  // -------------------------------------------------------------------------

  renderRow(line, cols = this.cols) {
    let end = Math.min(line.length, cols);
    while (end > 0) {
      const cell = line[end - 1];
      if (cell.ch === ' ' && cell.sgr === '') end -= 1;
      else break;
    }
    let out = '';
    let sgr = '';
    for (let i = 0; i < end; i += 1) {
      const cell = line[i];
      if (!cell.ch) continue;                       // continuation cell of a wide char
      if (cell.sgr !== sgr) {
        out += '\x1b[0m' + cell.sgr;
        sgr = cell.sgr;
      }
      out += cell.ch;
    }
    if (sgr) out += '\x1b[0m';
    return out;
  }

  /** ANSI to put the cursor back where the console has it (+ cursor visibility). */
  cursorTail(cols = this.cols) {
    let out = `\x1b[${this.row + 1};${Math.min(cols, this.col + 1)}H`;
    out += this.cursorVisible ? '\x1b[?25h' : '\x1b[?25l';
    return out;
  }

  /** The live screen as it should look right now (clears, draws, places cursor). */
  renderLive() {
    let out = '\x1b[0m\x1b[H\x1b[2J';
    for (let r = 0; r < this.rows; r += 1) {
      if (r > 0) out += '\r\n';
      out += this.renderRow(this.screen[r]);
    }
    out += this.cursorTail();
    return out;
  }

  // ---- viewport windows (the soft keyboard shrinks the visible rows) ------
  //
  // The console screen can be taller than the part of the terminal that is
  // left above the soft keyboard. The phone then shows a window of
  // `viewRows` lines that ends at the cursor line: on a fresh console the
  // prompt sits right below the banner (top of the screen), and it has to
  // stay visible, not the blank rows under it. Window positions are global
  // line numbers (scrollback + screen), so the terminal's transcript and the
  // window stay in step.

  /** Global line shown on the first window row for a `viewRows`-row window. */
  windowStart(viewRows = this.rows) {
    const rows = clamp(Math.round(viewRows), 1, this.rows);
    const cursor = this.scrollback.length + this.row;
    return clamp(cursor - rows + 1, 0, this.scrollback.length + this.screen.length - rows);
  }

  /** One line of the whole transcript (0 = oldest scrollback line). */
  lineAt(index) {
    const sb = this.scrollback.length;
    return index < sb ? this.scrollback[index] : this.screen[index - sb];
  }

  /** True if transcript line `index` has no printable content. */
  lineBlank(index) {
    const line = this.lineAt(index);
    if (!line) return true;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i].ch;
      if (ch && ch !== ' ') return false;
    }
    return true;
  }

  /** Cursor placement for a window whose first line is the global line `start`. */
  windowCursor(start, viewRows = this.rows, cols = this.cols) {
    const rows = clamp(Math.round(viewRows), 1, this.rows);
    const r = this.scrollback.length + this.row - start;
    if (r < 0 || r >= rows) return '\x1b[?25l';
    return `\x1b[${r + 1};${Math.min(cols, this.col + 1)}H` +
      (this.cursorVisible ? '\x1b[?25h' : '\x1b[?25l');
  }

  /**
   * The live view as the phone sees it when only `viewRows` rows fit: a
   * window ending at the cursor line. Clears, draws, places the cursor; never
   * writes more rows than fit, so it cannot scroll the terminal.
   */
  renderView(viewRows = this.rows, cols = this.cols) {
    const rows = clamp(Math.round(viewRows), 1, this.rows);
    const start = this.windowStart(rows);
    let out = '\x1b[0m\x1b[H\x1b[2J';
    for (let i = 0; i < rows; i += 1) {
      if (i > 0) out += '\r\n';
      out += this.renderRow(this.lineAt(start + i), cols);
    }
    out += this.windowCursor(start, rows, cols);
    return out;
  }

  /** One line of a scrollback entry (or screen row) as printable text. */
  renderLine(line, cols = this.cols) {
    return this.renderRow(line, cols);
  }

  /** Total lines available to scroll through (scrollback + screen). */
  totalLines() {
    return this.scrollback.length + this.screen.length;
  }

  /** How far up the scrollback goes when the last line is at the bottom. */
  maxScrollOffset(viewRows = this.rows - 1) {
    return Math.max(0, this.totalLines() - Math.max(1, viewRows));
  }

  /**
   * A window into scrollback + screen with a status line, for `offset` lines
   * above the live view (0 would be the live view itself).
   */
  renderScroll(offset, rows = this.rows, cols = this.cols, pending = false) {
    const all = this.scrollback.concat(this.screen);
    const total = all.length;
    const viewRows = Math.max(1, rows - 1);
    const maxOffset = Math.max(0, total - viewRows);
    const off = Math.min(Math.max(0, offset), maxOffset);
    const end = total - off;
    const start = Math.max(0, end - viewRows);

    let out = '\x1b[0m\x1b[H\x1b[2J';
    for (let i = 0; i < viewRows; i += 1) {
      if (i > 0) out += '\r\n';
      const line = all[start + i];
      if (line) out += this.renderRow(line, cols);
    }

    const suffix = pending ? '  [new output below]' : '';
    const label = off === 0
      ? ` rsh: live - Ctrl+Up to scroll back, any other key returns${suffix} `
      : ` rsh scroll  ${off} line${off === 1 ? '' : 's'} up  (${start + 1}-${Math.min(end, total)} of ${total})  Ctrl+Up/Down: line  Ctrl+PgUp/PgDn: page  q: back to live${suffix} `;
    const clipped = label.length > cols ? label.slice(0, cols) : label;
    out += `\x1b[${rows};1H\x1b[0m\x1b[7m${clipped}${' '.repeat(Math.max(0, cols - clipped.length))}\x1b[0m\x1b[?25l`;
    return { text: out, start, end, total, offset: off, maxOffset };
  }
}

function clamp(value, min, max) {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
