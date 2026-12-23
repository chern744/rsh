#!/usr/bin/env python3
"""Pinch-to-zoom (terminal width change) in the client, checked inside a real
pseudo console against a model of how Termux treats its screen.

  python test\\tty-zoom-test.py [ws://127.0.0.1:8690]

Zooming changes the number of columns. A real terminal re-wraps its whole
buffer (and the console on the laptop re-wraps its screen too), so nothing may
be cut off: long output that wrapped must still be there, in one piece, after
zooming in, zooming out and after a run of zoom steps - also with the soft
keyboard open - and the prompt must stay visible and editable.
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
from termux_model import Termux

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
URL = sys.argv[1] if len(sys.argv) > 1 else 'ws://127.0.0.1:8690'
TOKEN = open(os.path.join(ROOT, 'config', 'security_token.txt'), encoding='utf-8').read().strip()
CLIENT = os.environ.get('RSH_CLIENT') or os.path.join(ROOT, 'client', 'rsh.mjs')

ROWS = 24
COLS = 80
PAYLOAD = 'ZOOMSTART-' + ('abcdefghij' * 12) + '-ZOOMEND'

failures = []


def check(name, ok, detail=''):
    print(('  ok   ' if ok else '  FAIL ') + name + ('' if ok else ' ' + str(detail)))
    if not ok:
        failures.append(name)


def main():
    cfg_dir = tempfile.mkdtemp(prefix='rsh-zoom-')
    with open(os.path.join(cfg_dir, 'config.json'), 'w', encoding='utf-8') as fh:
        json.dump({'url': URL, 'token': TOKEN}, fh)

    env = dict(os.environ)
    env['RSH_CONFIG_DIR'] = cfg_dir
    env['RSH_TOKEN'] = ''
    env['TERM'] = 'xterm-256color'

    session = 'zoom-%d' % (int(time.time()) % 100000)
    proc = PtyProcess.spawn(
        'node %s --url %s -S %s' % (CLIENT.replace('\\', '/'), URL, session),
        cwd=ROOT, env=env, dimensions=(ROWS, COLS),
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

    term = Termux(ROWS, COLS)
    fed = [0]

    def raw():
        with lock:
            return ''.join(out)

    def plain(t=None):
        t = raw() if t is None else t
        t = re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', t)
        return re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', t)

    def pump():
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

    def send(data):
        try:
            proc.write(data)
            return True
        except EOFError:
            return False

    def zoom(cols, rows=ROWS, settle=1.0):
        """Pinch to zoom / keyboard: Termux re-wraps its buffer and tells node."""
        proc.setwinsize(rows, cols)
        term.resize(rows, cols)
        time.sleep(settle)
        pump()

    def prompt_shown():
        view = term.screen_text()
        return 'PS ' in view[term.r]

    def payload_ok():
        return term.squashed().count(PAYLOAD) == 1

    def report(label, expect_cursor_on_prompt=True):
        check('%s: the long line is intact, once' % label, payload_ok(), term.squashed().count(PAYLOAD))
        check('%s: the prompt is on screen' % label, any('PS ' in l for l in term.screen_text()), repr(term.screen_text()[-3:]))
        if expect_cursor_on_prompt:
            check('%s: the cursor is on the prompt line' % label, prompt_shown(), (term.r, repr(term.screen_text()[term.r])))

    try:
        check('shell ready', wait('PS ', 35), repr(plain(raw())[-200:]))
        time.sleep(0.4)
        pump()

        print('  -- a long line that wraps --')
        send('Write-Output ("ZOOMSTART-" + ("abcdefghij" * 12) + "-ZOOMEND")\r')
        check('the long line printed', wait('ZOOMEND', 25), repr(plain(raw()[-300:])))
        time.sleep(0.5)
        pump()
        report('at 80 columns')
        check('the wrapped rows really wrapped', any(len(l.rstrip()) >= 40 for l in term.screen_text()) and payload_ok(),
              repr(term.screen_text()[:8]))

        print('  -- zoom in: 80 -> 50 columns --')
        zoom(50)
        report('zoomed in')
        send('Write-Output ("zoom50" + "-ok")\r')
        check('typing works after zooming in', wait('zoom50-ok', 20), repr(plain(raw()[-300:])))
        time.sleep(0.4)
        pump()
        report('after a command at 50 columns')
        check('the command output is there once', term.count('zoom50-ok') == 1, term.count('zoom50-ok'))

        print('  -- zoom out: 50 -> 110 columns --')
        zoom(110)
        report('zoomed out')
        send('Write-Output ("zoom110" + "-ok")\r')
        check('typing works after zooming out', wait('zoom110-ok', 20), repr(plain(raw()[-300:])))
        time.sleep(0.4)
        pump()
        report('after a command at 110 columns')
        check('the earlier output survived', term.count('zoom50-ok') == 1, term.count('zoom50-ok'))

        print('  -- a run of zoom steps (like a pinch gesture) --')
        for cols in (90, 60, 100, 45, 75, 80):
            proc.setwinsize(ROWS, cols)
            term.resize(ROWS, cols)
            time.sleep(0.35)
            pump()
        time.sleep(0.8)
        pump()
        report('after the zoom run')
        send('Write-Output ("zoomcycle" + "-ok")\r')
        check('typing works after the zoom run', wait('zoomcycle-ok', 20), repr(plain(raw()[-300:])))
        time.sleep(0.4)
        pump()
        report('after a command after the zoom run')
        check('earlier output is still there once', term.count('zoom50-ok') == 1 and term.count('zoom110-ok') == 1,
              (term.count('zoom50-ok'), term.count('zoom110-ok')))

        print('  -- zoom with the soft keyboard open --')
        zoom(80, rows=12)
        report('keyboard open at 80 columns')
        zoom(50, rows=12)
        report('keyboard open at 50 columns')
        send('Write-Output ("zoomkb" + "-ok")\r')
        check('typing works with the keyboard open after zooming', wait('zoomkb-ok', 20), repr(plain(raw()[-300:])))
        time.sleep(0.4)
        pump()
        report('after a command with the keyboard open')
        zoom(80, rows=12)
        report('keyboard still open, back at 80 columns')
        zoom(80, rows=ROWS)
        report('keyboard closed')
        check('nothing was lost along the way', term.count('zoomkb-ok') == 1 and term.count('zoom50-ok') == 1,
              (term.count('zoomkb-ok'), term.count('zoom50-ok')))

        print('  -- and the shell still works --')
        send('Write-Output ("zoomalive" + "-ok")\r')
        check('a command still runs', wait('zoomalive-ok', 15), repr(plain(raw()[-300:])))
        time.sleep(0.3)
        pump()
        check('and its output is on screen', any('zoomalive-ok' in l for l in term.screen_text()), repr(term.screen_text()[-3:]))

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

    print('\nall zoom (width) tests passed' if not failures else '\n%d failure(s): %s' % (len(failures), ', '.join(failures)))
    sys.exit(0 if not failures else 1)


if __name__ == '__main__':
    main()
