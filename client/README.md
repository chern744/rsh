# rsh — your laptop's PowerShell in Termux

A real Windows console on your laptop from your phone, tunnelled through
Cloudflare (or straight over your LAN):

```
Termux:  rsh   ->  wss://<your-bridge>  ->  PowerShell on the laptop
```

Nothing runs on the laptop until you type the **security token** — the endpoint
is public, the token is not, and it never appears in this repo.

This folder is the **phone client**. The laptop side (bridge + setup scripts)
lives in [`server/`](../server/) and [`scripts/`](../scripts/) of the same repo;
the [main README](../README.md) explains how to run your own bridge.

## Install (Termux)

```bash
pkg install nodejs-lts git
git clone https://github.com/chern744/rsh ~/rsh
bash ~/rsh/install.sh
```

(Or as one line: `pkg install -y nodejs-lts git && git clone --depth 1 https://github.com/chern744/rsh ~/rsh && bash ~/rsh/install.sh`)

`install.sh` puts a wrapper in `$PREFIX/bin/rsh` that runs `node` on
`client/rsh.mjs`, so `cd ~/rsh && git pull` updates the command.

The default bridge is the author's (`wss://rsh.proksycloud.stream`). To use
another one, pass `-u wss://your-host` (or `export RSH_URL=…`) — or skip this
section and set up your own bridge from the [main README](../README.md).

## First run: the security token

Get the token from the laptop (`config\security_token.txt` in the bridge
folder) and store it once:

```bash
rsh --login          # asks for the token, hidden, then checks it with the laptop
```

It is saved to `~/.config/rsh/config.json` (mode 600). `rsh --login` again to
change it, `rsh --logout` to forget it. `RSH_TOKEN=...` overrides it for one
command.

A wrong token is refused by the laptop with `invalid security token`, and 5
wrong tries lock that phone's address out for 10 minutes.

## Use

```console
~ $ rsh
Windows PowerShell 5.1
Copyright (C) Microsoft Corporation. All rights reserved.

PS C:\Users\Bryce> ls

    Directory: C:\Users\Bryce

Mode                 LastWriteTime         Length Name
----                 -------------         ------ ----
d-----       11/13/2026  6:11 PM                .agent-browser
d-----       11/12/2026  2:42 PM                .agents
......
PS C:\Users\Bryce>
```

That is a real PowerShell console (Windows ConPTY) on the laptop: PSReadLine
syntax colours, Tab completion, arrows, history, `Ctrl+C`, prompts, full-screen
tools — and the console is resized to your phone's window.

| Command | What it does |
|---|---|
| `rsh` | open (or re-attach to) the PowerShell session `main` |
| `rsh -S work` | a separate named shell, e.g. one per project |
| `rsh ls` | run one command, print output, exit with its exit code |
| `rsh "dir /b \| findstr txt"` | one-shot with PowerShell syntax |
| `rsh -C D:\projects\app npm run build` | one-shot in another directory |
| `rsh -s cmd` | interactive session running `cmd.exe` instead of PowerShell |
| `rsh --sessions` | list the shells alive on the laptop |
| `rsh --kill-session work` | stop one of them |
| `rsh --jobs` | list background commands on the laptop |
| `rsh --job j3` | show a job's output (waits if it is still running) and use its exit code |
| `rsh --kill-job j3` | stop a background job |
| `rsh --login [token]` | store / change the security token |
| `rsh --logout` | delete the stored token |
| `rsh -u wss://other.host` | use a different bridge |
| `rsh --no-reconnect` | exit instead of re-attaching when the link drops |
| `rsh --scrollback 500` | how many lines to keep for scrolling (default 2000) |
| `rsh --version` | client version and endpoint |

### The shell is persistent

Your shell lives on the laptop, not on the phone:

* variables, functions, `cd`, `$env:` changes, history and running commands
  survive between commands in the same session;
* lock the phone, lose signal, close Termux or press `Ctrl+]` and the shell
  **keeps running** — the next `rsh` re-attaches to it, scrollback and all;
* a build or dev server started before you left is still going when you come
  back;
* sessions are named (`main` by default, `-S <name>` for others). Open a second
  `rsh` while one is attached and it gets its own `main-2` instead of stealing
  yours; `rsh --sessions` shows what is running and who is attached;
* a shell nobody has touched for 15 minutes is closed on the laptop — but a
  shell that is still printing (a build, a dev server) is **never** closed by
  that timer;
* `exit` closes the shell for good.

### When the connection breaks

Nothing on the laptop stops because the phone lost the network:

* **interactive shell** — `rsh` notices the drop (`[rsh] … reconnecting…`),
  retries with a short backoff and re-attaches to the same shell by itself.
  It keeps trying for as long as it takes (400 ms → 5 s between attempts, up
  to 90 tries), so a tunnel that is down for a minute or a phone that is out
  of coverage for a while is not the end; every fifth attempt it prints
  `still trying to reach the laptop`. Output produced while you were away is
  replayed, so the build that was running is on screen when the link is back.
  Nothing to re-type. If the laptop still holds the dead socket from the old
  link, the shell is taken over (the old socket is probed and dropped), so you
  get *your* shell back, not a fresh one. `--no-reconnect` turns this off.
* **one-shot command** — `rsh npm run build` is a background job on the laptop
  (id `j3`, say). If the link dies, the client tells you
  `job j3 keeps running on the laptop` and exits; the process carries on and
  its output is kept. Pick it up later:

  ```console
  ~ $ rsh --jobs
  JOB    STATE    EXIT  AGE     CMD
  j3     running  -     12s     npm run build
  ~ $ rsh --job j3
  ...the output so far, then live output until it ends (exit code is the job's)
  ```

* finished jobs stay inspectable for 15 minutes (output + exit code), then they
  are forgotten; `rsh --kill-job j3` stops a running one.

### Scrolling

Just swipe — like in any other terminal. `rsh` paints the session **inline on
the normal screen** (it keeps a local copy of the console and repaints the
visible rows, while every line that scrolls off the top is pushed into Termux's
own scrollback). So the whole session transcript is there to swipe through, the
cursor still lands where it should, and new output keeps arriving on the laptop
while you read back.

`rsh` also has a built-in viewer for the same buffer (handy with
`--alt-screen`, or on a terminal with no scrollback of its own):

| Key | Effect |
|---|---|
| `Ctrl+Up` / `Ctrl+Down` | scroll one line (`Ctrl+Up` opens the viewer) |
| `Ctrl+PgUp` / `Ctrl+PgDn` | scroll a page |
| in the viewer: `k` `j` or arrows | line up / down |
| in the viewer: `b` / space | page up / down |
| in the viewer: `g` / `G` (or Home / End) | top / bottom |
| in the viewer: `q`, `Esc`, `Ctrl+C` | back to the live screen |
| anything else typed | returns to live and goes to PowerShell |

While the viewer is open the bottom row shows where you are
(`rsh scroll  12 lines up  (38-60 of 97)`), the live screen is frozen and new
output is flagged `[new output below]`; leaving repaints the live screen
exactly as the laptop has it.

Termux sends `Ctrl+Up`/`Ctrl+Down` as `ESC[1;5A` / `ESC[1;5B` — hold `CTRL` on
the extra-keys row and tap ↑/↓.

### Soft keyboard

Opening the keyboard only changes how much of the console **fits** on the
screen. The console itself keeps its size on the laptop, and the phone shows
the rows that end at the cursor line — so the prompt stays right above the
keyboard, whether it is at the bottom of the console or (on a fresh shell)
right below the banner at the top. Rows that no longer fit stay in Termux's
scrollback, so swiping up still has them, and closing the keyboard shows them
again. Nothing is re-sent, nothing is lost, and a sliding keyboard (many quick
resizes) is handled the same way.

### Zooming and rotation

Pinching to zoom changes the number of columns (rotating the phone does too).
`rsh` re-wraps its copy of the console the same way the laptop console does —
rows that were soft-wrapped are joined and split at the new width, hard line
breaks stay — and rebuilds the terminal's scrollback from that, so long lines
are **re-wrapped, not cut off**, the prompt stays where it was, and the output
you had before is still there to swipe through after the zoom. Works with the
soft keyboard open as well.

`--alt-screen` draws on the alternate screen instead (no native scrollback,
only the viewer scrolls; there the console does follow the terminal size).
`--scrollback <n>` sets how many lines the viewer keeps (default 2000);
`--no-scroll` turns the history and the keys off.

### Keys in the interactive session

| Key | Effect |
|---|---|
| `Ctrl+C` | interrupts what is running on the laptop (prompt comes back) |
| `Ctrl+]` | detach — leave the shell running, back to Termux |
| `exit` | end the shell on the laptop |
| arrows, Tab, F7, PgUp/PgDn | normal PowerShell / PSReadLine behaviour |

### Piping and scripts

One-shot output is a plain pipe, so you can compose it locally:

```bash
rsh type notes.txt | grep -i todo
rsh git -C D:\repo status --short > local.txt
```

Exit codes come back, so `rsh npm test && echo ok` works in Termux.

## Troubleshooting

| Message | Meaning | Fix |
|---|---|---|
| `invalid security token` | the stored token is not the laptop's | `rsh --login` with the token from `config\security_token.txt` |
| `cannot reach wss://rsh.proksycloud.stream` | no connection to Cloudflare, or the laptop's bridge is down | the interactive shell retries by itself; if it stays offline, check the laptop with `scripts\start-bridge.ps1` |
| `the laptop did not answer in time` | tunnel up, bridge not listening | same as above; laptop log: `logs\bridge.log` |
| `too many wrong tokens` | 5 failed attempts from this address | wait 10 minutes |
| `the laptop is busy` | 8 sessions open | `rsh --sessions`, then `rsh --kill-session <name>` |
| `the laptop bridge is older (protocol N)` | bridge not restarted after an update | restart it on the laptop |
| `the console host could not start (…)` | the bridge could not launch its Python / pywinpty on the laptop | run `npm run doctor` there (or set `RSH_PYTHON`); the reason is in the message and in `logs\bridge.log` |
| `the laptop did not open a shell …` | the bridge accepted the request but no console ever started | check `logs\bridge.log` on the laptop right after the `shell …: starting` line |
| `giving up after N tries` | the link stayed down for ~10 minutes of retrying | start `rsh` again when you are back online |
| `this Node has no WebSocket` | Node older than 22 | `pkg install nodejs-lts` |
| `rsh: command not found` | not installed | `bash ~/rsh/install.sh` |

## Security

* The endpoint is public; **every** request must present the security token
  before the laptop answers anything (constant-time compare; wrong tokens get
  `4403`, commands before auth get `4401`).
* The token lives only on the laptop (`config\security_token.txt`) and on your
  phone (`~/.config/rsh/config.json`, mode 600). It is never committed here.
* Rotate it on the laptop with `npm run token` (then restart the bridge) and run
  `rsh --login` again on the phone.
* Traffic is TLS end-to-end to Cloudflare and TLS from the laptop's
  `cloudflared` to Cloudflare; the bridge only listens on `127.0.0.1`.
* Lose the phone → rotate the token; the old one stops working immediately.
