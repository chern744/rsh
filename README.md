# rsh — your laptop's PowerShell in your pocket

`rsh` gives your Android phone (Termux) a **real Windows console on your
laptop** — PowerShell over ConPTY, reachable from anywhere through a Cloudflare
tunnel or straight over your local network.

```
 Termux on the phone                Cloudflare Tunnel                 Windows laptop
 ─────────────────────              ─────────────────                 ──────────────
 rsh  ──── wss://<your-host> ────►  cloudflared  ────►  127.0.0.1:8690
                                                          └─ server/server.js
                                                               └─ server/pty_host.py  (ConPTY)
                                                                    └─ powershell.exe
```

* **A real console**, not a command runner: PSReadLine colours, Tab completion,
  history, `Ctrl+C`, prompts, full-screen tools — resized to your phone.
* **Nothing dies with the connection**: named shells live on the laptop. Lose
  signal, lock the phone, close Termux — `rsh` re-attaches and replays what was
  printed while you were away. One-shot commands keep running as jobs.
* **Swipe to scroll**: the client paints inline, so Termux's own scrollback
  holds the whole transcript (plus a built-in `Ctrl+Up` viewer).
* **Token protected**: nothing is accepted from the phone before the security
  token, and wrong tokens are locked out.

### Two halves, one repo

| Half | Folder | Runs on |
|---|---|---|
| Phone client | [`client/`](client/) | Termux (Android) — Node 22+, no npm packages |
| Laptop bridge | [`server/`](server/) | Windows 10/11 — Node 22+, Python + pywinpty |

You only need the **phone half** if someone already runs a bridge and gave you
its token. Otherwise set up both (5 minutes).

## Quick start

### A. Phone (Termux)

```bash
pkg install nodejs-lts git
git clone https://github.com/chern744/rsh ~/rsh
bash ~/rsh/install.sh
```

`install.sh` puts a small wrapper in `$PREFIX/bin/rsh` that runs the clone, so
later updates are just `cd ~/rsh && git pull`.

The client defaults to the author's bridge (`wss://rsh.proksycloud.stream`),
which only answers to its own token. For **your** bridge, give it the address
once with `-u` (or `export RSH_URL=…`).

Store the security token once, then connect:

```bash
rsh --login                 # paste the token; it is checked with the laptop
rsh                         # PowerShell on the laptop (session "main")
rsh -u wss://your-host.example.com --login    # another bridge
```

That's it. `rsh ls` runs one command, `rsh --help` lists everything, and
[`client/README.md`](client/README.md) is the full phone manual.

### B. Laptop (Windows) — run your own bridge

Prerequisites:

* [Node.js 22+](https://nodejs.org) — `node -v`
* Python 3.9+ with **pywinpty** — `py -m pip install pywinpty` (the default
  python.org install works; it does not have to be on `PATH` — the bridge finds
  it, or set `RSH_PYTHON`)
* Optional: [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
  if you want to reach it from outside your network

```powershell
git clone https://github.com/chern744/rsh C:\rsh
cd C:\rsh
npm install
py -m pip install pywinpty
npm run doctor                      # checks the above and tells you what is missing
npm run token                       # creates the security token and prints it once
powershell -ExecutionPolicy Bypass -File scripts\start-bridge.ps1
```

The token `npm run token` prints is what you paste into `rsh --login` on the
phone. Keep it on the laptop only (`config\security_token.txt`, never committed).

#### Option 1 — local network only (no Cloudflare)

```powershell
$env:RSH_HOST = '0.0.0.0'
powershell -ExecutionPolicy Bypass -File scripts\start-bridge.ps1 -NoTunnel
```

On the phone (`192.168.1.50` is the laptop's address):

```bash
rsh -u ws://192.168.1.50:8690 --login
```

The bridge still requires the token; allow TCP 8690 in Windows Firewall for
private networks only.

#### Option 2 — from anywhere (Cloudflare Tunnel)

You need a domain on Cloudflare and a tunnel (Zero Trust dashboard → Networks →
Tunnels → *Create a tunnel*, or `cloudflared tunnel create rsh`). Then:

```powershell
$env:CLOUDFLARE_API_TOKEN = '…'     # API token with Tunnel + DNS edit
$env:CLOUDFLARE_ACCOUNT_ID = '…'
$env:RSH_HOSTNAME = 'rsh.example.com'
$env:RSH_TUNNEL_NAME = 'rsh'
npm run setup                       # idempotent: DNS CNAME + ingress -> 127.0.0.1:8690
powershell -ExecutionPolicy Bypass -File scripts\start-bridge.ps1
```

`start-bridge.ps1` fetches the tunnel token into `config\tunnel-token.txt`
using those API credentials. Don't have them handy? Paste the tunnel token from
the dashboard into that file yourself.

Phone: `rsh -u wss://rsh.example.com --login`.

#### Keep it running

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start-bridge.ps1   # start bridge + tunnel
powershell -ExecutionPolicy Bypass -File scripts\stop-bridge.ps1    # stop both
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1  # start at logon
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1 -Uninstall
```

`start-bridge.ps1` launches things detached (they survive its console), logs to
`logs\`, and both the bridge and the tunnel connector are supervised by
`server/supervisor.js`: it restarts `server/server.js` (1s → 10s backoff) and
`cloudflared` (2s → 30s backoff) whenever either exits. That matters at logon,
when the scheduled task fires before the network is up: `cloudflared` gives up
at once without DNS, the supervisor retries until it connects, so the endpoint
comes back by itself after a reboot or a network blip. `start.bat` is a
shortcut for "start" on Windows.

## Everyday use

| Phone command | What it does |
|---|---|
| `rsh` | open (or re-attach to) the PowerShell session `main` |
| `rsh -S work` | a separate named shell, e.g. one per project |
| `rsh ls` | run one command, print its output, exit with its exit code |
| `rsh -C D:\projects\app npm run build` | one-shot in another directory |
| `rsh -s cmd` | interactive session running `cmd.exe` instead of PowerShell |
| `rsh --sessions` | list the shells alive on the laptop |
| `rsh --kill-session work` | stop one of them |
| `rsh --jobs` / `rsh --job j3` / `rsh --kill-job j3` | background commands: list, collect output (waits for the exit code), stop |
| `rsh --login [token]` / `rsh --logout` | store / forget the security token |
| `rsh -u <url>` | use another bridge (default `wss://rsh.proksycloud.stream`) |
| `rsh --help` / `rsh --version` | options, client and server versions |

Inside the session: `Ctrl+C` interrupts, `Ctrl+]` detaches (the shell keeps
running on the laptop), `exit` closes it. Arrows, Tab and history behave like
PowerShell because it **is** PowerShell.

### Scrolling

**Just swipe** — like in any other terminal. The client paints the session
inline on the normal screen (it keeps a local copy of the console and repaints
the visible rows), and every line that scrolls off the top is pushed into
Termux's own scrollback. New output keeps arriving while you read back.

**The soft keyboard does not disturb the session.** Opening it only changes how
much of the console *fits* on the screen: the console keeps its size on the
laptop and the phone shows the rows that end at the cursor line — which is
where the prompt is, even on a fresh console where it sits right below the
banner near the top. Termux moves the rows that no longer fit into its
scrollback; closing the keyboard pulls them back. Nothing is re-sent, nothing
is lost, and a sliding keyboard (many quick resizes) is handled the same way.
`--alt-screen` mode has no native scrollback, so there the console follows the
terminal size as usual.

**Zooming and rotation are safe too.** Pinching to zoom changes the number of
columns (as does rotating the phone). The client re-wraps its screen model the
same way the laptop console does — soft-wrapped rows are joined and split at
the new width, hard line breaks stay — then rebuilds the terminal's scrollback
from the model, so a long line is never cut off: it is re-wrapped, in one
piece, at whatever width the screen has now.

There is also a key-driven viewer, handy with `--alt-screen` or terminals with
no scrollback: `Ctrl+Up` / `Ctrl+Down` (line), `Ctrl+PgUp` / `Ctrl+PgDn` (page);
inside it `k`/`j`/arrows, `b`/space, `g`/`G`, `q`/`Esc`/`Ctrl+C`. The bottom
row shows `rsh scroll 12 lines up (38-60 of 97)`; new output is flagged
`[new output below]`. `--scrollback <n>` (default 2000) sets the viewer buffer,
`--no-scroll` disables the history and the keys, `--alt-screen` keeps the old
full-screen drawing mode (no native scrollback).

### Nothing dies with the connection

| What happens | Interactive shell | One-shot `rsh <cmd>` |
|---|---|---|
| phone offline / signal lost | client keeps retrying with backoff (400 ms → 5 s, up to 90 tries) and re-attaches on its own, even when several attempts in a row fail; output produced meanwhile is replayed | job keeps running; the client prints `job jN keeps running` and exits |
| coming back | `rsh` re-attaches to the same shell, state + scrollback intact - even if the laptop still holds the dead socket of the lost link (it is probed, and taken over when it does not answer) | `rsh --jobs` lists it, `rsh --job jN` prints its output and waits for the exit code |
| `Ctrl+]` / Termux killed | shell keeps running, re-attach whenever | job keeps running |
| laptop reboots / network blips | supervisor restarts the bridge and the tunnel connector; shells are gone (they lived in that session) but the endpoint comes back by itself | job ends with the session |
| idle timer | reaps only a shell that has been **completely silent** for `RSH_IDLE_MS` (15 min); a shell that is still printing is never reaped | finished jobs (output + exit code) stay for `RSH_RESULT_TTL_MS` (15 min) |
| stopping it | `exit`, or `rsh --kill-session <name>` | `rsh --kill-job jN` |

* State that persists in a shell: variables, functions, `cd`, `$env:` changes,
  history, and whatever command is running.
* The bridge keeps the last `RSH_HISTORY_BYTES` (512 KiB) of console output and
  replays it on re-attach (ConPTY itself only sends diffs).
* `rsh -S <name>` gives several shells side by side; asking for a name that is
  already attached gives you `<name>-2` instead of stealing it - unless that
  connection stopped answering (its phone went offline without closing the
  socket): then the shell is taken over after a 2 s liveness probe, so the
  phone that came back gets *its* shell back, state and all.
* Console output is flow-controlled, never dropped: if the phone's socket
  backs up, the bridge stops reading the console (ConPTY holds the shell) and
  resumes when the socket drains or when the shell is re-attached.
* Jobs cap at 16 MB of output, then they are stopped.

## Configuration

Everything has a sane default; set these only if you need to.

**Phone client**

| Variable | Meaning |
|---|---|
| `RSH_URL` | default bridge endpoint (same as `-u`) |
| `RSH_TOKEN` | token for this run (overrides the stored one) |
| `RSH_CONFIG_DIR` | where `config.json` lives (default `~/.config/rsh`) |

**Laptop bridge**

| Variable | Default | Meaning |
|---|---|---|
| `RSH_HOST` | `127.0.0.1` | listen address (`0.0.0.0` for LAN) |
| `RSH_PORT` | `8690` | listen port |
| `RSH_TOKEN` / `RSH_TOKEN_FILE` | `config/security_token.txt` | security token |
| `RSH_MAX_SESSIONS` | `8` | concurrent shells |
| `RSH_IDLE_MS` | `900000` | reap a completely silent shell after this |
| `RSH_HISTORY_BYTES` | `524288` | console replay buffer |
| `RSH_RESULT_TTL_MS` | `900000` | how long finished jobs are kept |
| `RSH_SHELL` | `powershell.exe` | default interactive shell |
| `RSH_TAKEOVER_PROBE_MS` | `2000` | how long the connection holding a shell has to answer when another one asks for the same name (no answer → the shell is taken over) |
| `RSH_FLOW_PAUSE_BYTES` / `RSH_FLOW_RESUME_BYTES` | `2097152` / `524288` | queued-for-the-phone bytes at which the console is held back / let flow again |
| `RSH_PYTHON` | auto-detected | interpreter for `pty_host.py` (needs `pywinpty`); when unset the bridge tries `python`, `python3`, `py -3`, then `C:\Python3*`, `%LOCALAPPDATA%\Programs\Python\Python3*`, Program Files |
| `RSH_CLOUDFLARED` | auto-detected | `cloudflared.exe` for the supervised tunnel connector (else `PATH`, then `C:\Program Files (x86)\cloudflared`) |

**Scripts**

| Variable | Used by |
|---|---|
| `RSH_HOSTNAME`, `RSH_ORIGIN`, `RSH_TUNNEL_NAME` | `scripts/setup-cloudflare.js` (defaults: `rsh.proksycloud.stream`, `http://127.0.0.1:8690`, `rcmd`) |
| `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` | `setup-cloudflare.js`, `fetch-tunnel-token.js` |
| `RSH_TUNNEL_TOKEN_FILE` | where the tunnel token is stored (`config/tunnel-token.txt`) |
| `GITHUB_ACCESS_TOKEN` | `scripts/publish.js` (`npm run publish`) |
| `RSH_GITHUB_OWNER`, `RSH_GITHUB_REPO` | target repo for `scripts/publish.js` (defaults `chern744/rsh`) |

## Security

* The endpoint is public; **every** request must present the security token
  before the laptop answers anything (constant-time compare). Commands before
  auth get `4401`, a wrong token `4403`, 5 wrong tries from one address → a 10
  minute lockout (`429`), and sessions beyond the limit get `503`.
* The token lives only on the laptop (`config\security_token.txt`, gitignored)
  and on your phone (`~/.config/rsh/config.json`, mode 600). It is never
  committed, never logged, never printed by scripts.
* Rotate it on the laptop with `npm run token` (then restart the bridge) and run
  `rsh --login` again on the phone. Lost phone → rotate; the old token is dead.
* Traffic is TLS from the phone to Cloudflare and from the laptop's
  `cloudflared` to Cloudflare. The bridge itself only listens on loopback unless
  you set `RSH_HOST`.

## Troubleshooting

| Message | Meaning | Fix |
|---|---|---|
| `invalid security token` | stored token is not the laptop's | `rsh --login` with the token from `config\security_token.txt` |
| `cannot reach wss://…` | no connection to Cloudflare, or the bridge is down | interactive shell keeps retrying by itself; on the laptop run `scripts\start-bridge.ps1` (the supervisor brings a dead connector back, look for `[supervisor] tunnel …` in `logs\bridge.log`) |
| `the laptop did not answer in time` | tunnel up, bridge not listening | same as above; log: `logs\bridge.log` |
| `the console host could not start (…)` | the bridge could not launch its Python / pywinpty, or `pty_host.py` died at startup | run `npm run doctor` on the laptop; it names the interpreter it finds. Fix the Python install, or set `RSH_PYTHON` to a Python that has pywinpty |
| `the laptop did not open a shell …` | the bridge accepted the request but no console ever started (and it said nothing) | look at `logs\bridge.log` on the laptop: the line right after `shell …: starting` says why (`pty_host … stderr`, `failed: …`) |
| `too many wrong tokens` | 5 failed attempts from your address | wait 10 minutes |
| `the laptop is busy` | 8 sessions open | `rsh --sessions`, then `rsh --kill-session <name>` |
| `the laptop bridge is older (protocol N)` | bridge not restarted after update | restart it on the laptop |
| `giving up after N tries` | link stayed down ~10 minutes | run `rsh` again when you are back online |
| `this Node has no WebSocket` | Node older than 22 | `pkg install nodejs-lts` |
| `rsh: command not found` | not installed | `bash ~/rsh/install.sh` |
| bridge exits at once / no console | pywinpty missing | `py -m pip install pywinpty`, then `npm run doctor` |
| tunnel not connecting | missing/expired tunnel token, or started before the network was ready | re-run `scripts\start-bridge.ps1` with `CLOUDFLARE_API_TOKEN`, or paste the token in `config\tunnel-token.txt` (the supervisor retries the connector on its own); logs: `logs\cloudflared.log`, `logs\bridge.log` |

`npm run doctor` on the laptop checks Node, `ws`, Python + pywinpty (it scans
`RSH_PYTHON`, `python`, `py` and the usual install folders, so it also works
when Python is not on PATH), `cloudflared`, the security token, the tunnel
token and whether the bridge is listening — each with the exact command to fix
it. The bridge resolves its Python the same way at startup and logs which one
it picked: `console host python: …` in `logs\bridge.log`.

## Repository layout

| Path | Role |
|---|---|
| `client/rsh.mjs` | Termux client: `rsh`, `rsh <cmd>`, `-S <session>`, `--sessions`, `--jobs`/`--job`/`--kill-job`, auto-reconnect, `--login`, inline painting |
| `client/vt.mjs` | client-side screen model (grid + scrollback) behind native scrolling |
| `client/install.sh` | installs the `rsh` wrapper in Termux `$PREFIX/bin` |
| `client/README.md` | full phone manual |
| `server/server.js` | WebSocket bridge: auth, persistent named shells, jobs, limits, logging |
| `server/pty_host.py` | ConPTY host (pywinpty) — one interactive console per shell |
| `server/supervisor.js` | restarts the bridge and the tunnel connector (`cloudflared`) if either exits |
| `scripts/start-bridge.ps1` / `stop-bridge.ps1` | start / stop bridge + tunnel connector, detached |
| `scripts/install-autostart.ps1` | scheduled task `start-rsh` at logon |
| `scripts/doctor.js` | prerequisite + status check (`npm run doctor`) |
| `scripts/gen-token.js` | create/rotate `config/security_token.txt` (`npm run token`) |
| `scripts/setup-cloudflare.js` | DNS CNAME + tunnel ingress (`npm run setup`) |
| `scripts/fetch-tunnel-token.js` | tunnel token → `config/tunnel-token.txt` |
| `scripts/publish.js` | publish the whole project to GitHub (`npm run publish`) |
| `rsh.mjs`, `vt.mjs` (repo root) | thin shims into `client/`, so clones made from the old client-only layout keep working after `git pull` |
| `install.sh` | top-level shortcut for `client/install.sh` |
| `start.bat` | double-click start on Windows |
| `test/*.mjs`, `test/*.py` | test suite (below) |

## Tests

```powershell
npm test            # vt, protocol, sessions, jobs, reconnect, flow control, client, inline history, tunnel, e2e, leak check
npm run test:tty    # client inside a real pseudo console (Python + pywinpty)
node test\secrets-test.mjs   # leak check: workspace, logs, public repo
```

`npm test` covers the bridge locally (protocol/auth, persistent shells including
taking a shell back from a phone that went silent, jobs, reconnect through a
cut proxy including a multi-second outage where attempts fail, console flow
control, client behaviour, the screen model, native scrollback into the terminal transcript)
and then, if the tunnel is reachable, the live endpoint end-to-end. `npm run test:tty` runs the client in a real
pseudo console: terminal handling (`test/tty-client-test.py`), the `Ctrl+Up`
viewer (`test/tty-scroll-test.py`) and the soft keyboard — open, close,
animated, typing and output while open — against a model of Termux's screen
(`test/tty-resize-test.py`). `test/tunnel-test.mjs` and
`test/e2e-tunnel-client.mjs` require this laptop's bridge + tunnel and its
`config/security_token.txt`; they fail cleanly when it is not running. The
resize and zoom tests play Termux's screen in `test/termux_model.py`, which
mirrors Termux's `TerminalBuffer.resize()` (blank-skip shifts, transcript
pull-back on grow, re-wrap on width change).

## How it works (protocol v3)

Text frames are JSON, binary frames are raw console bytes.

```
client → server   {"type":"auth","token":"…","protocol":3}     first frame, nothing works before it
                  {"type":"shell","session":"main","cols":120,"rows":30}
                  {"type":"exec","cmd":"ls","cwd":"…"}         start a job (piped, streams output, survives drops)
                  {"type":"watch","job":"j3"}                  re-attach to a job (replays its output)
                  {"type":"jobs"}  {"type":"kill-job","job":"j3"}
                  {"type":"resize","cols":…,"rows":…}
                  {"type":"input","data":"dir\r"}
                  {"type":"signal","name":"intr"}              Ctrl+C
                  {"type":"list"}  {"type":"kill-session","session":"main"}
                  {"type":"kill"}  {"type":"ping"}
                  <binary>                                     keystrokes
server → client   {"type":"ready","host":…,"user":…,"protocol":3,"server":"1.2.0","shells":[…]}
                  {"type":"started","session":"main","reattached":false}
                  {"type":"started","session":"exec","job":"j3","cmd":"…"}
                  <binary>                                     console / command output (history replayed on re-attach)
                  {"type":"exit","code":0,"job":"j3"}
                  {"type":"detached","job":"j3","state":"running"}
                  {"type":"sessions","sessions":[{name,attached,idleSec,ageSec,pid,shell}]}
                  {"type":"jobs","jobs":[{id,cmd,state,code,ageSec,bytes}]}
                  {"type":"notice","message":…}  {"type":"pong"}  {"type":"error","message":…}
```

Close codes: `4401` auth required, `4403` invalid security token, `429` (HTTP
upgrade) locked out, `503` (HTTP upgrade) too many sessions.

### Cursor and terminal handling

ConPTY paints with absolute cursor positions counted from row 1 of its own
screen, so its bytes cannot be dumped into a terminal that already has content.
The client therefore renders the console itself from `client/vt.mjs`: absolute
positions are resolved against the local model and written as a clean
whole-screen repaint (`ESC[H ESC[2J` + rows + cursor), so the cursor always
ends up where the console says.

* no alternate screen by default → the phone's own scrollback works;
* terminal *answers* (DA, cursor position, colour reports) are filtered out of
  stdin, so ConPTY's queries never get typed into PowerShell;
* the model is the console transcript (scrollback + screen) and the phone
  terminal holds the same transcript; the phone screen shows a window of
  `rows` lines that ends at the cursor line, which is why the keyboard only
  changes the window and never the console:
  * a height shrink sends nothing at all — Termux shifts its screen just far
    enough to keep the cursor visible (blank rows below the cursor go first),
    which is exactly the window the model computes, and the rows that leave
    the top land in its scrollback;
  * closing the keyboard lets Termux pull rows back out of its scrollback into
    the screen; the client follows that (same arithmetic), so the transcript
    never duplicates or loses a line;
  * a width change (pinch-to-zoom, rotation) re-wraps the model exactly like
    the console does (`vt.reflow`: soft-wrapped rows joined and re-split, the
    cursor keeps its place in the text), resizes the console
    (`{"type":"resize"}`), and rebuilds the terminal's scrollback from the
    model (`ESC[3J` + the transcript) because the terminal re-wrapped its own
    copy differently; a terminal that grew taller than the console ever was
    resizes the console and repaints the window;
  * the scroll viewer works on the same buffer with the keyboard open;
* on exit the terminal is left on a clean line with the cursor visible and SGR
  reset (`--alt-screen` additionally resets `ESC[?2004l`, `ESC[?1004l`,
  `ESC[?1l` and leaves the alternate screen).

The bridge pings every 25 s and drops sockets that stop answering; the client
sends its own JSON ping every 20 s and answers protocol pings.

## License

[MIT](LICENSE)
