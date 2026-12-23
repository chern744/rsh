#!/usr/bin/env python3
"""Scrolling in the client, checked inside a real pseudo console.

  python test\\tty-scroll-test.py [ws://127.0.0.1:8690]

   1. a long command output scrolls off the top of the console
   2. Ctrl+Up shows older lines and a status band, the live prompt is hidden
   3. paging / home / arrows move through the buffer
   4. q returns to the live view with the newest output
   5. typing still works afterwards, and a command's output keeps scrolling
      into the buffer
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
CLIENT = os.path.join(ROOT, 'client', 'rsh.mjs')

CTRL_UP = '\x1b[1;5A'
CTRL_DOWN = '\x1b[1;5B'
HOME = '\x1b[H'
PAGE_UP = '\x1b[5~'
PAGE_DOWN = '\x1b[6~'

failures = []
out = []
pos = 0


def check(name, ok, detail=''):
    print(('  ok   ' if ok else '  FAIL ') + name + ('' if ok else ' ' + str(detail)))
    if not ok:
        failures.append(name)


def text():
    return ''.join(out)


def plain(t=None):
    t = text() if t is None else t
    t = re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', t)
    return re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', t)


def wait_for(needle, seconds, since=None):
    """Wait until `needle` appears in the text produced after `since`."""
    global pos
    mark = pos if since is None else since
    deadline = time.time() + seconds
    while time.time() < deadline:
        if needle in plain(text()[mark:]):
            return True
        time.sleep(0.05)
    return False


def view(t=None):
    """What is on the screen right now: the last frame the client painted."""
    t = text() if t is None else t
    frames = t.split('\x1b[2J')
    return plain(frames[-1]) if len(frames) > 1 else ''


def main():
    global pos
    cfg_dir = tempfile.mkdtemp(prefix='rsh-scroll-')
    with open(os.path.join(cfg_dir, 'config.json'), 'w', encoding='utf-8') as fh:
        json.dump({'url': URL, 'token': TOKEN}, fh)

    env = dict(os.environ)
    env['RSH_CONFIG_DIR'] = cfg_dir
    env['RSH_TOKEN'] = ''
    env['TERM'] = 'xterm-256color'

    session = 'scroll-%d' % (int(time.time()) % 100000)
    proc = PtyProcess.spawn(
        'node %s --url %s -S %s' % (CLIENT.replace('\\', '/'), URL, session),
        cwd=ROOT, env=env, dimensions=(24, 80),
    )

    def reader():
        while True:
            try:
                chunk = proc.read(2048)
            except EOFError:
                return
            if chunk:
                out.append(chunk)
            else:
                time.sleep(0.02)

    threading.Thread(target=reader, daemon=True).start()

    def send(data):
        try:
            proc.write(data)
            return True
        except EOFError:
            return False

    try:
        check('shell ready', wait_for('PS ', 25), repr(plain()[-200:]))

        # 60 lines of output in a 24-row console: most of it scrolls off
        pos = len(text())
        send('1..60 | ForEach-Object { Write-Output ("scrollline-" + $_.ToString().PadLeft(2, "0")) }\r')
        check('output printed', wait_for('scrollline-60', 25), repr(plain()[-200:]))
        # the prompt is repainted right after the last output line; the reader
        # thread may deliver it one chunk later, so wait for it before checking
        wait_for('PS ', 8, pos)
        live = plain(text()[pos:])
        check('the prompt is back at the bottom', 'PS ' in live[-160:], repr(live[-160:]))

        print('  -- Ctrl+Up --')
        mark = pos = len(text())
        check('scroll key reached the client', send(CTRL_UP))
        check('status band shown', wait_for('rsh scroll', 5, mark), repr(plain(text()[mark:])[:200]))
        scr = view(text()[mark:])
        shown = re.findall(r'scrollline-\d\d', scr)
        check('one line up: a full window of scrollback lines', len(shown) == 23 and shown[0] == 'scrollline-38' and shown[-1] == 'scrollline-60', repr(shown[:3] + shown[-2:]))
        check('live prompt is not on screen while scrolled', 'PS C:' not in scr, repr(scr[-200:]))
        m = re.search(r'\((\d+)-(\d+) of (\d+)\)', scr)
        check('status shows the position in the buffer', bool(m) and int(m.group(3)) >= 60, repr(scr[-140:]))
        check('the window ends above the bottom of the buffer', bool(m) and int(m.group(2)) < int(m.group(3)), repr(scr[-140:]))

        print('  -- more scrolling --')
        mark = len(text())
        send(CTRL_UP + CTRL_UP + CTRL_UP)
        check('three more lines up', wait_for('4 lines up', 5, mark), repr(plain(text()[mark:])[-160:]))

        mark = len(text())
        send(HOME)
        check('Home jumps to the top of the scrollback', wait_for('scrollline-01', 5, mark) and 'scrollline-01' in view(text()[mark:]), repr(view(text()[mark:])[:200]))

        mark = len(text())
        send(PAGE_UP)
        check('PgUp at the top stays at the top', wait_for('rsh scroll', 5, mark) and 'scrollline-01' in view(text()[mark:]), repr(view(text()[mark:])[:160]))

        mark = len(text())
        send(PAGE_DOWN)
        check('PgDn pages back down the buffer', wait_for('rsh scroll', 5, mark) and 'scrollline-01' not in view(text()[mark:]), repr(view(text()[mark:])[:160]))

        mark = len(text())
        send(CTRL_DOWN)
        check('Ctrl+Down moves one more line towards live', wait_for('scroll', 5, mark) and 'rsh scroll' in view(text()[mark:]), repr(view(text()[mark:])[-140:]))

        print('  -- back to live --')
        mark = len(text())
        send('q')
        check('q returns to the live screen', wait_for('PS C:', 6, mark), repr(plain(text()[mark:])[-200:]))
        back = view(text()[mark:])
        check('no status band in the live view', 'rsh scroll' not in back, repr(back[-120:]))
        check('newest output is on screen again', 'scrollline-60' in back, repr(back[-300:]))

        print('  -- the shell still works --')
        mark = len(text())
        send('Write-Output "after-scroll-ok"\r')
        check('typing works after scrolling', wait_for('after-scroll-ok', 15, mark), repr(plain(text()[mark:])[-200:]))

        mark = len(text())
        send('1..40 | ForEach-Object { Write-Output ("later-" + $_.ToString().PadLeft(2, "0")) }\r')
        check('new output prints', wait_for('later-40', 20, mark), repr(plain(text()[mark:])[-200:]))
        mark = len(text())
        send(CTRL_UP)
        check('the new output is scrollable too', wait_for('rsh scroll', 5, mark) and 'later-' in view(text()[mark:]), repr(view(text()[mark:])[-160:]))
        send('q')

        send('exit\r')
        deadline = time.time() + 15
        while time.time() < deadline and proc.isalive():
            time.sleep(0.2)
        check('client exited cleanly', not proc.isalive(), 'still running')
    finally:
        try:
            proc.terminate(force=True)
        except Exception:
            pass
        shutil.rmtree(cfg_dir, ignore_errors=True)

    print('\nall scroll tests passed' if not failures else '\n%d failure(s): %s' % (len(failures), ', '.join(failures)))
    sys.exit(0 if not failures else 1)


if __name__ == '__main__':
    main()
