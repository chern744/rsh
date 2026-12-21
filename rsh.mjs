#!/usr/bin/env node
/**
 * rsh - remote shell client for Termux.
 *
 *   rsh                    interactive PowerShell on your laptop (session "main")
 *   rsh <command...>       run one command on the laptop and print its output
 *   rsh --login            store the security token (prompts, hidden input)
 *   rsh --sessions         list shells running on the laptop
 *
 * Talks to wss://rsh.proksycloud.stream (override with --url or RSH_URL).
 * Needs Node 22+ (global WebSocket). Install: bash install.sh
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

const VERSION = '1.1.0';
const PROTOCOL = 2;
const DEFAULT_URL = process.env.RSH_URL || 'wss://rsh.proksycloud.stream';
const DEFAULT_SESSION = 'main';

const CONFIG_DIR = process.env.RSH_CONFIG_DIR || path.join(os.homedir(), '.config', 'rsh');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

const HELP = `rsh ${VERSION} - remote shell for your laptop (via ${DEFAULT_URL})

Usage:
  rsh                          interactive PowerShell on the laptop
  rsh <command...>             run one command on the laptop
  rsh -C <dir> <command...>    run the command in <dir>

Options:
  -C, --cwd <dir>        working directory for a one-shot command
  -s, --shell <exe>      shell for the interactive session (default powershell.exe)
  -S, --session <name>   named shell to open or re-attach to (default "${DEFAULT_SESSION}")
      --sessions         list the shells alive on the laptop
      --kill-session <name>  stop a shell on the laptop
  -u, --url <url>        bridge endpoint (default ${DEFAULT_URL})
      --login [token]    prompt for the security token and store it (validated)
      --logout           delete the stored security token
      --no-alt-screen    draw in the normal screen instead of the alternate screen
  -V, --version          client and server version
  -h, --help             this text

Interactive keys:
  Ctrl+C   interrupts the command running on the laptop
  Ctrl+]   detach - the shell keeps running on the laptop; 'rsh' re-attaches
  exit     ends the shell on the laptop

The security token is asked for at start. Press Enter to reuse the stored one.
`;

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

function loadConfig() {
  const cfg = { url: DEFAULT_URL, token: '' };
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (typeof parsed.url === 'string' && parsed.url) cfg.url = parsed.url;
    if (typeof parsed.token === 'string') cfg.token = parsed.token;
  } catch { /* first run */ }
  if (process.env.RSH_URL) cfg.url = process.env.RSH_URL;
  if (process.env.RSH_TOKEN) cfg.token = process.env.RSH_TOKEN;
  return cfg;
}

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ url: cfg.url, token: cfg.token }, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG_FILE, 0o600); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// terminal input
// ---------------------------------------------------------------------------

function promptHidden(question) {
  return new Promise((resolve) => {
    process.stderr.write(question);
    const stdin = process.stdin;
    if (!stdin.isTTY) {
      let buf = '';
      stdin.setEncoding('utf8');
      stdin.resume();
      const onData = (chunk) => {
        buf += chunk;
        const nl = buf.indexOf('\n');
        if (nl >= 0) {
          stdin.removeListener('data', onData);
          resolve(buf.slice(0, nl).trim());
        }
      };
      const onEnd = () => {
        stdin.removeListener('data', onData);
        resolve(buf.trim());
      };
      stdin.on('data', onData);
      stdin.once('end', onEnd);
      return;
    }
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const finish = (result) => {
      stdin.removeListener('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write('\n');
      resolve(result);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish(value);
        if (ch === '\x03') { stdin.setRawMode(false); process.stderr.write('\n'); process.exit(130); }
        if (ch === '\x7f' || ch === '\b') { value = value.slice(0, -1); continue; }
        if (ch === '\x15') { value = ''; continue; }       // Ctrl+U
        if (ch < ' ') continue;
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * Keystrokes -> laptop console, with one twist: ConPTY asks the local
 * terminal questions (device attributes, cursor position, colours, ...) and
 * the terminal answers on stdin. Those answers must NOT be typed into the
 * remote shell, so they are recognised and dropped here. Real key sequences
 * (arrows, Tab, PgUp, F-keys) pass through.
 */
class TerminalInputFilter {
  constructor(onData, onDetach) {
    this.onData = onData;
    this.onDetach = onDetach;
    this.buf = Buffer.alloc(0);
    this.timer = null;
  }

  push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    this.drain(false);
    if (this.buf.length && !this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.drain(true);
      }, 80);
    }
  }

  drain(flushing) {
    const out = [];
    let detached = false;
    while (this.buf.length) {
      if (this.buf[0] !== 0x1b) {
        let end = this.buf.indexOf(0x1b);
        if (end === -1) end = this.buf.length;
        const plain = this.buf.subarray(0, end);
        this.buf = this.buf.subarray(end);
        if (plain.includes(0x1d)) { detached = true; break; }   // Ctrl+]
        out.push(plain);
        continue;
      }

      if (this.buf.length < 2) {
        if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
        break;
      }

      const kind = this.buf[1];
      let seq = null;
      let drop = false;

      if (kind === 0x5b) {                                    // ESC [ ... CSI
        let i = 2;
        while (i < this.buf.length && this.buf[i] >= 0x20 && this.buf[i] <= 0x3f) i += 1;
        if (i >= this.buf.length || this.buf[i] < 0x40 || this.buf[i] > 0x7e) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, i + 1);
        drop = isCsiAnswer(seq.toString('latin1'));
      } else if (kind === 0x5d) {                             // ESC ] ... OSC
        const bel = this.buf.indexOf(0x07, 2);
        const st = this.buf.indexOf(Buffer.from([0x1b, 0x5c]), 2);
        let end = -1;
        let total = 0;
        if (bel !== -1 && (st === -1 || bel < st)) { end = bel; total = bel + 1; }
        else if (st !== -1) { end = st; total = st + 2; }
        if (end === -1) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, total);
        drop = /^\x1b\](4|10|11|12|104);/.test(seq.toString('latin1'));
      } else if (kind === 0x50 || kind === 0x5f || kind === 0x5e || kind === 0x58) {
        // DCS / APC / PM / SOS: terminated by ST, always a terminal answer here
        const st = this.buf.indexOf(Buffer.from([0x1b, 0x5c]), 2);
        if (st === -1) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, st + 2);
        drop = true;
      } else if (kind === 0x4f) {                             // ESC O x (SS3)
        if (this.buf.length < 3) {
          if (flushing) { out.push(this.buf); this.buf = Buffer.alloc(0); }
          break;
        }
        seq = this.buf.subarray(0, 3);
        drop = false;
      } else {
        seq = this.buf.subarray(0, 2);                        // Alt+key / bare ESC
        drop = false;
      }

      this.buf = this.buf.subarray(seq.length);
      if (!drop) out.push(seq);
    }

    for (const part of out) if (part.length) this.onData(part);
    if (detached) this.onDetach();
  }
}

function isCsiAnswer(seq) {
  if (/^\x1b\[[?>]?[0-9;:]*c$/.test(seq)) return true;        // DA1 / DA2 answer
  if (/^\x1b\[[0-9]+;[0-9]+R$/.test(seq)) return true;        // cursor position report
  if (/^\x1b\[8;[0-9]+;[0-9]+t$/.test(seq)) return true;      // window size report
  if (/^\x1b\[\?[0-9;]*\$y$/.test(seq)) return true;          // DECRPM
  if (/^\x1b\[[0-9;]*\$[a-zA-Z]$/.test(seq)) return true;     // mode/report answers
  if (/^\x1b\[[IO]$/.test(seq)) return true;                  // focus in / out
  return false;
}

/**
 * The Windows console host paints with absolute cursor positions (ESC[<row>;<col>H)
 * counted from row 1 of its own screen. If the session is drawn into the middle
 * of the Termux scrollback, every repaint lands on the wrong cells and the
 * cursor jumps around. Running the session on the terminal's alternate screen
 * (like vim or tmux) puts row 1 where the console expects it, and leaving it on
 * exit restores the Termux prompt exactly as it was.
 */
const ENTER_SCREEN = '\x1b[?1049h\x1b[H\x1b[2J';
const LEAVE_SCREEN = '\x1b[?1049l\x1b[0m\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[?1l';

function writeOut(text) {
  try { process.stdout.write(text); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// bridge connection
// ---------------------------------------------------------------------------

class Bridge {
  constructor(url, token) {
    this.url = url;
    this.token = token;
    this.ws = null;
    this.handlers = new Map();
    this.keepalive = null;
  }

  on(type, fn) {
    this.handlers.set(type, fn);
    return this;
  }

  emit(type, payload) {
    const fn = this.handlers.get(type);
    if (fn) fn(payload);
  }

  connect() {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new Error('this Node has no WebSocket (need Node 22+). Try: pkg install nodejs-lts'));
        return;
      }
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(this.url);
      } catch (err) {
        reject(new Error(`bad endpoint ${this.url}: ${err.message}`));
        return;
      }
      this.ws = ws;
      ws.binaryType = 'arraybuffer';

      const timer = setTimeout(() => {
        if (!settled) { settled = true; reject(new Error('the laptop did not answer in time')); try { ws.close(); } catch { /* ignore */ } }
      }, 20_000);

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.sendJson({ type: 'auth', token: this.token, protocol: PROTOCOL });
        this.keepalive = setInterval(() => {
          if (ws.readyState === 1) this.sendJson({ type: 'ping' });
        }, 20_000);
      });

      ws.addEventListener('message', (event) => {
        if (typeof event.data === 'string') {
          let msg = null;
          try { msg = JSON.parse(event.data); } catch { return; }
          if (msg.type === 'ready') {
            if (!settled) { settled = true; resolve(msg); }
            this.emit('ready', msg);
            return;
          }
          this.emit(msg.type, msg);
          return;
        }
        this.emit('data', Buffer.from(event.data));
      });

      ws.addEventListener('close', (event) => {
        clearTimeout(timer);
        this.stopKeepalive();
        const reason = event.reason || '';
        if (!settled) {
          settled = true;
          reject(this.describeClose(event.code, reason));
          return;
        }
        this.emit('close', { code: event.code, reason });
      });
    });
  }

  describeClose(code, reason) {
    if (code === 4403) return new Error('invalid security token - compare with config/security_token.txt on the laptop');
    if (code === 4401) return new Error('the bridge wanted the security token first');
    if (code === 429) return new Error('too many wrong tokens - this device is locked out for 10 minutes');
    if (code === 503) return new Error('the laptop is busy (too many sessions)');
    if (code === 1006) return new Error(`cannot reach ${this.url} - is the tunnel up and is this phone online?`);
    return new Error(`connection closed (${code}${reason ? ' ' + reason : ''})`);
  }

  stopKeepalive() {
    if (this.keepalive) clearInterval(this.keepalive);
    this.keepalive = null;
  }

  sendJson(obj) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj));
  }

  sendBinary(buf) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(buf);
  }

  close() {
    this.stopKeepalive();
    try { if (this.ws) this.ws.close(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// modes
// ---------------------------------------------------------------------------

function fatal(message) {
  process.stderr.write(`rsh: ${message}\n`);
  process.exit(1);
}

async function getToken(cfg) {
  if (cfg.token) return cfg.token;
  const typed = await promptHidden('Security token: ');
  if (!typed) fatal('a security token is required');
  return typed;
}

async function runInteractive(cfg, opts) {
  const token = await getToken(cfg);
  const bridge = new Bridge(opts.url, token);
  let finished = false;
  let rawEnabled = false;
  let screenActive = false;
  const useAltScreen = opts.altScreen && process.stdout.isTTY;

  const restore = () => {
    if (rawEnabled) {
      try { process.stdin.setRawMode(false); } catch { /* ignore */ }
      rawEnabled = false;
    }
    if (screenActive) {
      writeOut(LEAVE_SCREEN);
      screenActive = false;
    }
  };

  const quit = (code) => {
    if (finished) return;
    finished = true;
    bridge.close();
    restore();
    process.exit(code);
  };

  const onSignal = () => quit(0);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);

  let ready;
  try {
    ready = await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }

  if (ready.protocol && ready.protocol < PROTOCOL) {
    process.stderr.write(`rsh: the laptop bridge is older (protocol ${ready.protocol}, client ${PROTOCOL}) - restart it on the laptop\n`);
  }

  let started = false;

  const input = new TerminalInputFilter(
    (buf) => bridge.sendBinary(new Uint8Array(buf)),
    () => quit(0)
  );

  const sendResize = () => {
    bridge.sendJson({
      type: 'resize',
      cols: process.stdout.columns || 80,
      rows: process.stdout.rows || 24,
    });
  };

  const begin = (msg) => {
    if (started) return;
    started = true;
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
      rawEnabled = true;
    }
    process.stdin.resume();
    process.stdin.on('data', (chunk) => input.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    if (process.stdout.isTTY) process.stdout.on('resize', sendResize);
    if (useAltScreen) {
      // already switched before the first byte arrived; make sure and home
      writeOut('\x1b[H\x1b[2J');
      screenActive = true;
    }
    if (msg && msg.reattached) {
      process.stderr.write(`\r\n\x1b[2m[rsh] re-attached to shell "${msg.session}"\x1b[0m\r\n`);
    }
    sendResize();
  };

  bridge.on('started', begin);
  bridge.on('notice', (msg) => process.stderr.write(`\r\nrsh: ${msg.message}\r\n`));
  bridge.on('data', (buf) => process.stdout.write(buf));
  bridge.on('error', (msg) => {
    if (msg.message === 'session busy') return;
    process.stderr.write(`\r\nrsh: ${msg.message}\r\n`);
  });
  bridge.on('exit', (msg) => {
    const code = typeof msg.code === 'number' ? msg.code : 0;
    restore();
    writeOut(`\r\n\x1b[2m[rsh] shell closed (${code})\x1b[0m\r\n`);
    quit(code);
  });
  bridge.on('close', (info) => {
    if (finished) return;
    restore();
    if (!started) {
      process.stderr.write(`rsh: ${bridge.describeClose(info.code, info.reason).message}\n`);
      process.exit(1);
    }
    process.stderr.write(`rsh: ${bridge.describeClose(info.code, info.reason).message}\n`);
    process.exit(info.code === 1000 ? 0 : 1);
  });

  // Switch to the alternate screen before the first console byte can arrive,
  // so the console's row 1 is the terminal's row 1.
  if (useAltScreen) {
    writeOut(ENTER_SCREEN);
    screenActive = true;
  }

  bridge.sendJson({
    type: 'shell',
    session: opts.session,
    cols: process.stdout.columns || 80,
    rows: process.stdout.rows || 24,
    shell: opts.shell,
  });

  setTimeout(() => {
    if (!started && !finished) {
      process.stderr.write('rsh: the laptop did not open a shell (bridge version mismatch?)\n');
      quit(1);
    }
  }, 30_000).unref();
}

async function runExec(cfg, opts, argv) {
  const token = await getToken(cfg);
  const cmd = argv.length === 1 ? argv[0] : argv.map(quoteArg).join(' ');
  const bridge = new Bridge(opts.url, token);

  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }

  let code = 0;
  await new Promise((resolve) => {
    let done = false;
    const finish = (c) => {
      if (done) return;
      done = true;
      code = typeof c === 'number' ? c : 1;
      bridge.close();
      resolve();
    };
    bridge.on('data', (buf) => process.stdout.write(buf));
    bridge.on('error', (msg) => { process.stderr.write(`rsh: ${msg.message}\n`); finish(1); });
    bridge.on('exit', (msg) => finish(typeof msg.code === 'number' ? msg.code : 0));
    bridge.on('close', (info) => {
      if (!done) {
        process.stderr.write(`rsh: ${bridge.describeClose(info.code, info.reason).message}\n`);
        finish(1);
      }
    });
    bridge.sendJson({ type: 'exec', cmd, cwd: opts.cwd || '' });
    setTimeout(() => { if (!done) { process.stderr.write('rsh: timed out waiting for the laptop\n'); finish(124); } }, 12 * 3600_000).unref();
  });

  process.exit(code);
}

async function runSessions(cfg, opts, killName) {
  const token = await getToken(cfg);
  const bridge = new Bridge(opts.url, token);
  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }
  await new Promise((resolve) => {
    const finish = () => { bridge.close(); resolve(); };
    bridge.on('sessions', (msg) => {
      const list = msg.sessions || [];
      if (!list.length) {
        process.stdout.write('no shells running on the laptop\n');
      } else {
        process.stdout.write('NAME            STATE      IDLE    AGE      SHELL\n');
        for (const s of list) {
          process.stdout.write(
            `${String(s.name).padEnd(15)} ${String(s.attached ? 'attached' : 'detached').padEnd(10)} ` +
            `${String(s.idleSec + 's').padEnd(7)} ${String((s.ageSec || 0) + 's').padEnd(8)} ${s.shell || ''}\n`
          );
        }
      }
      finish();
    });
    bridge.on('error', (msg) => { process.stderr.write(`rsh: ${msg.message}\n`); finish(); });
    bridge.on('close', () => { finish(); });
    bridge.sendJson(killName ? { type: 'kill-session', session: killName } : { type: 'list' });
  });
  process.exit(0);
}

function quoteArg(arg) {
  if (/^[A-Za-z0-9_\-.:/\\=@+,]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["`])/g, '`$1').replace(/\r?\n/g, ' ')}"`;
}

async function runLogin(cfg, opts, prefill) {
  const token = prefill || await promptHidden('Security token: ');
  if (!token) fatal('no token entered');
  const bridge = new Bridge(opts.url, token);
  try {
    await bridge.connect();
  } catch (err) {
    fatal(err.message);
    return;
  }
  cfg.token = token;
  cfg.url = opts.url;
  saveConfig(cfg);
  bridge.close();
  process.stderr.write(`Saved to ${CONFIG_FILE} (mode 600)\n`);
}

function parseArgs(argv) {
  const opts = {
    url: DEFAULT_URL, cwd: '', shell: 'powershell.exe', session: DEFAULT_SESSION,
    altScreen: true, mode: 'auto', prefill: '', rest: [],
  };
  const args = [...argv];
  while (args.length) {
    const arg = args.shift();
    if (arg === '--') { opts.rest.push(...args); break; }
    if (arg === '-h' || arg === '--help') { opts.mode = 'help'; continue; }
    if (arg === '-V' || arg === '--version') { opts.mode = 'version'; continue; }
    if (arg === '--login') { opts.mode = 'login'; continue; }
    if (arg === '--logout') { opts.mode = 'logout'; continue; }
    if (arg === '--sessions') { opts.mode = 'sessions'; continue; }
    if (arg === '--kill-session') { opts.mode = 'kill-session'; opts.prefill = args.shift() || ''; continue; }
    if (arg === '--no-alt-screen') { opts.altScreen = false; continue; }
    if (arg === '-u' || arg === '--url') { opts.url = args.shift() || opts.url; continue; }
    if (arg === '-C' || arg === '--cwd') { opts.cwd = args.shift() || ''; continue; }
    if (arg === '-s' || arg === '--shell') { opts.shell = args.shift() || opts.shell; continue; }
    if (arg === '-S' || arg === '--session') { opts.session = args.shift() || opts.session; continue; }
    if (arg.startsWith('--url=')) { opts.url = arg.slice(6); continue; }
    if (arg.startsWith('--cwd=')) { opts.cwd = arg.slice(6); continue; }
    if (arg.startsWith('--shell=')) { opts.shell = arg.slice(8); continue; }
    if (arg.startsWith('--session=')) { opts.session = arg.slice(10); continue; }
    if (arg.startsWith('-') && arg.length > 1 && opts.rest.length === 0 && opts.mode === 'auto') {
      fatal(`unknown option ${arg} (try rsh --help)`);
    }
    opts.rest.push(arg);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();
  opts.url = opts.url || cfg.url;
  cfg.url = opts.url;

  if (opts.mode === 'help') { process.stdout.write(HELP); return; }
  if (opts.mode === 'version') {
    process.stdout.write(`rsh ${VERSION} (protocol ${PROTOCOL}) -> ${opts.url}\n`);
    return;
  }
  if (opts.mode === 'logout') {
    cfg.token = '';
    saveConfig(cfg);
    process.stdout.write(`Cleared the stored token (${CONFIG_FILE})\n`);
    return;
  }
  if (opts.mode === 'login') {
    await runLogin(cfg, opts, opts.rest[0] || process.env.RSH_TOKEN || '');
    return;
  }
  if (opts.mode === 'sessions') { await runSessions(cfg, opts, ''); return; }
  if (opts.mode === 'kill-session') {
    if (!opts.prefill) fatal('--kill-session needs a session name (see rsh --sessions)');
    await runSessions(cfg, opts, opts.prefill);
    return;
  }
  if (opts.rest.length === 0) {
    await runInteractive(cfg, opts);
    return;
  }
  await runExec(cfg, opts, opts.rest);
}

main().catch((err) => {
  fatal(err && err.message ? err.message : String(err));
});
