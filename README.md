# rsh — remote shell into this laptop

Put this laptop's PowerShell in your pocket. The phone (Termux) clones a small
public repo, runs `rsh`, types the security token, and is inside a real
PowerShell console on this machine:

```
Termux                           Cloudflare                        this laptop
~ $ rsh  ──────── wss://rsh.proksycloud.stream ────────► 127.0.0.1:8690
PS C:\Users\Bryce> ls                                     ConPTY ── powershell.exe
```

The command is `rsh` (`rcmd` was the earlier name; the older HTTP bridge on
`rcmd.proksycloud.stream` is a separate, untouched setup).

| Piece | Where |
|---|---|
| Termux client (public) | https://github.com/chern744/rsh (`client/` folder; `install.sh` finds it wherever the repo is cloned) |
| Public endpoint | `wss://rsh.proksycloud.stream` (Cloudflare tunnel `rcmd`) |
| Bridge on this laptop | `server/server.js` → `ws://127.0.0.1:8690` → `server/pty_host.py` (pywinpty) |
| Security token | `config/security_token.txt` (never committed, never logged, never printed by scripts) |

Nothing is accepted before the token: an unauthenticated frame gets
`4401`, a wrong token gets `4403` (5 wrong tries from one address → 10 minute
lockout). The bridge only listens on loopback; the tunnel is the only way in.

## Phone side (Termux)

```bash
pkg install nodejs-lts git
git clone https://github.com/chern744/rsh ~/rsh
bash ~/rsh/install.sh        # top-level shortcut -> client/install.sh

rsh --login        # paste the token from config/security_token.txt on the laptop
rsh                # interactive PowerShell (session "main")
rsh ls             # one-shot command
rsh --sessions     # shells alive on the laptop
```

Full user documentation lives in [`client/README.md`](client/README.md) (it is
the README of the public repo).

## Persistent shells — nothing dies with the connection

An interactive console is a **named shell** owned by the bridge, not by the
socket; a one-shot command is a **job** with an id, also owned by the bridge.
A broken link only drops the *watch*.

| What happens | Interactive shell | One-shot `rsh <cmd>` |
|---|---|---|
| phone offline / signal lost | client retries with backoff and re-attaches on its own; output produced meanwhile is replayed | job keeps running; client prints `job jN keeps running` and exits |
| coming back | `rsh` (or the automatic reconnect) re-attaches to the same shell, state + scrollback intact | `rsh --jobs` lists it, `rsh --job jN` prints its output and waits for the exit code |
| `Ctrl+]` / Termux killed | shell keeps running, re-attach when you like | job keeps running |
| idle timer | only reaps a shell that has been **completely silent** for `RSH_IDLE_MS` (15 min) — a shell that is still printing is never reaped | finished jobs (output + exit code) are kept for `RSH_RESULT_TTL_MS` (15 min) |
| stopping it | `exit` in PowerShell, or `rsh --kill-session <name>` | `rsh --kill-job jN` |

Details:

* state that persists in a shell: variables, functions, `cd`, `$env:` changes,
  history, and whatever command is running;
* the bridge keeps the last 512 KiB of console output and replays it on
  re-attach (ConPTY itself only sends diffs);
* `rsh -S <name>` keeps several shells side by side; asking for a name that is
  already attached gives you `<name>-2` instead of stealing it;
* jobs cap at 16 MB of output (`MAX_EXEC_OUTPUT`), then they are stopped.

## Scrolling (native, via inline painting)

The client now paints the session **inline on the normal screen** instead of
using the alternate screen. It keeps a local copy of the console (`client/vt.mjs`)
and writes it to the terminal itself:

* the visible `rows` are repainted in place (`ESC[H ESC[2J` + rows + cursor), so
  the cursor lands where ConPTY says;
* when the console scrolls, the client emits `rows`-bottom line feeds — the
  terminal pushes exactly the lines that left the top into **its own
  scrollback**, which is what the phone's swipe gesture scrolls;
* the terminal screen mirrors the console, so pushes stay in order; a burst
  that scrolls more than a screenful is handled by clearing (history is kept)
  and re-emitting the block from the last pushed line;
* on re-attach the bridge replays the console: the replay updates the screen
  but is not pushed into history again (the transcript already has it);
* `--alt-screen` keeps the old drawing mode (no native scrollback).

On top of that the client keeps the key-driven viewer: `Ctrl+Up`/`Ctrl+Down`
(`ESC[1;5A` / `ESC[1;5B`) line, `Ctrl+PgUp`/`Ctrl+PgDn` page, and inside the
viewer `k`/`j`/arrows, `b`/space, `g`/`G`, `q`/`Esc`/`Ctrl+C`; the bottom row is
a status band (`rsh scroll 12 lines up (38-60 of 97)`), new output is flagged
`[new output below]`, and leaving repaints the live screen. `--scrollback <n>`
sets how many lines the model keeps (default 2000), `--no-scroll` disables it
all and lets `Ctrl+Up/Down` go to the laptop.

## Cursor / terminal handling

ConPTY paints with absolute cursor positions counted from row 1 of its own
screen, so its bytes cannot be dumped into a terminal that already has content —
that was the original cursor glitch. The client therefore renders the console
itself from `client/vt.mjs` (inline painting, see above): absolute positions are
resolved against the local model and written as a clean whole-screen repaint,
so the cursor always ends up where the console says.

* no alternate screen by default → the phone's own scrollback works;
* terminal *answers* (DA, cursor position, colour reports) are filtered out of
  stdin, so ConPTY's queries never get typed into PowerShell;
* window resizes (`SIGWINCH`) are forwarded to the laptop console and the local
  model is refitted;
* on exit the terminal is left on a clean line with the cursor visible and SGR
  reset (`--alt-screen` additionally resets `ESC[?2004l`, `ESC[?1004l`,
  `ESC[?1l` and leaves the alternate screen).

## Laptop side

```powershell
powershell -ExecutionPolicy Bypass -File scripts\start-bridge.ps1    # start bridge + tunnel connector
powershell -ExecutionPolicy Bypass -File scripts\stop-bridge.ps1     # stop both
powershell -ExecutionPolicy Bypass -File scripts\install-autostart.ps1  # task "start-rsh" at logon
node scripts\gen-token.js                                            # rotate the security token
node scripts\setup-cloudflare.js                                     # DNS + tunnel ingress (idempotent)
node scripts\publish-client.js                                       # push client/ to github.com/chern744/rsh
```

`start-bridge.ps1` launches things through `Win32_Process.Create`, so they
survive the console that started them; they are logged in `logs\`. The bridge
runs under `server/supervisor.js`, which restarts `server/server.js` if it dies
(1s → 10s backoff). The tunnel connector is `cloudflared tunnel run` for the
`rcmd` tunnel (token fetched on demand from the Cloudflare API into
`config/tunnel-token.txt`).

`install-autostart.ps1` registers the scheduled task **start-rsh** (at logon,
current user) that runs `scripts\start-bridge.ps1` hidden.

### Requirements on this laptop

* Node.js 22+ (v26 here) with `ws` installed (`npm install` in this folder)
* Python with `pywinpty` (`python -m pip install pywinpty`) — owns the ConPTY
* `cloudflared` on PATH
* `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` in the environment, for
  `setup-cloudflare.js` and `fetch-tunnel-token.js`
* `GITHUB_ACCESS_TOKEN` in the environment, for `publish-client.js`

## Protocol (v3)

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

Close codes: `4401` auth required, `4403` invalid security token,
`429` (HTTP upgrade) locked out, `503` (HTTP upgrade) too many sessions.

Environment knobs on the laptop: `RSH_PORT` (8690), `RSH_TOKEN`/`RSH_TOKEN_FILE`,
`RSH_IDLE_MS` (900000), `RSH_MAX_SESSIONS` (8), `RSH_HISTORY_BYTES` (524288),
`RSH_RESULT_TTL_MS` (900000), `RSH_SHELL` (powershell.exe), `RSH_PYTHON`.

## Files

| Path | Role |
|---|---|
| `server/server.js` | WebSocket bridge: auth, persistent named shells, limits, logging |
| `server/pty_host.py` | ConPTY host (pywinpty) — one interactive console per shell |
| `server/supervisor.js` | restarts the bridge if it exits |
| `client/vt.mjs` | the client-side screen model behind scrolling (grid + scrollback) |
| `client/rsh.mjs` | Termux client: `rsh`, `rsh <cmd>`, `-S <session>`, `--sessions`, `--jobs`/`--job`/`--kill-job`, auto-reconnect, `--login`/`--logout` |
| `client/install.sh` | installs the `rsh` wrapper in Termux `$PREFIX/bin` |
| `client/README.md` | user docs for the public repo |
| `scripts/start-bridge.ps1` | start bridge + tunnel connector, detached |
| `scripts/stop-bridge.ps1` | stop them |
| `scripts/install-autostart.ps1` | scheduled task `start-rsh` at logon |
| `scripts/gen-token.js` | create/rotate `config/security_token.txt` |
| `scripts/setup-cloudflare.js` | DNS CNAME + tunnel ingress for `rsh.proksycloud.stream` |
| `scripts/fetch-tunnel-token.js` | tunnel token → `config/tunnel-token.txt` |
| `scripts/publish-client.js` | publish `client/` to the public repo (and drop retired files) |
| `test/protocol-test.mjs` | bridge protocol + auth gate (local) |
| `test/session-test.mjs` | persistent shells: state, detach/re-attach, siblings, kill, idle reaping |
| `test/jobs-test.mjs` | one-shot jobs survive disconnects; busy shells are never reaped |
| `test/reconnect-test.mjs` | client survives a cut link (interruptible proxy): auto re-attach, job pickup |
| `test/client-test.mjs` | client behaviours (local) |
| `test/vt-test.mjs` | screen model: text, wrap, CUP, erase, SGR, wide chars, regions, scroll windows |
| `test/inline-history-test.mjs` | native scrollback: the client output fed into a screen model must leave every scrolled line in the transcript |
| `test/tty-scroll-test.py` | scrolling in a real pseudo console: Ctrl+Up, paging, Home, q, shell still works |
| `test/tty-client-test.py` | client inside a real ConPTY: alternate screen, mode resets, input filter |
| `test/tunnel-test.mjs` | endpoint through Cloudflare, pinned resolver |
| `test/e2e-tunnel-client.mjs` | real client → `wss://rsh.proksycloud.stream` |
| `test/demo-session.mjs` | plain-text transcript of a live session |
| `test/secrets-test.mjs` | leak check: workspace, logs and the public repo |
| `config/security_token.txt` | **secret** (gitignored) |
| `config/tunnel-token.txt` | **secret** (gitignored) |
| `logs/bridge.log` | auth + session events (no secrets) |

## Tests

```powershell
npm test                            # protocol, sessions, jobs, reconnect, client, tunnel, e2e, leak check
npm run test:tty                    # client inside a pseudo console (python + pywinpty)
node test\session-test.mjs          # persistent shell behaviour in detail
node test\demo-session.mjs          # what the phone shows
```

## Notes / limits

* 8 concurrent sessions; 16 MB of output per one-shot command, then it stops.
* The bridge pings every 25 s and drops sockets that stop answering; the client
  sends its own JSON ping every 20 s and answers protocol pings.
* One console per named shell; `Ctrl+]` detaches, `exit` or
  `rsh --kill-session <name>` closes it. Interactive sessions reconnect by
  themselves after a drop; one-shot commands become jobs (`--jobs`, `--job`).
* `rsh -s cmd` runs `cmd.exe` instead of PowerShell for that shell;
  `rsh --help` lists the rest.
* One-shot `rsh <cmd>` runs in a fresh, short-lived PowerShell: no session
  state, no cwd carry-over (use `-C <dir>` or the interactive shell).
* If the console has printed more than `RSH_HISTORY_BYTES`, a re-attaching
  client gets the newest part plus a notice.
