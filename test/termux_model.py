"""A small model of Termux's terminal buffer, for the tty tests.

It follows the parts of Termux that matter to the client:

* `TerminalBuffer.resize()` for a height change: the screen shifts only as far
  as it must to keep the cursor visible, blank rows below the cursor are
  dropped first (shrinking), and rows are pulled back out of the scrollback
  when the screen grows (growing);
* `TerminalBuffer.resize()` for a width change: the buffer is re-wrapped
  (soft-wrapped rows are joined and split at the new width, hard line breaks
  stay);
* ED 2 clears the screen, ED 3 clears the scrollback;
* the viewport is the bottom `rows` lines of transcript + screen.
"""


class Line(list):
    """One buffer row. `wrapped` = the next row continues this one (autowrap)."""
    wrapped = False


class Termux:
    def __init__(self, rows, cols):
        self.rows = rows
        self.cols = cols
        self.scrollback = []                    # lines above the screen
        self.screen = [Line() for _ in range(rows)]
        self.r = 0
        self.c = 0
        self.state = 'text'                     # text | esc | csi | osc
        self.buf = ''
        self.clears = 0                         # ESC[2J seen
        self.transcript_clears = 0              # ESC[3J seen

    # ---- text ------------------------------------------------------------
    def put(self, ch):
        if self.c >= self.cols:
            self.screen[self.r].wrapped = True
            self.c = 0
            self.line_feed()
        line = self.screen[self.r]
        while len(line) < self.c:
            line.append(' ')
        if len(line) == self.c:
            line.append(ch)
        else:
            line[self.c] = ch
        self.c += 1

    def line_feed(self):
        if self.r == self.rows - 1:
            self.scrollback.append(self.screen.pop(0))
            self.screen.append(Line())
        else:
            self.r += 1

    def line_blank(self, row):
        return not ''.join(self.screen[row]).strip()

    # ---- resizes ---------------------------------------------------------
    def resize(self, rows, cols=None):
        if cols is not None and cols != self.cols:
            self.resize_cols(cols)
        if rows != self.rows:
            self.resize_rows(rows)

    def resize_rows(self, rows):
        if rows < self.rows:
            shift = self.rows - rows
            for i in range(self.rows - 1, 0, -1):
                if shift == 0 or self.r >= i:
                    break
                if self.line_blank(i):
                    shift -= 1
            self.scrollback.extend(self.screen[:shift])
            self.screen = self.screen[shift:]
            self.r -= shift
            if self.r < 0:
                self.r, self.c = 0, 0
        else:
            grow = rows - self.rows
            take = min(grow, len(self.scrollback))
            moved = self.scrollback[len(self.scrollback) - take:] if take else []
            if take:
                del self.scrollback[len(self.scrollback) - take:]
            self.screen = moved + self.screen + [Line() for _ in range(grow - take)]
            self.r += take
        self.rows = rows

    def resize_cols(self, cols):
        old_cols = self.cols
        lines = self.scrollback + self.screen
        cursor_idx = len(self.scrollback) + self.r
        cursor_col = min(old_cols, self.c)
        out = []
        cur = [None]
        cursor_pos = [None]

        def start():
            cur[0] = Line()
            out.append(cur[0])

        i = 0
        while i < len(lines):
            start_idx = i
            cells = []
            cursor_off = -1
            while True:
                line = lines[i]
                take = min(old_cols, len(line))
                if i == cursor_idx:
                    cursor_off = len(cells) + cursor_col
                    take = max(take, cursor_col)
                elif not line.wrapped:
                    while take > 0 and line[take - 1] == ' ':
                        take -= 1
                cells.extend(line[:take])
                i += 1
                if not line.wrapped or i >= len(lines):
                    break
            if cursor_off < 0 and start_idx > cursor_idx and all(c == ' ' for c in cells):
                continue
            start()
            for k, ch in enumerate(cells):
                if len(cur[0]) >= cols:
                    cur[0].wrapped = True
                    start()
                if cursor_off == k:
                    cursor_pos[0] = (len(out) - 1, len(cur[0]))
                cur[0].append(ch)
            if cursor_off >= 0 and cursor_off == len(cells):
                if len(cur[0]) >= cols:
                    cursor_pos[0] = (len(out), 0)
                else:
                    cursor_pos[0] = (len(out) - 1, len(cur[0]))
        if not out:
            start()
        if cursor_pos[0] is None:
            cursor_pos[0] = (0, 0)
        wanted = max(len(out), cursor_pos[0][0] + 1, self.rows)
        while len(out) < wanted:
            out.append(Line())
        first_screen = wanted - self.rows
        self.scrollback = out[:first_screen]
        self.screen = out[first_screen:]
        self.cols = cols
        self.r = max(0, min(self.rows - 1, cursor_pos[0][0] - first_screen))
        self.c = max(0, min(cols - 1, cursor_pos[0][1]))

    # ---- ANSI ------------------------------------------------------------
    def feed(self, data):
        for ch in data:
            if self.state == 'text':
                if ch == '\x1b':
                    self.state = 'esc'
                elif ch == '\r':
                    self.c = 0
                elif ch == '\n':
                    self.line_feed()
                elif ch == '\b':
                    self.c = max(0, self.c - 1)
                elif ch >= ' ':
                    self.put(ch)
            elif self.state == 'esc':
                if ch == '[':
                    self.state = 'csi'
                    self.buf = ''
                elif ch == ']':
                    self.state = 'osc'
                    self.buf = ''
                else:
                    self.state = 'text'
            elif self.state == 'osc':
                if ch == '\x07' or ch == '\\':
                    self.state = 'text'
            elif self.state == 'csi':
                if '@' <= ch <= '~':
                    self.csi(self.buf, ch)
                    self.state = 'text'
                else:
                    self.buf += ch

    def csi(self, params, final):
        private = params.startswith('?')
        plain = params.lstrip('?')
        args = [int(a) if a.isdigit() else 0 for a in plain.split(';')] if plain else []
        if private:
            return                                  # ?25h / ?25l cursor visibility
        if final == 'H':
            self.r = min(self.rows - 1, max(0, (args[0] if args else 1) - 1))
            self.c = max(0, (args[1] if len(args) > 1 else 1) - 1)
        elif final == 'J':
            mode = args[0] if args else 0
            if mode == 2:
                self.clears += 1
                self.screen = [Line() for _ in range(self.rows)]
            elif mode == 3:
                self.transcript_clears += 1
                self.scrollback = []
            elif mode == 0:
                for row in range(self.r + 1, self.rows):
                    self.screen[row] = Line()
                self.screen[self.r] = Line(self.screen[self.r][:self.c])
        elif final == 'K':
            mode = args[0] if args else 0
            if mode == 0:
                self.screen[self.r] = Line(self.screen[self.r][:self.c])
            elif mode == 2:
                self.screen[self.r] = Line()
        elif final == 'A':
            self.r = max(0, self.r - (args[0] if args else 1))
        elif final == 'B':
            self.r = min(self.rows - 1, self.r + (args[0] if args else 1))

    # ---- views -----------------------------------------------------------
    @staticmethod
    def line_text(line):
        return ''.join(line).rstrip()

    def screen_text(self):
        return [self.line_text(line) for line in self.screen]

    def transcript(self):
        return [self.line_text(line) for line in self.scrollback] + self.screen_text()

    def count(self, needle):
        return sum(1 for line in self.transcript() if needle in line)

    def squashed(self):
        """All transcript text with whitespace removed (wrapping does not matter)."""
        return ''.join(''.join(line.split()) for line in self.transcript())
