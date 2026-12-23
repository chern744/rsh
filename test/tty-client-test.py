#!/usr/bin/env python3
"""Terminal handling of the client, checked inside a real pseudo console.

  python test\\tty-client-test.py [ws://127.0.0.1:8690]

Two sessions are run:

  default (inline) - the console is painted on the normal screen, no alternate
                     screen is used (so the phone's own scrollback works), the
                     DA answer of the terminal is filtered, a command runs, and
                     on exit the cursor is visible again;
  --alt-screen     - the old display mode: alternate screen entered/left, modes
                     reset on the way out.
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

failures = []


def check(name, ok, detail=''):
    print(('  ok   ' if ok else '  FAIL ') + name + ('' if ok else ' ' + str(detail)))
    if not ok:
        failures.append(name)


def wait_txt(get_text, needle, seconds):
    deadline = time.time() + seconds
    while time.time() < deadline:
        if needle in get_text():
            return True
        time.sleep(0.05)
    return False


def run(extra_args, alt_screen, label):
    """One session in a pseudo console; checks the terminal handling it causes."""
    cfg_dir = tempfile.mkdtemp(prefix='rsh-tty-')
    with open(os.path.join(cfg_dir, 'config.json'), 'w', encoding='utf-8') as fh:
        json.dump({'url': URL, 'token': TOKEN}, fh)

    env = dict(os.environ)
    env['RSH_CONFIG_DIR'] = cfg_dir
    env['RSH_TOKEN'] = ''
    env['TERM'] = 'xterm-256color'

    session = 'tty-%s-%d' % (label, int(time.time()) % 100000)
    proc = PtyProcess.spawn(
        'node %s --url %s -S %s %s' % (CLIENT.replace('\\', '/'), URL, session, ' '.join(extra_args)),
        cwd=ROOT, env=env, dimensions=(30, 100),
    )

    local = []

    def reader():
        while True:
            try:
                chunk = proc.read(2048)
            except EOFError:
                return
            if chunk:
                local.append(chunk)
            else:
                time.sleep(0.02)

    threading.Thread(target=reader, daemon=True).start()

    def txt():
        return ''.join(local)

    def send(data):
        try:
            proc.write(data)
            return True
        except EOFError:
            return False

    try:
        check('[%s] PowerShell prompt shown' % label, wait_txt(txt, 'PS ', 25), repr(txt()[-200:]))
        head = txt()[:200]
        if alt_screen:
            check('[%s] alternate screen entered before the console draws' % label, '\x1b[?1049h' in head, repr(head[:120]))
            check('[%s] console starts at row 1 of the screen' % label, '\x1b[H' in head, repr(head[:160]))
        else:
            check('[%s] drawn inline, no alternate screen' % label, '\x1b[?1049h' not in txt(), 'alt-screen sequence found')
            check('[%s] console painted with cursor addressing' % label, '\x1b[2J' in head, repr(head[:120]))

        # a terminal answers ConPTY's DA query on stdin; that reply must be
        # filtered instead of being typed into the prompt
        send('\x1b[?1;2c')
        time.sleep(0.4)
        send('Write-Output "tty-check-%s-ok"\r' % label)
        check('[%s] typed command ran' % label, wait_txt(txt, 'tty-check-%s-ok' % label, 20), repr(txt()[-300:]))
        send('exit\r')
        deadline = time.time() + 12
        while time.time() < deadline and proc.isalive():
            time.sleep(0.2)
        check('[%s] client exited' % label, not proc.isalive(), 'still running')
    finally:
        try:
            proc.terminate(force=True)
        except Exception:
            pass
        shutil.rmtree(cfg_dir, ignore_errors=True)

    body = txt()
    plain = re.sub(r'\x1b\][^\x07\x1b]*(\x07|\x1b\\)', '', body)
    plain = re.sub(r'\x1b\[[0-9;?]*[a-zA-Z]', '', plain)
    check('[%s] DA answer never reached the prompt' % label, '[?1;2c' not in plain, repr(plain[:300]))
    tail = body.split('\x1b[?1049l')[-1] if '\x1b[?1049l' in body else body[-300:]
    if alt_screen:
        check('[%s] alternate screen left on exit' % label, '\x1b[?1049l' in body, repr(body[-160:]))
        check('[%s] input modes reset on exit' % label, '\x1b[?2004l' in tail, repr(tail[:120]))
    check('[%s] cursor visible again on exit' % label, '\x1b[?25h' in tail, repr(tail[-120:]))


def main():
    print('default (inline painting, native scrollback)')
    run([], False, 'inline')
    print('with --no-scroll (inline painting, no history)')
    run(['--no-scroll'], False, 'noscroll')
    print('with --alt-screen')
    run(['--alt-screen'], True, 'alt')
    print('\nall tty tests passed' if not failures else '\n%d failure(s): %s' % (len(failures), ', '.join(failures)))
    sys.exit(0 if not failures else 1)


if __name__ == '__main__':
    main()
