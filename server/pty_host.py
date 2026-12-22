#!/usr/bin/env python3
"""ConPTY host for the rsh bridge.

Spawned by server.js. Owns one Windows pseudo console (ConPTY) running an
interactive shell, and relays it over a loopback TCP socket to the bridge.

    python pty_host.py --port 51234 --shell powershell.exe --cwd C:\\Users\\me --cols 120 --rows 30

Wire format (both directions), 5 byte header + payload:

    +--------+----------------+---------------------------+
    | type 1 | length 4 (BE)  | payload (length bytes)    |
    +--------+----------------+---------------------------+

    type 0  raw console bytes (keystrokes -> ConPTY,
                               ConPTY output -> bridge)
    type 1  control message, UTF-8 JSON:
              bridge -> host : {"t":"resize","cols":120,"rows":30}
                               {"t":"input","data":"..."}   (text input)
                               {"t":"signal","name":"intr"} (Ctrl+C to child)
                               {"t":"kill"}                 (stop the console)
              host -> bridge : {"t":"hello","pid":1234}
                               {"t":"exit","code":0}
                               {"t":"error","message":"..."}

The process exits when the console exits or the bridge goes away.
"""

import argparse
import json
import os
import socket
import struct
import sys
import threading

try:
    from winpty import PtyProcess
except Exception as exc:  # pragma: no cover - reported to the bridge
    print("pywinpty is missing (python -m pip install pywinpty): %s" % exc,
          file=sys.stderr)
    raise

HEADER = struct.Struct(">BI")


def encode(kind, payload):
    return HEADER.pack(kind, len(payload)) + payload


class Host:
    def __init__(self, sock, proc):
        self.sock = sock
        self.proc = proc
        self.write_lock = threading.Lock()
        self.done = threading.Event()

    # ---- bridge -> console ------------------------------------------------
    def send(self, kind, payload):
        with self.write_lock:
            self.sock.sendall(encode(kind, payload))

    def send_control(self, obj):
        self.send(1, json.dumps(obj).encode("utf-8"))

    def pump_pty(self):
        """ConPTY output -> bridge (runs in a reader thread)."""
        last = 0.0
        while True:
            try:
                chunk = self.proc.read(4096)
            except EOFError:
                break
            except Exception as exc:  # console torn down mid-read
                sys.stderr.write("pty read failed: %r\n" % (exc,))
                break
            if chunk is None:
                break
            if chunk == "":
                # pywinpty returns '' instead of raising once the process ends
                import time
                if not self.proc.isalive():
                    break
                time.sleep(0.01)
                continue
            try:
                self.send(0, chunk.encode("utf-8", "replace"))
            except OSError:
                return
            last += len(chunk)
        try:
            code = self.proc.exitstatus
        except Exception:
            code = None
        if code is None:
            try:
                code = self.proc.wait() if not self.proc.isalive() else None
            except Exception:
                code = None
        try:
            self.send_control({"t": "exit", "code": code})
        except OSError:
            pass
        self.done.set()

    def handle_control(self, message):
        kind = message.get("t")
        if kind == "resize":
            cols = max(20, min(500, int(message.get("cols") or 80)))
            rows = max(5, min(200, int(message.get("rows") or 24)))
            try:
                self.proc.setwinsize(rows, cols)
            except Exception as exc:
                sys.stderr.write("resize failed: %r\n" % (exc,))
        elif kind == "input":
            data = message.get("data") or ""
            if data:
                self.proc.write(data)
        elif kind == "signal":
            # Ctrl+C as a keypress, so an interactive child handles it
            try:
                self.proc.write("\x03")
            except Exception:
                pass
        elif kind == "kill":
            self.terminate()

    def terminate(self):
        try:
            self.proc.terminate(force=True)
        except Exception:
            pass
        self.done.set()

    def pump_socket(self):
        """bridge -> console (runs in the main thread)."""
        buf = b""
        while not self.done.is_set():
            try:
                data = self.sock.recv(65536)
            except OSError:
                break
            if not data:
                break
            buf += data
            while len(buf) >= HEADER.size:
                kind, length = HEADER.unpack_from(buf, 0)
                if len(buf) < HEADER.size + length:
                    break
                payload = buf[HEADER.size:HEADER.size + length]
                buf = buf[HEADER.size + length:]
                if kind == 0:
                    try:
                        self.proc.write(payload.decode("utf-8", "replace"))
                    except Exception:
                        pass
                elif kind == 1:
                    try:
                        self.handle_control(json.loads(payload.decode("utf-8")))
                    except Exception as exc:
                        sys.stderr.write("bad control frame: %r\n" % (exc,))
        self.terminate()


def connect(port, timeout=20.0):
    import time
    deadline = time.time() + timeout
    while True:
        try:
            sock = socket.create_connection(("127.0.0.1", port), timeout=5)
            sock.settimeout(None)
            return sock
        except OSError:
            if time.time() > deadline:
                raise
            time.sleep(0.05)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--shell", default="powershell.exe")
    ap.add_argument("--cwd", default=os.path.expanduser("~"))
    ap.add_argument("--cols", type=int, default=120)
    ap.add_argument("--rows", type=int, default=30)
    ap.add_argument("--argv", default="", help="JSON list: override the shell argv")
    args = ap.parse_args()

    cwd = args.cwd if os.path.isdir(args.cwd) else os.path.expanduser("~")
    argv = json.loads(args.argv) if args.argv else [args.shell]

    proc = PtyProcess.spawn(
        argv,
        cwd=cwd,
        env=dict(os.environ),
        dimensions=(max(5, args.rows), max(20, args.cols)),
    )

    sock = connect(args.port)
    host = Host(sock, proc)

    def on_socket_data():
        host.pump_socket()
        try:
            sock.close()
        except OSError:
            pass

    try:
        host.send_control({"t": "hello", "pid": proc.pid})
        reader = threading.Thread(target=host.pump_pty, daemon=True)
        reader.start()
        on_socket_data()
        reader.join(timeout=3.0)
    finally:
        try:
            proc.terminate(force=True)
        except Exception:
            pass
        try:
            sock.close()
        except OSError:
            pass


if __name__ == "__main__":
    main()
