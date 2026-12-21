# rcmd — your laptop's PowerShell in Termux

A remote shell into one specific Windows laptop, tunnelled through Cloudflare:

```
Termux:  rcmd   ->  wss://rsh.proksycloud.stream  ->  PowerShell on the laptop
```

Nothing runs on the laptop until you type the **security token** — the endpoint
is public, the token is not, and it never appears in this repo.

## Install (Termux)

```bash
pkg update
pkg install nodejs-lts git
git clone https://github.com/chern744/rsh ~/rsh
bash ~/rsh/install.sh
```

`install.sh` puts a wrapper in `$PREFIX/bin/rcmd` that runs
`node ~/rsh/rcmd.mjs`, so `cd ~/rsh && git pull` updates the command.

## First run: the security token

Get the token from the laptop (`config\security_token.txt` in the bridge
folder) and store it once:

```bash
rcmd --login          # asks for the token, hidden, then checks it with the laptop
```

It is saved to `~/.config/rcmd/config.json` (mode 600). `rcmd --login` again to
change it, `rcmd --logout` to forget it. `RCMD_TOKEN=...` overrides it for one
command.

Every interactive session asks again — press Enter to reuse the stored token,
or type it out. A wrong token is refused by the laptop with
`invalid security token`, and 5 wrong tries lock that phone's address out for
10 minutes.

## Use

```console
~ $ rcmd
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
tools — all of it works, and the console is resized to your phone's window.

| Command | What it does |
|---|---|
| `rcmd` | interactive PowerShell on the laptop |
| `rcmd ls` | run one command, print output, exit with its exit code |
| `rcmd "dir /b \| findstr txt"` | one-shot with PowerShell syntax |
| `rcmd -C D:\projects\app npm run build` | one-shot in another directory |
| `rcmd -s cmd` | interactive session running `cmd.exe` instead of PowerShell |
| `rcmd --login [token]` | store / change the security token |
| `rcmd --logout` | delete the stored token |
| `rcmd -u wss://other.host` | use a different bridge |
| `rcmd --version` | client version and endpoint |

### Keys in the interactive session

| Key | Effect |
|---|---|
| `Ctrl+C` | interrupts what is running on the laptop (PowerShell prompt comes back) |
| `Ctrl+]` | detach — closes the session; the laptop closes that console |
| `exit` | same as `Ctrl+]` |
| arrows, Tab, F7, PgUp/PgDn | normal PowerShell / PSReadLine behaviour |

### Piping and scripts

One-shot output is a plain pipe, so you can compose it locally:

```bash
rcmd type notes.txt | grep -i todo
rcmd git -C D:\repo status --short > local.txt
```

Exit codes come back, so `rcmd npm test && echo ok` works in Termux.

## Troubleshooting

| Message | Meaning | Fix |
|---|---|---|
| `invalid security token` | the stored token is not the laptop's | `rcmd --login` with the token from `config\security_token.txt` |
| `cannot reach wss://rsh.proksycloud.stream` | no connection to Cloudflare, or the laptop's bridge is down | check the phone's internet; on the laptop run `scripts\start-bridge.ps1` |
| `the laptop did not answer in time` | tunnel up, bridge not listening | same as above; laptop log: `logs\bridge.log` |
| `too many wrong tokens` | 5 failed attempts from this address | wait 10 minutes |
| `the laptop is busy` | 8 sessions already open | close one |
| `this Node has no WebSocket` | Node older than 22 | `pkg install nodejs-lts` |
| `rcmd: command not found` | not installed | `bash ~/rsh/install.sh` |

## Security

* The endpoint is public; **every** request must present the security token
  before the laptop answers anything (constant-time compare; wrong tokens get
  `4403`, commands before auth get `4401`).
* The token lives only on the laptop (`config\security_token.txt`) and on your
  phone (`~/.config/rcmd/config.json`, mode 600). It is never committed here.
* Rotate it on the laptop with `npm run token` (then restart the bridge) and run
  `rcmd --login` again on the phone.
* Traffic is TLS end-to-end to Cloudflare and TLS from the laptop's
  `cloudflared` to Cloudflare; the bridge only listens on `127.0.0.1`.
* Lose the phone → rotate the token; the old one stops working immediately.
