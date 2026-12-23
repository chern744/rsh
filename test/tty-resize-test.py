#!/usr/bin/env python3
"""Soft keyboard open/close (terminal resize) in the client, checked inside a
real pseudo console against a model of how Termux treats its screen.

  python test\\tty-resize-test.py [ws://127.0.0.1:8690]

Termux keeps a transcript (scrollback + screen) and shows the *last* `rows`
lines of it: when the keyboard opens the viewport shrinks and the rows that no
longer fit stay right above it, the cursor line (the prompt) stays visible at
the bottom, and closing the keyboard shows the hidden rows again without the
client having to redraw anything.

The test reproduces that model, resizes the pseudo console exactly like the
keyboard does (one step and animated), feeds the client's bytes through it and
checks that the transcript never loses, duplicates or scrambles a line.
"""

import json
import os
import re
import shutil
import sys
import tempfile
import threading
import time

from winpty import PtyProcess

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
URL = sys.argv[1] if len(sys.argv) > 1 else 'ws://127.0.0.1:8690'
TOKEN = open(os.path.join(ROOT, 'config', 'security_token.txt'), encoding='utf-8').read().strip()
CLIENT = os.environ.get('RSH_CLIENT') or os.path.join(ROOT, 'client', 'rsh.mjs')

failures = []


def check(name, ok, detail=''):
    print(('  ok   ' if ok else '  FAIL ') + name + ('' if ok else ' ' + str(detail)))
    if not ok:
        failures.append(name)


class Termux:
    """Termux's screen: a scrollback list plus the visible screen; the viewport
    is always the bottom `rows` lines of the transcript (bottom-anchored), so a
    keyboard resize only changes how many of them are visible."""

    def __init__(self, rows, cols):
        self.rows = rows
        self.cols = cols
        self.scrollback = [[]]          # list of lines, each a list of chars
        self.screen = [[] for _ in range(rows)]
        self.r = 0
        self.c = 0
        self.state = 'text'             # text | esc | csi | osc
        self.buf = ''
        self.clears = 0                 # ESC[2J seen

    # ---- text ------------------------------------------------------------
    def put(self, ch):
        if self.c >= self.cols:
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
            self.screen.append([])
        else:
            self.r += 1

    # ---- keyboard / rotation --------------------------------------------
    def resize(self, rows):
        """Termux's TerminalBuffer.resize(): the screen only shifts as far as it
        must to keep the cursor visible; shrinking drops blank rows below the
        cursor first, growing pulls rows back out of the scrollback (and pads
        with blanks when there are none)."""
        if rows == self.rows:
            return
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
            self.screen = moved + self.screen + [[] for _ in range(grow - take)]
            self.r += take
        self.rows = rows

    def line_blank(self, row):
        return not ''.join(self.screen[row]).strip()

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
                if '\x40' <= ch <= '\x7e':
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
                self.screen = [[] for _ in range(self.rows)]
            elif mode == 0:
                for row in range(self.r + 1, self.rows):
                    self.screen[row] = []
                self.screen[self.r] = self.screen[self.r][:self.c]
        elif final == 'K':
            mode = args[0] if args else 0
            if mode == 0:
                self.screen[self.r] = self.screen[self.r][:self.c]
            elif mode == 2:
                self.screen[self.r] = []
        elif final == 'A':
            self.r = max(0, self.r - (args[0] if args else 1))
        elif final == 'B':
            self.r = min(self.rows - 1, self.r + (args[0] if args else 1))

    # ---- views -----------------------------------------------------------
    def line_text(self, line):
        return ''.join(line).rstrip()

    def screen_text(self):
        return [self.line_text(line) for line in self.screen]

    def transcript(self):
        return [self.line_text(line) for line in self.scrollback] + self.screen_text()

    def count(self, needle):
        return sum(1 for line in self.transcript() if needle in line)


def main():
    cfg_dir = tempfile.mkdtemp(prefix='rsh-resize-')
    with open(os.path.join(cfg_dir, 'config.json'), 'w', encoding='utf-8') as fh:
        json.dump({'url': URL, 'token': TOKEN}, fh)

    env = dict(os.environ)
    env['RSH_CONFIG_DIR'] = cfg_dir
    env['RSH_TOKEN'] = ''
    env['TERM'] = 'xterm-256color'

    session = 'kb-%d' % (int(time.time()) % 100000)
    proc = PtyProcess.spawn(
        'node %s --url %s -S %s' % (CLIENT.replace('\\', '/'), URL, session),
        cwd=ROOT, env=env, dimensions=(24, 80),
    )

    out = []
    lock = threading.Lock()

    def reader():
        while True:
            try:
                chunk = proc.read(8192)
            except EOFError:
                return
            if chunk:
                with lock:
                    out.append(chunk)
            else:
                time.sleep(0.02)

    threading.Thread(target=reader, daemon=True).start()

    term = Termux(24, 80)
    fed = [0]

    def raw():
        with lock:
            return ''.join(out)

    def plain(t=None):
        t = raw() if t is None else t
        t = re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', t)
        return re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', t)

    def pump():
        """Feed everything the client wrote since the last call into the phone."""
        data = raw()
        if len(data) > fed[0]:
            term.feed(data[fed[0]:])
            fed[0] = len(data)

    def wait(needle, secs=20):
        deadline = time.time() + secs
        while time.time() < deadline:
            if needle in plain(raw()[fed[0]:]):
                return True
            time.sleep(0.05)
        return False

    def wait_transcript(pred, secs=8, message=''):
        deadline = time.time() + secs
        while time.time() < deadline:
            pump()
            if pred():
                return True
            time.sleep(0.05)
        return False

    def send(data):
        try:
            proc.write(data)
            return True
        except EOFError:
            return False

    def keyboard(rows, settle=0.9):
        """Soft keyboard opens/closes: the terminal resizes, the client hears SIGWINCH."""
        proc.setwinsize(rows, 80)
        term.resize(rows)
        time.sleep(settle)
        pump()

    try:
        check('shell ready', wait('PS ', 35), repr(plain(raw())[-200:]))
        time.sleep(0.4)
        pump()

        # A fresh console prints its banner at the top and the prompt right
        # below it, with blank rows under the prompt. The keyboard opening must
        # keep that prompt visible - the blank rows are what has to go.
        fresh = term.screen_text()
        check('fresh console: the prompt is on the phone screen', any('PS ' in l for l in fresh), repr(fresh[:6]))
        check('fresh console: the prompt sits near the top', term.r < term.rows - 4, (term.r, term.rows))

        print('  -- keyboard opens right after connecting (prompt near the top) --')
        clears_before = term.clears
        keyboard(12)
        view = term.screen_text()
        check('the prompt is still visible above the keyboard', any('PS ' in l for l in view), repr(view))
        check('the cursor is on the prompt line', 'PS ' in view[term.r], (term.r, repr(view[term.r:term.r + 2])))
        check('no screen thrash on a fresh console', term.clears - clears_before <= 0, term.clears - clears_before)
        send('Write-Output ("early" + "-ok")\r')
        check('typing works with the keyboard open', wait('early-ok', 20), repr(plain(raw()[-300:])))
        time.sleep(0.4)
        pump()
        view = term.screen_text()
        check('the output is visible', any('early-ok' in l for l in view), repr(view))
        check('the prompt is back on screen', any('PS ' in l for l in view), repr(view[-3:]))
        check('the cursor is on the prompt line', 'PS ' in view[term.r], (term.r, repr(view[term.r])))
        keyboard(24)
        view = term.screen_text()
        check('keyboard closed: the prompt is visible', any('PS ' in l for l in view), repr(view[:20]))
        check('keyboard closed: the cursor is on the prompt line', 'PS ' in view[term.r], (term.r, repr(view[term.r])))
        check('the early output is still in the transcript once', term.count('early-ok') == 1, term.count('early-ok'))
        check('the banner is still on screen', any('PowerShell' in l for l in view), repr(view[:3]))

        print('  -- output that fills the screen --')
        send('1..30 | ForEach-Object { Write-Output ("kline-" + $_.ToString().PadLeft(2, "0")) }\r')
        check('30 lines printed', wait('kline-30', 25), repr(plain(raw()[-300:])))
        check('prompt back', wait_transcript(lambda: any('PS ' in l for l in term.screen_text()), 8))
        check('before the keyboard: every kline once', all(term.count('kline-%02d' % n) == 1 for n in range(1, 31)),
              [(n, term.count('kline-%02d' % n)) for n in range(1, 31) if term.count('kline-%02d' % n) != 1])
        before = term.screen_text()
        check('before the keyboard: the prompt is on the bottom row', 'PS ' in before[-1], repr(before[-3:]))

        print('  -- keyboard opens (24 -> 12 rows) --')
        clears_before = term.clears
        keyboard(12)
        view = term.screen_text()
        check('the prompt stays visible above the keyboard', any('PS ' in l for l in view), repr(view[-4:]))
        check('the prompt is still on the bottom row', 'PS ' in view[-1], repr(view[-3:]))
        check('the newest output is still visible', any('kline-30' in l for l in view), repr(view[-4:]))
        check('the client did not thrash the screen', term.clears - clears_before <= 0, term.clears - clears_before)
        check('the transcript kept everything, once each', all(term.count('kline-%02d' % n) == 1 for n in range(1, 31)),
              [(n, term.count('kline-%02d' % n)) for n in range(1, 31) if term.count('kline-%02d' % n) != 1])
        check('the rows above the viewport are the earlier lines',
              len(term.scrollback) >= 5 and any('kline-01' in l for l in transcript(term)),
              repr(transcript(term)[:4]))

        print('  -- typing while the keyboard is open --')
        send('Write-Output ("kbope" + "n-ok")\r')
        check('command output shows', wait('kbopen-ok', 20), repr(plain(raw()[-300:])))
        pump()
        check('the typed command and its output are on screen', any('kbopen-ok' in l for l in term.screen_text()), repr(term.screen_text()[-4:]))
        check('the prompt came back at the bottom of the viewport', any('PS ' in l for l in term.screen_text()[-1:]), repr(term.screen_text()[-3:]))
        check('the output appears exactly once', term.count('kbopen-ok') == 1, term.count('kbopen-ok'))
        check('nothing was duplicated', all(term.count('kline-%02d' % n) == 1 for n in range(1, 31)),
              [(n, term.count('kline-%02d' % n)) for n in range(1, 31) if term.count('kline-%02d' % n) != 1])

        print('  -- keyboard closes (12 -> 24 rows) --')
        clears_before = term.clears
        keyboard(24)
        view = term.screen_text()
        check('the prompt is on the bottom row again', 'PS ' in view[-1], repr(view[-3:]))
        check('the hidden rows came back above it', any('kline-30' in l for l in view) and sum(1 for l in view if l.strip()) >= 4, repr(view))
        check('the cursor is on the prompt line', term.r == term.rows - 1, (term.r, term.rows, repr(view[-2:])))
        check('no screen clearing was needed', term.clears - clears_before <= 0, term.clears - clears_before)
        check('no line was duplicated by the round trip', all(term.count('kline-%02d' % n) == 1 for n in range(1, 31)) and term.count('kbopen-ok') == 1,
              [(n, term.count('kline-%02d' % n)) for n in range(1, 31) if term.count('kline-%02d' % n) != 1])

        print('  -- animated keyboard (what a sliding keyboard does) --')
        clears_before = term.clears
        for rows in (22, 20, 18, 16, 14, 12, 14, 16, 18, 20, 22, 24):
            proc.setwinsize(rows, 80)
            term.resize(rows)
            time.sleep(0.12)
            pump()
        time.sleep(0.8)
        pump()
        view = term.screen_text()
        check('after the animation the prompt is at the bottom', 'PS ' in view[-1], repr(view[-3:]))
        check('after the animation the screen is sane', sum(1 for l in view if l.strip()) >= 4, repr(view))
        check('the animation did not wipe the screen', term.clears - clears_before == 0, term.clears - clears_before)
        check('no duplicates after the animation', all(term.count('kline-%02d' % n) == 1 for n in range(1, 31)),
              [(n, term.count('kline-%02d' % n)) for n in range(1, 31) if term.count('kline-%02d' % n) != 1])

        print('  -- output while the keyboard is open --')
        keyboard(12, settle=0.5)
        send('1..40 | ForEach-Object { Write-Output ("kl2-" + $_.ToString().PadLeft(2, "0")) }\r')
        check('40 lines printed with the keyboard open', wait('kl2-40', 25), repr(plain(raw()[-300:])))
        time.sleep(0.6)
        pump()
        view = term.screen_text()
        check('the last line is visible in the 12-row viewport', any('kl2-40' in l for l in view), repr(view[-4:]))
        check('the prompt is at the bottom of the viewport', 'PS ' in view[-1], repr(view[-3:]))
        check('every line of the output is in the transcript once', all(term.count('kl2-%02d' % n) == 1 for n in range(1, 41)),
              [(n, term.count('kl2-%02d' % n)) for n in range(1, 41) if term.count('kl2-%02d' % n) != 1])
        check('the earlier lines are untouched', all(term.count('kline-%02d' % n) == 1 for n in range(1, 31)),
              [(n, term.count('kline-%02d' % n)) for n in range(1, 31) if term.count('kline-%02d' % n) != 1])
        check('the cursor is on the visible prompt', term.r == term.rows - 1, (term.r, term.rows))

        print('  -- keyboard closes again --')
        keyboard(24)
        view = term.screen_text()
        check('the prompt is at the bottom', 'PS ' in view[-1], repr(view[-3:]))
        check('the newest output is still on screen', any('kl2-40' in l for l in view), repr(view[-4:]))
        check('nothing duplicated after the second round trip', all(term.count('kl2-%02d' % n) == 1 for n in range(1, 41)),
              [(n, term.count('kl2-%02d' % n)) for n in range(1, 41) if term.count('kl2-%02d' % n) != 1])
        check('the transcript did not grow by junk lines', len(term.transcript()) <= 140, len(term.transcript()))

        print('  -- the shell still works --')
        send('Write-Output ("still-" + "ok")\r')
        check('a command still runs', wait('still-ok', 15), repr(plain(raw()[-300:])))
        time.sleep(0.3)
        pump()
        check('and its output is on screen', any('still-ok' in l for l in term.screen_text()), repr(term.screen_text()[-3:]))

        send('exit\r')
        deadline = time.time() + 15
        while time.time() < deadline and proc.isalive():
            time.sleep(0.2)
        check('client exited cleanly', not proc.isalive(), 'still running')
        time.sleep(0.2)
        pump()
        check('cursor visible again on exit', term.r < term.rows, (term.r, term.rows))
    finally:
        try:
            proc.terminate(force=True)
        except Exception:
            pass
        shutil.rmtree(cfg_dir, ignore_errors=True)

    print('\nall resize (keyboard) tests passed' if not failures else '\n%d failure(s): %s' % (len(failures), ', '.join(failures)))
    sys.exit(0 if not failures else 1)


def transcript(term):
    return term.transcript()


if __name__ == '__main__':
    main()
