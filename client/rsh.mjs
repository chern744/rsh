#!/usr/bin/env node
/**
 * rsh - remote shell client for Termux.
 *
 *   rsh                    interactive PowerShell on your laptop (session "main")
 *   rsh <command...>       run one command on the laptop and print its output
 *   rsh --login            store the security token (prompts, hidden input)
 *   rsh --sessions         list shells running on the laptop
 *
 * Talks to wss://rsh.proksycloud.stream (override with --url or RSH_URL).
 * Needs Node 22+ (global WebSocket). Install: bash install.sh
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { VirtualScreen } from './vt.mjs';

const VERSION = '1.4.4';
const PROTOCOL = 3;
const DEFAULT_URL = process.env.RSH_URL || 'wss://rsh.proksycloud.stream';
const DEFAULT_SESSION = 'main';

const CONFIG_DIR = process.env.RSH_CONFIG_DIR || path.join(os.homedir(), '.config', 'rsh');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

const HELP = `rsh ${VERSION} - remote shell for your laptop (via ${DEFAULT_URL})

Usage:
  rsh                          interactive PowerShell on the laptop
  rsh <command...>             run one command on the laptop
  rsh -C <dir> <command...>    run the command in <dir>

Options:
  -C, --cwd <dir>        working directory for a one-shot command
  -s, --shell <exe>      shell for the interactive session (default powershell.exe)
  -S, --session <name>   named shell to open or re-attach to (default "${DEFAULT_SESSION}")
      --sessions         list the shells alive on the laptop
      --kill-session <name>  stop a shell on the laptop
      --jobs             list background commands (one-shot jobs) on the laptop
      --job <id>         print a job's output and exit code (waits if it is still running)
      --kill-job <id>    stop a background job
  -u, --url <url>        bridge endpoint (default ${DEFAULT_URL})
      --login [token]    prompt for the security token and store it (validated)
      --logout           delete the stored security token
      --alt-screen       draw on the alternate screen instead of inline (no native scrollback)
      --scrollback <n>   lines kept for the Ctrl+Up view (default 2000)
      --no-scroll        no scrollback at all; Ctrl+Up/Down go to the laptop
      --no-reconnect     exit instead of re-attaching when the link drops
  -V, --version          client and server version
  -h, --help             this text

Everything keeps running on the laptop when the connection breaks:
  * interactive shell - the client re-attaches automatically when the link is back
  * one-shot command  - it becomes a background job; 'rsh --job <id>' picks it up

Interactive keys:
  Ctrl+C   interrupts the command running on the laptop
  Ctrl+]   detach - the shell keeps running on the laptop; 'rsh' re-attaches
  exit     ends the shell on the laptop

Scrolling:
  Just swipe - the session is drawn inline on the normal screen, so the
  terminal's own scrollback holds every line that scrolled off the top.
  rsh also has a built-in viewer:
  Ctrl+Up / Ctrl+Down        scroll one line (Ctrl+Up starts it)
  Ctrl+PgUp / Ctrl+PgDn      scroll one page
  in the viewer:  k/j or arrows - line   b/space or PgUp/PgDn - page
                  g/G or Home/End - top/bottom   q / Esc / Ctrl+C - back to live
  (--alt-screen draws on the alternate screen instead; then only the viewer
   scrolls, because the terminal has no scrollback there)

Soft keyboard:
  Opening the keyboard only changes how much of the console fits on the
  screen: the phone shows the rows that end at the cursor line, so the prompt
  stays right above the keyboard even when it sits near the top of a fresh
  console. The console itself is not resized, so nothing scrolls away,
  nothing is lost and closing the keyboard shows the hidden rows again.

The security token is asked for at start. Press Enter to reuse the stored one.
`;

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

function loadConfig() {
  const cfg = { url: DEFAULT_URL, token: '' };
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (typeof parsed.url === 'string' && parsed.url) cfg.url = parsed.url;
    if (typeof parsed.token === 'string') cfg.token = parsed.token;
  } catch { /* first run */ }
  if (process.env.RSH_URL) cfg.url = process.env.RSH_URL;
  if (process.env.RSH_TOKEN) cfg.token = process.env.RSH_TOKEN;
  return cfg;
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ url: cfg.url, token: cfg.token }, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// terminal input
// ---------------------------------------------------------------------------

function promptHidden(question) {
  return new Promise((resolve) => {
    process.stderr.write(question);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.resume();
      const onData = (chunk) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          stdin.removeListener('data', onData);
          resolve(buf.slice(0, nl).trim());
        }
      };
      const onEnd = () => {
        stdin.removeListener('data', onData);
        resolve(buf.trim());
      };
      stdin.on('data', onData);
      stdin.once('end', onEnd);
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const finish = (result) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      resolve(result);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(value);
        if (ch === '\x03') { stdin.setRawMode(false); process.stderr.write('\n'); process.exit(130); }
        if (ch === '\x7f' || ch === '\b') { value = value.slice(0, -1); continue; }
        if (ch === '\x15') { value = ''; continue; }       // Ctrl+U
        if (ch < ' ') continue;
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * Keystrokes -> laptop console, with one twist: ConPTY asks the local
 * terminal questions (device attributes, cursor position, colours, ...) and
 * the terminal answers on stdin. Those answers must NOT be typed into the
 * remote shell, so they are recognised and dropped here. Real key sequences
 * (arrows, Tab, PgUp, F-keys) pass through.
 */
class TerminalInputFilter {
  /**
   * @param {(buf: Buffer) => void} onData     bytes to send to the laptop
   * @param {() => void} onDetach              Ctrl+]
   * @param {(seq: string) => boolean} [onSpecial]  escape sequence handled locally
   * @param {(text: string) => boolean} [onText]    plain text handled locally
   */
  constructor(onData, onDetach, onSpecial = null, onText = null) {
    this.onData = onData;
    this.onDetach = onDetach;
    this.onSpecial = onSpecial;
    this.onText = onText;
    this.buf = Buffer.alloc(0);
    this.timer = null;
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    this.drain(false);
    if (this.buf.length && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain(true);
      }, 80);
    }
  }

  drain(flushing) {
    const out = [];
    let detached = false;
    while (this.buf.length) {
      if (this.buf[0] !== 0x1b) {
        let end = this.buf.indexOf(0x1b);
        if (end === -1) end = this.buf.length;
        const plain = this.buf.subarray(0, end);
        this.buf = this.buf.subarray(end);
        if (plain.includes(0x1d)) { detached = true; break; }   // Ctrl+]
        if (this.onText && this.onText(plain.toString('utf8'))) continue;   // scroll mode
        out.push(plain);
        continue;
      }

      if (this.buf.length < 2) {
        if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
        break;
      }

      const kind = this.buf[1];
      let seq = null;
      let drop = false;

      if (kind === 0x5b) {                                    // ESC [ ... CSI
        let i = 2;
        while (i < this.buf.length && this.buf[i] >= 0x20 && this.buf[i] <= 0x3f) i += 1;
        if (i >= this.buf.length || this.buf[i] < 0x40 || this.buf[i] > 0x7e) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, i + 1);
        drop = isCsiAnswer(seq.toString('latin1'));
      } else if (kind === 0x5d) {                             // ESC ] ... OSC
        const bel = this.buf.indexOf(0x07, 2);
        const st = this.buf.indexOf(Buffer.from([0x1b, 0x5c]), 2);
        let end = -1;
        let total = 0;
        if (bel !== -1 && (st === -1 || bel < st)) { end = bel; total = bel + 1; }
        else if (st !== -1) { end = st; total = st + 2; }
        if (end === -1) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, total);
        drop = /^\x1b\](4|10|11|12|104);/.test(seq.toString('latin1'));
      } else if (kind === 0x50 || kind === 0x5f || kind === 0x5e || kind === 0x58) {
        // DCS / APC / PM / SOS: terminated by ST, always a terminal answer here
        const st = this.buf.indexOf(Buffer.from([0x1b, 0x5c]), 2);
        if (st === -1) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, st + 2);
        drop = true;
      } else if (kind === 0x4f) {                             // ESC O x (SS3)
        if (this.buf.length < 3) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, 3);
        drop = false;
      } else {
        seq = this.buf.subarray(0, 2);                        // Alt+key / bare ESC
        drop = false;
      }

      this.buf = this.buf.subarray(seq.length);
      if (drop) continue;
      if (this.onSpecial && this.onSpecial(seq.toString('latin1'))) continue;   // scroll keys
      out.push(seq);
    }

    for (const part of out) if (part.length) this.onData(part);
    if (detached) this.onDetach();
  }
}

function isCsiAnswer(seq) {
  if (/^\x1b\[[?>]?[0-9;:]*c$/.test(seq)) return true;        // DA1 / DA2 answer
  if (/^\x1b\[[0-9]+;[0-9]+R$/.test(seq)) return true;        // cursor position report
  if (/^\x1b\[8;[0-9]+;[0-9]+t$/.test(seq)) return true;      // window size report
  if (/^\x1b\[\?[0-9;]*\$y$/.test(seq)) return true;          // DECRPM
  if (/^\x1b\[[0-9;]*\$[a-zA-Z]$/.test(seq)) return true;     // mode/report answers
  if (/^\x1b\[[IO]$/.test(seq)) return true;                  // focus in / out
  return false;
}

/**
 * The Windows console host paints with absolute cursor positions (ESC[<row>;<col>H)
 * counted from row 1 of its own screen. If the session is drawn into the middle
 * of the Termux scrollback, every repaint lands on the wrong cells and the
 * cursor jumps around. Running the session on the terminal's alternate screen
 * (like vim or tmux) puts row 1 where the console expects it, and leaving it on
 * exit restores the Termux prompt exactly as it was.
 */
const ENTER_SCREEN = '\x1b[?1049h\x1b[H\x1b[2J';
const LEAVE_SCREEN = '\x1b[?1049l\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[?1l';

function writeOut(text) {
  try { process.stdout.write(text); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// bridge connection
// ---------------------------------------------------------------------------

class Bridge {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.ws = null;
    this.handlers = new Map();
    this.keepalive = null;
  }

  on(type, fn) {
    this.handlers.set(type, fn);
    return this;
  }

  emit(type, payload) {
    const fn = this.handlers.get(type);
    if (fn) fn(payload);
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new Error('this Node has no WebSocket (need Node 22+). Try: pkg install nodejs-lts'));
        return;
      }
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        reject(new Error(`bad endpoint ${this.url}: ${err.message}`));
        return;
      }
      this.ws = ws;
      ws.binaryType = 'arraybuffer';

      const timer = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error('the laptop did not answer in time')); try { ws.close(); } catch { /* ignore */ } }
      }, 20_000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.sendJson({ type: 'auth', token: this.token, protocol: PROTOCOL });
        this.keepalive = setInterval(() => {
          if (ws.readyState === 1) this.sendJson({ type: 'ping' });
        }, 20_000);
      });

      ws.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          let msg = null;
          try { msg = JSON.parse(event.data); } catch { return; }
          if (msg.type === 'ready') {
            if (!settled) { settled = true; resolve(msg); }
            this.emit('ready', msg);
            return;
          }
          this.emit(msg.type, msg);
          return;
        }
        this.emit('data', Buffer.from(event.data));
      });

      ws.addEventListener('close', (event) => {
        clearTimeout(timer);
        this.stopKeepalive();
        const reason = event.reason || '';
        if (!settled) {
          settled = true;
          reject(this.describeClose(event.code, reason));
          return;
        }
        this.emit('close', { code: event.code, reason });
      });
    });
  }

  describeClose(code, reason) {
    // fatal: retrying will not help (wrong token, locked out, laptop full)
    const make = (message, fatal = false) => Object.assign(new Error(message), { code, fatal });
    if (code === 4403) return make('invalid security token - compare with config/security_token.txt on the laptop', true);
    if (code === 4401) return make('the bridge wanted the security token first', true);
    if (code === 429) return make('too many wrong tokens - this device is locked out for 10 minutes', true);
    if (code === 503) return make('the laptop is busy (too many sessions)', true);
    if (code === 1006) return make(`cannot reach ${this.url} - is the tunnel up and is this phone online?`);
    return make(`connection closed (${code}${reason ? ' ' + reason : ''})`);
  }

  stopKeepalive() {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  sendJson(obj) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(buf);
  }

  close() {
    this.stopKeepalive();
    try { if (this.ws) this.ws.close(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// modes
// ---------------------------------------------------------------------------

function fatal(message) {
  process.stderr.write(`rsh: ${message}\n`);
  process.exit(1);
}

async function getToken(cfg) {
  if (cfg.token) return cfg.token;
  const typed = await promptHidden('Security token: ');
  if (!typed) fatal('a security token is required');
  return typed;
}

async function runInteractive(cfg, opts) {
  const token = await getToken(cfg);
  let bridge = null;              // current connection (replaced on reconnect)
  let finished = false;
  let rawEnabled = false;
  let screenActive = false;
  let attached = false;           // console live on the current connection
  let everAttached = false;
  let attempts = 0;
  let reconnectTimer = null;
  let currentSession = opts.session;
  const useAltScreen = opts.altScreen && process.stdout.isTTY;

  const restore = () => {
    if (rawEnabled) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      rawEnabled = false;
    }
    if (screenActive) {
      writeOut(LEAVE_SCREEN);
      screenActive = false;
    } else if (!useAltScreen && everAttached) {
      // inline mode: leave the terminal on a clean line, cursor visible
      writeOut('\x1b[0m\x1b[?25h\r\n');
    }
    if (paintTimer) { clearTimeout(paintTimer); paintTimer = null; }
  };

  const quit = (code) => {
    if (finished) return;
    finished = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (bridge) bridge.close();
    restore();
    process.exit(code);
  };

  process.on('SIGTERM', () => quit(0));
  process.on('SIGHUP', () => quit(0));

  const sendToRemote = (buf) => {
    if (bridge) bridge.sendBinary(new Uint8Array(buf));
  };

  const sendResize = (cols = termCols(), rows = consoleRows) => {
    if (bridge) {
      bridge.sendJson({ type: 'resize', cols, rows });
    }
  };

  let stdinReady = false;

  // ---- screen model + inline painting -------------------------------------
  // ConPTY paints with absolute cursor positions, so it cannot be dumped
  // straight into a terminal that already has content. `vt` reproduces the
  // console locally and the client paints that onto the *normal* screen: the
  // visible rows are rewritten in place, while lines that scroll off the top
  // are pushed into the terminal's own scrollback. That is what makes the
  // phone's native swipe-scrolling work.
  //
  // The model is the console transcript T = vt.scrollback ++ vt.screen, and
  // the phone's terminal (Termux) keeps the same transcript in its scrollback
  // plus screen. The phone's screen shows a window of `viewRows()` lines of
  // T; lines that leave the top of the window are pushed into the terminal's
  // own scrollback with line feeds, so swiping up still has them.
  //
  // The console height (`consoleRows`) is sticky in inline mode. Opening the
  // soft keyboard only shrinks the *window*: the console keeps its size on the
  // laptop, and the phone shows the lines that end at the cursor line (which
  // is where the prompt is - on a fresh console that is near the top of the
  // screen, below the banner, not the bottom). Termux moves the rows that no
  // longer fit into its scrollback, or pulls rows back out of it when the
  // keyboard closes - see onResize, which follows that exactly so the
  // terminal's transcript and the model stay aligned.
  //
  // `handled` is the global line number (0 = oldest line of the transcript
  // model, scrollback + screen) shown on the phone's first screen row. The
  // phone's scrollback holds everything before it; that is how many line
  // feeds to emit when the window moves down.
  let vt = null;
  let handled = 0;
  let consoleRows = Math.max(24, process.stdout.rows || 24);   // height of the remote console
  let lastRows = process.stdout.rows || 24;                    // last terminal height seen
  let staleHistory = false;      // width changed: the terminal reflowed its own scrollback
  let paintTimer = null;
  let scrolling = false;         // key-driven view (Ctrl+Up), works with or without alt screen
  let scrollOffset = 0;
  let newWhileScrolled = false;

  const termRows = () => process.stdout.rows || 24;
  const termCols = () => process.stdout.columns || 80;

  /** Rows of the console the phone can show right now. */
  const viewRows = () => Math.max(1, Math.min(termRows(), vt ? vt.rows : termRows()));

  /** Transcript lines `from` .. `from + count - 1`, separated by CR LF. */
  const drawLines = (from, count, cols) => {
    let out = '';
    for (let i = 0; i < count; i += 1) {
      out += vt.renderRow(vt.lineAt(from + i), cols);
      if (i < count - 1) out += '\r\n';
    }
    return out;
  };

  /**
   * The terminal width changed (rotation, pinch-to-zoom): the terminal
   * re-wrapped its own buffer, so its scrollback no longer matches ours.
   * Empty it (ESC[3J) and rebuild it from the model: the lines that scroll
   * off the screen while writing become its history again.
   */
  const rebuild = () => {
    const h = viewRows();
    const cols = termCols();
    const start = vt.windowStart(h);
    let out = '\x1b[0m\x1b[3J\x1b[H\x1b[2J';
    out += drawLines(0, start + h, cols);
    out += vt.windowCursor(start, h, cols);
    handled = start;
    staleHistory = false;
    process.stdout.write(out);
  };

  /** Push newly scrolled-off lines into the terminal history and repaint the view. */
  const paint = () => {
    if (!vt || scrolling) return;
    if (staleHistory) { rebuild(); return; }
    const h = viewRows();
    const cols = termCols();
    const start = vt.windowStart(h);          // where the window should be now
    const delta = start - handled;            // how far its first line moved
    let out = '';
    if (delta > 0 && delta <= h) {
      // the terminal screen shows the window, so `delta` line feeds at the
      // bottom row push exactly the lines that left the top into its scrollback
      out += `\x1b[${h};1H` + '\r\n'.repeat(delta);
      out += '\x1b[0m\x1b[H\x1b[2J' + drawLines(start, h, cols) + vt.windowCursor(start, h, cols);
    } else if (delta > h) {
      // a burst (or the window jumping down): clear (history is kept) and
      // write from the old window top on - the surplus scrolls into history
      const from = Math.max(0, Math.min(handled, start));
      out += '\x1b[0m\x1b[H\x1b[2J' + drawLines(from, start - from + h, cols) + vt.windowCursor(start, h, cols);
    } else {
      // same place, or the window moved back up: repaint it in place
      out += '\x1b[0m\x1b[H\x1b[2J' + drawLines(start, h, cols) + vt.windowCursor(start, h, cols);
    }
    handled = start;
    process.stdout.write(out);
  };

  /**
   * Rebuild the live view after the screen was taken over (the scroll viewer
   * wrote all over it). Anything that arrived meanwhile is pushed into the
   * terminal history first, then the window is drawn.
   */
  const resync = () => {
    if (!vt) return;
    if (staleHistory) { rebuild(); return; }
    const h = viewRows();
    const cols = termCols();
    const start = vt.windowStart(h);
    const from = Math.max(0, Math.min(handled, start));
    let out = '\x1b[0m\x1b[H\x1b[2J';
    out += drawLines(from, start - from + h, cols);
    out += vt.windowCursor(start, h, cols);
    handled = start;
    process.stdout.write(out);
  };

  const schedulePaint = () => {
    if (useAltScreen) return;                       // alt screen: raw bytes go out directly
    if (paintTimer) return;
    paintTimer = setTimeout(() => {
      paintTimer = null;
      paint();
    }, 12);
  };

  const drawScroll = () => {
    if (!vt) return;
    const view = vt.renderScroll(scrollOffset, termRows(), termCols(), newWhileScrolled);
    scrollOffset = view.offset;
    process.stdout.write(view.text);
  };

  const leaveScroll = () => {
    if (!scrolling) return;
    scrolling = false;
    scrollOffset = 0;
    newWhileScrolled = false;
    if (!vt) return;
    if (useAltScreen) process.stdout.write(vt.renderLive());
    else resync();                     // the scroll view took the screen over: rebuild it
  };

  const scrollAction = (name) => {
    if (!vt) return;
    const page = Math.max(1, termRows() - 2);
    const max = vt.maxScrollOffset(termRows() - 1);
    if (!scrolling) {
      if (name !== 'up' && name !== 'pageup' && name !== 'home') return;   // nothing to scroll into
      if (max === 0) return;                                              // nothing to show
      scrolling = true;
      scrollOffset = 0;
      newWhileScrolled = false;
    }
    if (name === 'up') scrollOffset += 1;
    else if (name === 'down') scrollOffset -= 1;
    else if (name === 'pageup') scrollOffset += page;
    else if (name === 'pagedown') scrollOffset -= page;
    else if (name === 'home') scrollOffset = max;
    else if (name === 'end') scrollOffset = 0;
    scrollOffset = Math.max(0, Math.min(scrollOffset, max));
    if (scrollOffset === 0) { leaveScroll(); return; }
    drawScroll();
  };

  const SCROLL_KEYS = {
    '\x1b[1;5A': 'up',          // Ctrl+Up
    '\x1b[1;5B': 'down',        // Ctrl+Down
    '\x1b[5;5~': 'pageup',      // Ctrl+PgUp
    '\x1b[6;5~': 'pagedown',    // Ctrl+PgDn
    '\x1b[1;3A': 'up',          // Alt+Up
    '\x1b[1;3B': 'down',        // Alt+Down
    '\x1b[5;3~': 'pageup',      // Alt+PgUp
    '\x1b[6;3~': 'pagedown',    // Alt+PgDn
  };
  const SCROLL_MODE_KEYS = {
    '\x1b[A': 'up', '\x1b[B': 'down', '\x1bOA': 'up', '\x1bOB': 'down',
    '\x1b[5~': 'pageup', '\x1b[6~': 'pagedown',
    '\x1b[H': 'home', '\x1b[F': 'end', '\x1bOH': 'home', '\x1bOF': 'end',
    '\x1b[1~': 'home', '\x1b[4~': 'end',
  };

  // Escape sequences handled by the client itself (never sent to the laptop)
  const onSpecial = (seq) => {
    if (!opts.scroll) return false;
    const name = SCROLL_KEYS[seq];
    if (name) { scrollAction(name); return true; }
    if (scrolling) {
      const inMode = SCROLL_MODE_KEYS[seq];
      if (inMode) { scrollAction(inMode); return true; }
      leaveScroll();                       // any other special key leaves scroll mode
      return true;
    }
    return false;
  };

  // While scrolled, the keys below drive the view instead of going to PowerShell
  const onText = (text) => {
    if (!scrolling) return false;
    const chars = [...text];
    for (let i = 0; i < chars.length; i += 1) {
      const ch = chars[i];
      if (ch === 'q' || ch === 'Q' || ch === '\x03') { leaveScroll(); continue; }
      if (ch === 'k') { scrollAction('up'); continue; }
      if (ch === 'j') { scrollAction('down'); continue; }
      if (ch === 'b') { scrollAction('pageup'); continue; }
      if (ch === ' ' || ch === 'f') { scrollAction('pagedown'); continue; }
      if (ch === 'g') { scrollAction('home'); continue; }
      if (ch === 'G') { scrollAction('end'); continue; }
      // anything else: back to live, and the rest of what was typed belongs
      // to the laptop (so "qexit" or a fast paste is not swallowed)
      leaveScroll();
      const rest = chars.slice(i).join('');
      if (rest) sendToRemote(Buffer.from(rest, 'utf8'));
      return true;
    }
    return true;
  };

  const input = new TerminalInputFilter(
    sendToRemote,
    () => quit(0),                                       // Ctrl+] detaches
    onSpecial,
    onText
  );
  const startInput = () => {
    if (stdinReady) return;
    stdinReady = true;
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      rawEnabled = true;
    }
    process.stdin.resume();
    process.stdin.on('data', (chunk) => input.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    if (process.stdout.isTTY) process.stdout.on('resize', onResize);
  };

  const onResize = () => {
    const cols = termCols();
    const rows = termRows();
    if (useAltScreen) {
      // alt screen: the console *is* the screen, so it follows every resize
      if (vt) vt.resize(cols, rows);
      sendResize(cols, rows);
      if (scrolling) drawScroll();
      else if (vt) process.stdout.write(vt.renderLive());
      return;
    }
    if (!vt) { lastRows = rows; return; }
    // inline: the soft keyboard opening/closing changes the *window*, never
    // the console. Termux resizes its own buffer and we follow it exactly, so
    // the terminal's transcript stays aligned with the model:
    //  * shrinking moves the rows that no longer fit into its scrollback -
    //    but only as many as it takes to keep the cursor on the screen
    //    (blank rows below the cursor are dropped first, as Termux does);
    //  * growing pulls rows back out of its scrollback into the screen.
    const hBefore = Math.max(1, Math.min(lastRows, vt.rows));
    const hAfter = Math.max(1, Math.min(rows, vt.rows));
    lastRows = rows;
    const widthChanged = cols !== vt.cols;
    const grow = rows > vt.rows;                     // phone taller than the console ever was
    if (!scrolling && !widthChanged) {
      if (hAfter < hBefore) {
        let shift = hBefore - hAfter;
        const phoneCursor = vt.scrollback.length + vt.row - handled;   // cursor row on the phone
        for (let i = hBefore - 1; i > 0 && shift > 0; i -= 1) {
          if (phoneCursor >= i) break;
          if (vt.lineBlank(handled + i)) shift -= 1;
        }
        handled += Math.max(0, shift);
      } else if (hAfter > hBefore) {
        handled -= Math.min(hAfter - hBefore, Math.max(0, handled));
      }
    }
    if (widthChanged || grow) {
      vt.resize(cols, grow ? rows : vt.rows);        // width change re-wraps the whole transcript
      consoleRows = vt.rows;
      sendResize(cols, consoleRows);
    }
    if (widthChanged) staleHistory = true;           // its scrollback was re-wrapped: rebuild it
    if (scrolling) { drawScroll(); return; }
    // if Termux's own resize already put the window where it belongs, there is
    // nothing to send: the screen above the keyboard is correct as it is
    if (staleHistory || grow || vt.windowStart(viewRows()) !== handled) schedulePaint();
  };

  const onStarted = (msg) => {
    attached = true;
    attempts = 0;
    currentSession = msg.session || currentSession;
    startInput();
    // the bridge (re)plays the console from the beginning after 'started', so
    // both the terminal and our screen model start from scratch
    if (!useAltScreen) consoleRows = Math.max(consoleRows, termRows());
    // inline painting always needs the model (ConPTY positions are absolute);
    // --no-scroll only drops its history and the viewer, --alt-screen without
    // it draws the raw console bytes instead
    vt = (useAltScreen ? opts.scroll : true)
      ? new VirtualScreen(termCols(), useAltScreen ? termRows() : consoleRows,
        { scrollbackMax: opts.scroll ? opts.scrollback : 0 })
      : null;
    handled = 0;
    lastRows = termRows();
    staleHistory = false;
    scrolling = false;
    scrollOffset = 0;
    newWhileScrolled = false;
    if (useAltScreen) {
      // the bridge replays the whole console after 'started', so the screen
      // must be blank first - row 1 of the terminal == row 1 of the console
      writeOut('\x1b[H\x1b[2J');
      screenActive = true;
    } else if (vt) {
      schedulePaint();
    }
    if (msg.reattached) {
      process.stderr.write(`\r\n\x1b[2m[rsh] re-attached to shell "${msg.session}"\x1b[0m\r\n`);
    } else if (everAttached) {
      process.stderr.write(`\r\n\x1b[2m[rsh] the old shell is gone - started "${msg.session}"\x1b[0m\r\n`);
    }
    everAttached = true;
    sendResize(termCols(), useAltScreen ? termRows() : consoleRows);
  };

  const MAX_ATTEMPTS = 90;

  /**
   * Wait a little, then try to get back to the shell - and keep trying until
   * the link is back. Called both when an established connection drops and
   * when a reconnect attempt itself fails: a phone that is offline for a
   * while makes several attempts fail in a row, and the client must not stop
   * at the first one (that left it sitting there silently, doing nothing).
   */
  const retryLater = (message) => {
    if (finished) return;
    attempts += 1;
    if (attempts > MAX_ATTEMPTS) {
      restore();
      process.stderr.write(`\r\nrsh: giving up after ${attempts} tries (${message})\r\n`);
      process.exit(1);
    }
    const delay = Math.min(5000, 400 * (2 ** Math.min(attempts - 1, 4)));
    if (attempts === 1) {
      process.stderr.write(`\r\n\x1b[2m[rsh] ${message}\r\n[rsh] the shell keeps running - reconnecting…\x1b[0m\r\n`);
    } else if (attempts % 5 === 0) {
      process.stderr.write(`\r\n\x1b[2m[rsh] still trying to reach the laptop (attempt ${attempts})…\x1b[0m\r\n`);
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (finished) return;
      connectOnce().catch((err) => {
        if (finished) return;
        if (err && err.fatal) {
          // e.g. the token was rotated or the laptop is full: retrying is pointless
          restore();
          process.stderr.write(`rsh: ${err.message}\n`);
          process.exit(1);
        }
        retryLater(err && err.message ? err.message : 'still no connection');
      });
    }, delay);
    reconnectTimer.unref();
  };

  const onDisconnected = (info) => {
    attached = false;
    if (finished) return;
    const message = bridge ? bridge.describeClose(info.code, info.reason).message : 'connection closed';
    // auth / capacity problems will not fix themselves by retrying
    if (info.code === 4401 || info.code === 4403 || info.code === 429 || info.code === 503) {
      restore();
      process.stderr.write(`rsh: ${message}\n`);
      process.exit(1);
    }
    if (!opts.reconnect) {
      restore();
      process.stderr.write(`rsh: ${message}\n`);
      process.exit(1);
    }
    // the shell keeps running on the laptop; just get back to it
    retryLater(message);
  };

  const connectOnce = async () => {
    const b = new Bridge(opts.url, token);
    // it is "the" connection from here on: a drop that happens while we are
    // still waiting for 'ready' must reach onDisconnected like any other
    bridge = b;
    b.on('notice', (msg) => process.stderr.write(`\r\nrsh: ${msg.message}\r\n`));
    b.on('data', (buf) => {
      if (bridge !== b) return;
      if (vt) vt.feed(buf);
      if (scrolling) { newWhileScrolled = true; return; }   // the view is frozen while scrolled
      if (useAltScreen) process.stdout.write(buf);          // alt screen: console bytes go out as they are
      else if (vt) schedulePaint();                         // inline: repaint from the model
    });
    b.on('error', (msg) => {
      if (msg.message === 'session busy') return;
      process.stderr.write(`\r\nrsh: ${msg.message}\r\n`);
    });
    b.on('started', onStarted);
    b.on('exit', (msg) => {
      const code = typeof msg.code === 'number' ? msg.code : 0;
      finished = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      restore();
      writeOut(`\r\n\x1b[2m[rsh] shell closed (${code})\x1b[0m\r\n`);
      b.close();
      process.exit(code);
    });
    b.on('close', (info) => { if (bridge === b) onDisconnected(info); });
    const ready = await b.connect();
    if (bridge !== b) return;
    if (ready.protocol && ready.protocol < PROTOCOL) {
      process.stderr.write(`rsh: the laptop bridge is older (protocol ${ready.protocol}, client ${PROTOCOL}) - restart it on the laptop\n`);
    }
    // Switch to the alternate screen before the first console byte can arrive,
    // so the console's row 1 is the terminal's row 1 (on a re-connect we are
    // already on it and 'started' clears it for the replay).
    if (useAltScreen && !screenActive) {
      writeOut(ENTER_SCREEN);
      screenActive = true;
    }
    b.sendJson({
      type: 'shell',
      session: currentSession,
      cols: termCols(),
      rows: useAltScreen ? termRows() : consoleRows,
      shell: opts.shell,
    });
  };

  // first connection: errors here are worth reporting as a hard failure
  try {
    await connectOnce();
  } catch (err) {
    fatal(err.message);
    return;
  }

  setTimeout(() => {
    // only the very first attach is watched here; a reconnect in progress has
    // already said what it is doing and keeps retrying on its own
    if (!attached && !finished && !reconnectTimer && attempts === 0) {
      process.stderr.write('rsh: the laptop did not open a shell - check logs\\bridge.log on the laptop (or run: npm run doctor)\n');
      quit(1);
    }
  }, 30_000).unref();
}

async function runExec(cfg, opts, argv) {
  const token = await getToken(cfg);
  const cmd = argv.length === 1 ? argv[0] : argv.map(quoteArg).join(' ');
  const bridge = new Bridge(opts.url, token);

  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }

  let code = 0;
  let jobId = '';
  await new Promise((resolve) => {
    let done = false;
    const finish = (c) => {
      if (done) return;
      done = true;
      code = typeof c === 'number' ? c : 1;
      bridge.close();
      resolve();
    };
    bridge.on('started', (msg) => { if (msg.job) jobId = msg.job; });
    bridge.on('data', (buf) => process.stdout.write(buf));
    bridge.on('error', (msg) => { process.stderr.write(`rsh: ${msg.message}\n`); finish(1); });
    bridge.on('exit', (msg) => finish(typeof msg.code === 'number' ? msg.code : 0));
    bridge.on('close', (info) => {
      if (done) return;
      // the command is a background job on the laptop: a dead link does not
      // stop it, it only stops us from watching
      if (jobId && info.code !== 1000) {
        process.stderr.write(`rsh: connection lost - job ${jobId} keeps running on the laptop\n` +
          `     pick it up with:  rsh --job ${jobId}\n`);
        finish(1);
        return;
      }
      process.stderr.write(`rsh: ${bridge.describeClose(info.code, info.reason).message}\n`);
      finish(1);
    });
    bridge.sendJson({ type: 'exec', cmd, cwd: opts.cwd || '' });
    setTimeout(() => { if (!done) { process.stderr.write('rsh: timed out waiting for the laptop\n'); finish(124); } }, 12 * 3600_000).unref();
  });

  process.exit(code);
}

async function runJobs(cfg, opts, killId) {
  const token = await getToken(cfg);
  const bridge = new Bridge(opts.url, token);
  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }
  await new Promise((resolve) => {
    const finish = () => { bridge.close(); resolve(); };
    bridge.on('jobs', (msg) => {
      const list = msg.jobs || [];
      if (!list.length) {
        process.stdout.write('no jobs on the laptop\n');
      } else {
        process.stdout.write('JOB    STATE    EXIT  AGE     CMD\n');
        for (const j of list) {
          process.stdout.write(
            `${String(j.id).padEnd(6)} ${String(j.state).padEnd(8)} ${String(j.code === null || j.code === undefined ? '-' : j.code).padEnd(5)} ` +
            `${String((j.ageSec || 0) + 's').padEnd(7)} ${String(j.cmd || '').slice(0, 70)}\n`
          );
        }
      }
      finish();
    });
    bridge.on('error', (msg) => { process.stderr.write(`rsh: ${msg.message}\n`); finish(); });
    bridge.on('close', () => { finish(); });
    bridge.sendJson(killId ? { type: 'kill-job', job: killId } : { type: 'jobs' });
  });
  process.exit(0);
}

async function runJob(cfg, opts, id) {
  const token = await getToken(cfg);
  const bridge = new Bridge(opts.url, token);
  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }
  let code = 1;
  await new Promise((resolve) => {
    let done = false;
    const finish = (c) => {
      if (done) return;
      done = true;
      code = typeof c === 'number' ? c : 1;
      bridge.close();
      resolve();
    };
    bridge.on('data', (buf) => process.stdout.write(buf));
    bridge.on('error', (msg) => { process.stderr.write(`rsh: ${msg.message}\n`); finish(2); });
    bridge.on('exit', (msg) => finish(typeof msg.code === 'number' ? msg.code : 0));
    bridge.on('close', (info) => {
      if (!done) {
        process.stderr.write(`rsh: connection lost - job ${id} keeps running\n`);
        finish(1);
      }
    });
    bridge.sendJson({ type: 'watch', job: id });
    setTimeout(() => { if (!done) { process.stderr.write('rsh: timed out waiting for the job\n'); finish(124); } }, 12 * 3600_000).unref();
  });
  process.exit(code);
}

async function runSessions(cfg, opts, killName) {
  const token = await getToken(cfg);
  const bridge = new Bridge(opts.url, token);
  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }
  await new Promise((resolve) => {
    const finish = () => { bridge.close(); resolve(); };
    bridge.on('sessions', (msg) => {
      const list = msg.sessions || [];
      if (!list.length) {
        process.stdout.write('no shells running on the laptop\n');
      } else {
        process.stdout.write('NAME            STATE      IDLE    AGE      SHELL\n');
        for (const s of list) {
          process.stdout.write(
            `${String(s.name).padEnd(15)} ${String(s.attached ? 'attached' : 'detached').padEnd(10)} ` +
            `${String(s.idleSec + 's').padEnd(7)} ${String((s.ageSec || 0) + 's').padEnd(8)} ${s.shell || ''}\n`
          );
        }
      }
      finish();
    });
    bridge.on('error', (msg) => { process.stderr.write(`rsh: ${msg.message}\n`); finish(); });
    bridge.on('close', () => { finish(); });
    bridge.sendJson(killName ? { type: 'kill-session', session: killName } : { type: 'list' });
  });
  process.exit(0);
}

function quoteArg(arg) {
  if (/^[A-Za-z0-9_\-.:/\\=@+,]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["`])/g, '`$1').replace(/\r?\n/g, ' ')}"`;
}

async function runLogin(cfg, opts, prefill) {
  const token = prefill || await promptHidden('Security token: ');
  if (!token) fatal('no token entered');
  const bridge = new Bridge(opts.url, token);
  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }
  cfg.token = token;
  cfg.url = opts.url;
  saveConfig(cfg);
  bridge.close();
  process.stderr.write(`Saved to ${CONFIG_FILE} (mode 600)\n`);
}

function parseArgs(argv) {
  const opts = {
    url: DEFAULT_URL, cwd: '', shell: 'powershell.exe', session: DEFAULT_SESSION,
    altScreen: false, reconnect: true, scrollback: 2000, scroll: true,
    mode: 'auto', prefill: '', rest: [],
  };
  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--') { opts.rest.push(...args); break; }
    if (arg === '-h' || arg === '--help') { opts.mode = 'help'; continue; }
    if (arg === '-V' || arg === '--version') { opts.mode = 'version'; continue; }
    if (arg === '--login') { opts.mode = 'login'; continue; }
    if (arg === '--logout') { opts.mode = 'logout'; continue; }
    if (arg === '--sessions') { opts.mode = 'sessions'; continue; }
    if (arg === '--kill-session') { opts.mode = 'kill-session'; opts.prefill = args.shift() || ''; continue; }
    if (arg === '--jobs') { opts.mode = 'jobs'; continue; }
    if (arg === '--job') { opts.mode = 'job'; opts.prefill = args.shift() || ''; continue; }
    if (arg === '--kill-job') { opts.mode = 'kill-job'; opts.prefill = args.shift() || ''; continue; }
    if (arg === '--no-alt-screen') { opts.altScreen = false; continue; }
    if (arg === '--alt-screen') { opts.altScreen = true; continue; }
    if (arg === '--no-reconnect') { opts.reconnect = false; continue; }
    if (arg === '--no-scroll') { opts.scroll = false; opts.scrollback = 0; continue; }
    if (arg === '--scrollback') {
      const n = Number.parseInt(args.shift() || '', 10);
      if (Number.isFinite(n) && n >= 0) { opts.scrollback = Math.min(50000, n); opts.scroll = n > 0; }
      continue;
    }
    if (arg.startsWith('--scrollback=')) {
      const n = Number.parseInt(arg.slice(13), 10);
      if (Number.isFinite(n) && n >= 0) { opts.scrollback = Math.min(50000, n); opts.scroll = n > 0; }
      continue;
    }
    if (arg === '-u' || arg === '--url') { opts.url = args.shift() || opts.url; continue; }
    if (arg === '-C' || arg === '--cwd') { opts.cwd = args.shift() || ''; continue; }
    if (arg === '-s' || arg === '--shell') { opts.shell = args.shift() || opts.shell; continue; }
    if (arg === '-S' || arg === '--session') { opts.session = args.shift() || opts.session; continue; }
    if (arg.startsWith('--url=')) { opts.url = arg.slice(6); continue; }
    if (arg.startsWith('--cwd=')) { opts.cwd = arg.slice(6); continue; }
    if (arg.startsWith('--shell=')) { opts.shell = arg.slice(8); continue; }
    if (arg.startsWith('--session=')) { opts.session = arg.slice(10); continue; }
    if (arg.startsWith('-') && arg.length > 1 && opts.rest.length === 0 && opts.mode === 'auto') {
      fatal(`unknown option ${arg} (try rsh --help)`);
    }
    opts.rest.push(arg);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  opts.url = opts.url || cfg.url;
  cfg.url = opts.url;

  if (opts.mode === 'help') { process.stdout.write(HELP); return; }
  if (opts.mode === 'version') {
    process.stdout.write(`rsh ${VERSION} (protocol ${PROTOCOL}) -> ${opts.url}\n`);
    return;
  }
  if (opts.mode === 'logout') {
    cfg.token = '';
    saveConfig(cfg);
    process.stdout.write(`Cleared the stored token (${CONFIG_FILE})\n`);
    return;
  }
  if (opts.mode === 'login') {
    await runLogin(cfg, opts, opts.rest[0] || process.env.RSH_TOKEN || '');
    return;
  }
  if (opts.mode === 'sessions') { await runSessions(cfg, opts, ''); return; }
  if (opts.mode === 'kill-session') {
    if (!opts.prefill) fatal('--kill-session needs a session name (see rsh --sessions)');
    await runSessions(cfg, opts, opts.prefill);
    return;
  }
  if (opts.mode === 'jobs') { await runJobs(cfg, opts, ''); return; }
  if (opts.mode === 'kill-job') {
    if (!opts.prefill) fatal('--kill-job needs a job id (see rsh --jobs)');
    await runJobs(cfg, opts, opts.prefill);
    return;
  }
  if (opts.mode === 'job') {
    if (!opts.prefill) fatal('--job needs a job id (see rsh --jobs)');
    await runJob(cfg, opts, opts.prefill);
    return;
  }
  if (opts.rest.length === 0) {
    await runInteractive(cfg, opts);
    return;
  }
  await runExec(cfg, opts, opts.rest);
}

main().catch((err) => {
  fatal(err && err.message ? err.message : String(err));
});
