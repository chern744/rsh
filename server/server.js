#!/usr/bin/env node
/**
 * rsh bridge - runs on this laptop, behind the Cloudflare tunnel
 * wss://rsh.proksycloud.stream  ->  http://127.0.0.1:8690
 *
 * One WebSocket connection = one authenticated remote control channel.
 * Nothing (not even a command) is accepted before the security token has been
 * presented and verified.
 *
 * NOTHING DIES WITH THE CONNECTION:
 *   - named shells are persistent: an interactive PowerShell keeps running when
 *     the phone drops, and the next `rsh` re-attaches to it (RSH_IDLE_MS of
 *     complete silence reaps it; a shell that is still printing is never
 *     reaped);
 *   - one-shot commands are background jobs with an id: a dropped link only
 *     drops the *watch*, the process keeps running and its output is kept for
 *     RSH_RESULT_TTL_MS so `rsh --job <id>` can pick it up again.
 *
 * Protocol (text frames are JSON, binary frames are console bytes):
 *
 *   client -> server   {"type":"auth","token":"<security token>","protocol":3}
 *                      {"type":"shell","session":"main","cols":120,"rows":30}
 *                      {"type":"exec","cmd":"ls","cwd":"C:\\Users\\me"}
 *                      {"type":"watch","job":"j3"}          re-attach to a job
 *                      {"type":"jobs"}                      list jobs
 *                      {"type":"kill-job","job":"j3"}
 *                      {"type":"resize","cols":120,"rows":30}
 *                      {"type":"input","data":"dir\r"}
 *                      {"type":"signal","name":"intr"}      Ctrl+C
 *                      {"type":"kill"}                      stop the attached shell
 *                      {"type":"list"}                      list shells
 *                      {"type":"kill-session","session":"main"}
 *                      {"type":"ping"}
 *                      <binary>                             keystrokes
 *   server -> client   {"type":"ready","host":…,"user":…,"protocol":3,"server":"1.2.0"}
 *                      {"type":"started","session":"main","shell":"powershell.exe","reattached":false}
 *                      {"type":"started","session":"exec","job":"j3","cmd":"…"}
 *                      <binary>                             console / command output
 *                      {"type":"exit","code":0,"job":"j3"}
 *                      {"type":"detached","job":"j3","state":"running"}
 *                      {"type":"sessions","sessions":[{name,attached,idleSec,ageSec,pid,shell}]}
 *                      {"type":"jobs","jobs":[{id,cmd,state,code,ageSec,bytes}]}
 *                      {"type":"notice","message":"…"}  {"type":"pong"}  {"type":"error","message":"…"}
 */

'use strict';

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { WebSocketServer } = require('ws');

const VERSION = '1.2.0';
const PROTOCOL = 3;

const HOST = process.env.RSH_HOST || '127.0.0.1';
const PORT = Number(process.env.RSH_PORT || 8690);
const ROOT = path.resolve(__dirname, '..');
const TOKEN_FILE = process.env.RSH_TOKEN_FILE || path.join(ROOT, 'config', 'security_token.txt');
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'bridge.log');

const MAX_SESSIONS = Number(process.env.RSH_MAX_SESSIONS || 8);
const IDLE_MS = Number(process.env.RSH_IDLE_MS || 15 * 60_000);
const AUTH_TIMEOUT_MS = 10_000;
const MAX_AUTH_FAILURES = 5;
const AUTH_FAIL_WINDOW_MS = 10 * 60_000;
const AUTH_LOCKOUT_MS = 10 * 60_000;
const MAX_EXEC_OUTPUT = 16 * 1024 * 1024;
const HISTORY_MAX = Number(process.env.RSH_HISTORY_BYTES || 512 * 1024);
const RESULT_TTL_MS = Number(process.env.RSH_RESULT_TTL_MS || 15 * 60_000);
const HEARTBEAT_MS = 25_000;
// How long a connection that already holds a shell gets to prove it is still
// there when another connection asks for the same name. A live phone answers
// a websocket ping in a round trip; a socket left behind by a dead link does
// not answer at all, so the shell goes back to whoever came back for it.
const TAKEOVER_PROBE_MS = Number(process.env.RSH_TAKEOVER_PROBE_MS || 2000);
// Console output flow control: when the phone's socket backs up past this many
// queued bytes, stop reading the console until it has drained below the
// resume mark (nothing is lost - ConPTY simply blocks the shell meanwhile).
const FLOW_PAUSE_BYTES = Number(process.env.RSH_FLOW_PAUSE_BYTES || 2 * 1024 * 1024);
const FLOW_RESUME_BYTES = Number(process.env.RSH_FLOW_RESUME_BYTES || 512 * 1024);
const DEFAULT_SHELL = process.env.RSH_SHELL || 'powershell.exe';
// The console host (pty_host.py) needs a Python with pywinpty. The service's
// own environment may not have a usable `python` on PATH (a machine where the
// only entry is the Microsoft Store alias, or a Python installed without PATH
// changes) - so resolve it once: RSH_PYTHON if set, then the usual names, then
// the usual install directories.
let pythonSpec;
function resolvePython() {
  if (pythonSpec !== undefined) return pythonSpec;
  pythonSpec = null;
  if (process.env.RSH_PYTHON) {
    pythonSpec = { cmd: process.env.RSH_PYTHON, args: [], name: process.env.RSH_PYTHON };
    return pythonSpec;
  }
  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push({ cmd: 'python', args: [] }, { cmd: 'python3', args: [] }, { cmd: 'py', args: ['-3'] });
    const roots = ['C:\\'];
    if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'));
    if (process.env.ProgramFiles) roots.push(process.env.ProgramFiles);
    if (process.env['ProgramFiles(x86)']) roots.push(process.env['ProgramFiles(x86)']);
    for (const root of roots) {
      let names = [];
      try { names = fs.readdirSync(root); } catch { continue; }
      for (const name of names.filter((n) => /^python3/i.test(n)).sort().reverse()) {
        if (/\.exe$/i.test(name)) {
          const exe = path.join(root, name);
          if (fs.existsSync(exe)) candidates.push({ cmd: exe, args: [] });
        } else {
          const exe = path.join(root, name, 'python.exe');
          if (fs.existsSync(exe)) candidates.push({ cmd: exe, args: [] });
        }
      }
    }
  } else {
    candidates.push({ cmd: 'python3', args: [] }, { cmd: 'python', args: [] });
  }
  for (const c of candidates) {
    try {
      const res = spawnSync(c.cmd, [...c.args, '-c', 'import winpty'], { stdio: 'ignore', timeout: 8000, windowsHide: true });
      if (res.status === 0) {
        pythonSpec = { cmd: c.cmd, args: c.args, name: [c.cmd, ...c.args].join(' ') };
        return pythonSpec;
      }
    } catch { /* try the next one */ }
  }
  return null;
}

// --------------------------------------------------------------------------
// logging (never log secrets)
// --------------------------------------------------------------------------

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
  } catch { /* logging must never take the bridge down */ }
  process.stdout.write(line + '\n');
}

// --------------------------------------------------------------------------
// security token
// --------------------------------------------------------------------------

function loadToken() {
  let token = (process.env.RSH_TOKEN || '').trim();
  if (!token) {
    try {
      token = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    } catch { /* handled below */ }
  }
  if (!token || token.length < 16) {
    console.error(
      'rsh: no security token.\n' +
      `  create one with:  npm run token\n  (writes ${TOKEN_FILE}, mode 600)\n` +
      '  or set RSH_TOKEN in the environment.'
    );
    process.exit(1);
  }
  return token;
}

const TOKEN = loadToken();
const TOKEN_DIGEST = crypto.createHash('sha256').update(TOKEN, 'utf8').digest();

function tokenMatches(candidate) {
  if (typeof candidate !== 'string' || !candidate) return false;
  const digest = crypto.createHash('sha256').update(candidate, 'utf8').digest();
  return crypto.timingSafeEqual(digest, TOKEN_DIGEST);
}

// --------------------------------------------------------------------------
// failed-auth bookkeeping (per source address)
// --------------------------------------------------------------------------

const authFailures = new Map(); // ip -> { count, first, blockedUntil }

function clientIp(req) {
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf) return cf.trim();
  return (req.socket.remoteAddress || '').replace(/^::ffff:/, '') || 'unknown';
}

function isLockedOut(ip) {
  const rec = authFailures.get(ip);
  if (!rec || !rec.blockedUntil) return false;
  if (rec.blockedUntil > Date.now()) return true;
  authFailures.delete(ip);
  return false;
}

function noteAuthFailure(ip) {
  const now = Date.now();
  let rec = authFailures.get(ip);
  if (!rec || now - rec.first > AUTH_FAIL_WINDOW_MS) rec = { count: 0, first: now, blockedUntil: 0 };
  rec.count += 1;
  if (rec.count >= MAX_AUTH_FAILURES) rec.blockedUntil = now + AUTH_LOCKOUT_MS;
  authFailures.set(ip, rec);
  return rec;
}

function clearAuthFailures(ip) {
  authFailures.delete(ip);
}

// --------------------------------------------------------------------------
// helpers
// --------------------------------------------------------------------------

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function safeUser() {
  try { return os.userInfo().username; } catch { return 'user'; }
}

function resolveCwd(candidate) {
  const home = os.homedir();
  if (typeof candidate !== 'string' || !candidate.trim()) return home;
  const resolved = path.resolve(home, candidate.replace(/^~(?=$|[\\/])/, home));
  try {
    if (fs.statSync(resolved).isDirectory()) return resolved;
  } catch { /* fall through */ }
  return home;
}

function cleanSessionName(name) {
  const raw = typeof name === 'string' ? name.trim() : '';
  if (!raw) return 'main';
  const cleaned = raw.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 24);
  return cleaned || 'main';
}

function killTree(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    const tk = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    tk.on('error', () => { try { child.kill(); } catch { /* ignore */ } });
  } else {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

class SocketSink {
  constructor(ws) {
    this.ws = ws;
    this.conn = null;         // the connection record this sink belongs to
  }

  json(obj) {
    if (this.ws.readyState !== this.ws.OPEN) return;
    try { this.ws.send(JSON.stringify(obj)); } catch (err) { log('send failed:', err.message); }
  }

  /** `onDrain` (optional) is called once the bytes have left for the phone. */
  binary(buf, onDrain) {
    if (this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(buf, { binary: true }, () => { if (onDrain) onDrain(); });
  }
}

// --------------------------------------------------------------------------
// persistent shells (ConPTY)
// --------------------------------------------------------------------------

const shells = new Map();       // name -> Shell
const execs = new Set();        // one-shot commands in flight

class Shell {
  constructor(name, shellExe) {
    this.name = name;
    this.shellExe = shellExe;
    this.sink = null;           // SocketSink of the attached client (or null)
    this.child = null;          // pty_host.py
    this.sock = null;           // loopback socket to pty_host.py
    this.server = null;
    this.cols = 120;
    this.rows = 30;
    this.cwd = os.homedir();
    this.pending = null;        // sink of the client that asked for this shell (before 'started')
    this.started = false;       // the console host has connected
    this.hostError = '';        // last stderr line of pty_host.py, for start failures
    this.createdAt = Date.now();
    this.lastAttachedAt = Date.now();
    this.lastDetachedAt = 0;
    this.idleTimer = null;
    this.torn = false;
    this.announcedExit = false;
    this.lastActivity = Date.now();   // console output or keystrokes
    this.consolePaused = false;       // loopback socket paused while the phone lags behind
    // console output so far, so a re-attaching phone gets its screen back
    this.history = [];
    this.historyBytes = 0;
    this.historyTrimmed = false;
  }

  remember(chunk) {
    this.lastActivity = Date.now();
    this.history.push(chunk);
    this.historyBytes += chunk.length;
    while (this.historyBytes > HISTORY_MAX && this.history.length > 1) {
      const dropped = this.history.shift();
      this.historyBytes -= dropped.length;
      this.historyTrimmed = true;
    }
  }

  get attached() {
    return Boolean(this.sink && this.sink.ws.readyState === this.sink.ws.OPEN);
  }

  idleSeconds() {
    const since = this.attached ? this.lastAttachedAt : (this.lastDetachedAt || this.createdAt);
    return Math.max(0, Math.round((Date.now() - since) / 1000));
  }

  info() {
    return {
      name: this.name,
      attached: this.attached,
      idleSec: this.idleSeconds(),
      ageSec: Math.round((Date.now() - this.createdAt) / 1000),
      pid: this.child ? this.child.pid : 0,
      shell: this.shellExe,
    };
  }

  async start(cols, rows, cwdCandidate) {
    this.cols = clampInt(cols, 20, 500, 120);
    this.rows = clampInt(rows, 5, 200, 30);
    this.cwd = resolveCwd(cwdCandidate);

    this.server = net.createServer();
    this.server.on('error', (err) => {
      log(`shell ${this.name}: listener error ${err.message}`);
      this.fail('console host failed to start');
    });
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const port = this.server.address().port;

    const py = resolvePython();
    if (!py) {
      this.fail('no Python with pywinpty found for the console host - run "npm run doctor" on the laptop, or set RSH_PYTHON');
      return false;
    }
    this.child = spawn(
      py.cmd,
      [
        ...py.args,
        path.join(__dirname, 'pty_host.py'),
        '--port', String(port),
        '--shell', this.shellExe,
        '--cwd', this.cwd,
        '--cols', String(this.cols),
        '--rows', String(this.rows),
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );

    this.child.stdout.on('data', (d) => log(`pty_host[${this.name}] stdout:`, d.toString().trim()));
    this.child.stderr.on('data', (d) => {
      const text = d.toString().trim();
      this.hostError = text || this.hostError;
      log(`pty_host[${this.name}] stderr:`, text);
    });
    this.child.on('error', (err) => {
      this.hostError = err.message;
      log(`shell ${this.name}: pty_host spawn failed: ${err.message}`);
    });
    this.child.on('exit', (code) => {
      log(`shell ${this.name}: pty_host exited (${code})`);
      if (this.pending && !this.started) {
        // never got going: tell the client that asked for it why
        const why = this.hostError ? this.hostError.replace(/\s+/g, ' ') : `exit code ${code}`;
        this.fail(`the console host could not start (${why})`);
        return;
      }
      this.announceExit(code);
      this.teardown();
    });

    const connected = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 15_000);
      this.server.once('connection', (sock) => {
        clearTimeout(timer);
        this.bind(sock);
        resolve(true);
      });
      this.child.once('exit', () => { clearTimeout(timer); resolve(false); });
      this.child.once('error', () => { clearTimeout(timer); resolve(false); });
    });

    if (!connected) {
      const why = this.hostError ? this.hostError.replace(/\s+/g, ' ') : 'it did not connect';
      if (!this.torn) this.fail(`the console host could not start (${why})`);
      return false;
    }
    this.started = true;
    return true;
  }

  bind(sock) {
    this.sock = sock;
    sock.setNoDelay(true);
    const bufRef = { buf: Buffer.alloc(0) };
    sock.on('data', (chunk) => {
      bufRef.buf = Buffer.concat([bufRef.buf, chunk]);
      while (bufRef.buf.length >= 5) {
        const kind = bufRef.buf.readUInt8(0);
        const len = bufRef.buf.readUInt32BE(1);
        if (bufRef.buf.length < 5 + len) break;
        const payload = bufRef.buf.subarray(5, 5 + len);
        bufRef.buf = bufRef.buf.subarray(5 + len);
        if (kind === 0) {
          // console output: recorded for re-attach, and sent to the attached phone
          this.remember(payload);
          if (this.attached) {
            // flow control: if the phone's socket backs up, stop reading the
            // console (ConPTY blocks the shell, nothing is lost) and start
            // again once the socket has drained - see resumeConsole()
            const sink = this.sink;
            sink.binary(payload, () => {
              if (this.sink === sink && this.consolePaused && sink.ws.bufferedAmount < FLOW_RESUME_BYTES) this.resumeConsole();
            });
            if (sink.ws.bufferedAmount > FLOW_PAUSE_BYTES) this.pauseConsole();
          }
        } else if (kind === 1) {
          let msg = null;
          try { msg = JSON.parse(payload.toString('utf8')); } catch { /* ignore */ }
          if (!msg) continue;
          if (msg.t === 'exit') {
            this.announceExit(msg.code);
            this.teardown();
          } else if (msg.t === 'error') {
            log(`shell ${this.name}: host error ${msg.message}`);
            if (this.attached) this.sink.json({ type: 'error', message: msg.message || 'console error' });
          }
        }
      }
    });
    sock.on('close', () => {
      this.announceExit(0);
      this.teardown();
    });
    sock.on('error', (err) => log(`shell ${this.name}: console socket error ${err.message}`));
  }

  /** Stop reading the console while the phone cannot keep up. */
  pauseConsole() {
    if (this.consolePaused || !this.sock || this.sock.destroyed) return;
    this.consolePaused = true;
    this.sock.pause();
    log(`shell ${this.name}: phone is behind, holding the console back until it catches up`);
  }

  /** Start reading the console again. Safe to call at any time. */
  resumeConsole() {
    if (!this.consolePaused) return;
    this.consolePaused = false;
    if (this.sock && !this.sock.destroyed) this.sock.resume();
    log(`shell ${this.name}: console flowing again`);
  }

  attach(sink, cols, rows, reattach) {
    // the claim moves with the newest connection: whoever was attached before
    // (a socket left behind by a dead link, or the same phone re-attaching)
    // loses its hold on this shell, so its close handler cannot detach us
    if (this.sink && this.sink !== sink && this.sink.conn && this.sink.conn.myShell === this) {
      this.sink.conn.myShell = null;
    }
    this.detach(true);
    this.sink = sink;
    if (sink.conn) sink.conn.myShell = this;
    this.lastAttachedAt = Date.now();
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    this.cols = clampInt(cols, 20, 500, this.cols);
    this.rows = clampInt(rows, 5, 200, this.rows);
    sink.json({ type: 'started', session: this.name, shell: this.shellExe, reattached: Boolean(reattach) });
    if (reattach && this.historyTrimmed) {
      sink.json({ type: 'notice', message: 'some earlier output is no longer in the scrollback' });
    }
    // Give the phone the console back: replay everything the console printed
    // (ConPTY only sends diffs, so it would not do this on its own), then nudge
    // it with a resize so it repaints what changed while we were away.
    for (const chunk of this.history) sink.binary(chunk, null);
    this.sendControl({ t: 'resize', cols: this.cols, rows: Math.max(5, this.rows - 1) });
    setTimeout(() => {
      if (!this.torn) this.sendControl({ t: 'resize', cols: this.cols, rows: this.rows });
    }, 80);
  }

  detach(silent) {
    if (this.sink) {
      this.sink = null;
      this.lastDetachedAt = Date.now();
      if (!silent) this.armIdle();
    } else if (!silent) {
      this.armIdle();
    }
    // nobody is waiting for the bytes any more: never leave the console
    // socket paused while detached, or the shell would look dead when the
    // phone comes back (and its output would not even be recorded)
    this.resumeConsole();
  }

  armIdle(delay) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const wait = delay === undefined ? IDLE_MS : delay;
    this.idleTimer = setTimeout(() => {
      if (this.attached) return;                       // someone is watching it
      const quiet = Date.now() - this.lastActivity;
      if (quiet < IDLE_MS) {
        // something is still running in there (a build, a dev server, ...):
        // never reap a shell that is doing work, only a silent one. Check
        // again exactly when the idle window would be full.
        this.armIdle(IDLE_MS - quiet);
        return;
      }
      log(`shell ${this.name}: quiet for ${Math.round(quiet / 1000)}s, closing`);
      this.kill();
    }, Math.max(50, wait));
    if (this.idleTimer.unref) this.idleTimer.unref();
  }

  sendHost(kind, payload) {
    if (!this.sock || this.sock.destroyed) return;
    const head = Buffer.alloc(5);
    head.writeUInt8(kind, 0);
    head.writeUInt32BE(payload.length, 1);
    try {
      this.sock.write(Buffer.concat([head, payload]));
    } catch (err) {
      log(`shell ${this.name}: console write failed ${err.message}`);
    }
  }

  writeInput(data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    if (buf.length) {
      this.lastActivity = Date.now();
      this.sendHost(0, buf);
    }
  }

  sendControl(obj) {
    this.sendHost(1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  resize(cols, rows) {
    this.cols = clampInt(cols, 20, 500, this.cols);
    this.rows = clampInt(rows, 5, 200, this.rows);
    this.sendControl({ t: 'resize', cols: this.cols, rows: this.rows });
  }

  fail(message) {
    log(`shell ${this.name}: failed: ${message}`);
    // the client that asked for this shell may not be "attached" yet (that only
    // happens after 'started'), but it still needs to hear why it failed
    const sink = this.attached ? this.sink : this.pending;
    this.pending = null;
    if (sink) {
      sink.json({ type: 'error', message });
      sink.json({ type: 'exit', code: 1 });
    }
    this.announcedExit = true;
    shells.delete(this.name);
    this.teardown();
  }

  announceExit(code) {
    if (this.announcedExit) return;
    this.announcedExit = true;
    shells.delete(this.name);
    if (this.attached) this.sink.json({ type: 'exit', code: typeof code === 'number' ? code : 0 });
  }

  kill() {
    // drop out of the session list at once, then let the console host wind down
    this.announceExit(0);
    this.sendControl({ t: 'kill' });
    setTimeout(() => this.teardown(), 1200).unref();
  }

  teardown() {
    if (this.torn) return;
    this.torn = true;
    shells.delete(this.name);
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.sock && !this.sock.destroyed) this.sock.destroy();
    if (this.server) { try { this.server.close(); } catch { /* ignore */ } }
    if (this.child && this.child.exitCode === null) {
      try { this.child.kill(); } catch { /* ignore */ }
    }
    this.sink = null;
  }
}

/** Pick a shell name: the requested one if free, otherwise its -2, -3, … sibling. */
function pickShellName(requested) {
  const base = cleanSessionName(requested);
  if (!shells.has(base)) return base;
  for (let i = 2; i <= 9; i += 1) {
    const candidate = `${base}-${i}`;
    if (!shells.has(candidate)) return candidate;
  }
  return null;
}

// --------------------------------------------------------------------------
// one-shot commands: background jobs that outlive the connection
// --------------------------------------------------------------------------

const jobs = new Map();       // id -> Job
let jobSeq = 0;

class Job {
  constructor(cmd, cwd) {
    jobSeq += 1;
    this.id = `j${jobSeq}`;
    this.cmd = cmd;
    this.cwd = cwd;
    this.child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', cmd], {
      cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.sink = null;         // client watching the output right now (or null)
    this.chunks = [];         // everything printed so far
    this.bytes = 0;
    this.truncated = false;
    this.startedAt = Date.now();
    this.endedAt = 0;
    this.code = null;
    this.done = false;
    this.dropTimer = null;
    jobs.set(this.id, this);

    const pump = (stream) => {
      stream.on('data', (chunk) => {
        if (this.bytes + chunk.length > MAX_EXEC_OUTPUT) {
          this.truncated = true;
          if (this.sink) this.sink.json({ type: 'error', message: `job ${this.id}: output limit reached, stopping` });
          killTree(this.child);
          return;
        }
        this.chunks.push(chunk);
        this.bytes += chunk.length;
        if (this.sink) this.sink.binary(chunk, null);
      });
    };
    pump(this.child.stdout);
    pump(this.child.stderr);
    this.child.on('error', (err) => {
      const msg = Buffer.from(`rsh: ${err.message}\n`, 'utf8');
      this.chunks.push(msg);
      this.bytes += msg.length;
      this.finish(1);
    });
    this.child.on('close', (code) => this.finish(code));
  }

  info() {
    return {
      id: this.id,
      cmd: this.cmd,
      cwd: this.cwd,
      state: this.done ? 'done' : 'running',
      code: this.code,
      startedAt: this.startedAt,
      ageSec: Math.round(((this.endedAt || Date.now()) - this.startedAt) / 1000),
      bytes: this.bytes,
      truncated: this.truncated,
    };
  }

  /** A client starts watching: gets everything printed so far, then live output. */
  watch(sink, reattach) {
    this.unwatch();
    this.sink = sink;
    if (sink.conn) sink.conn.myJob = this;
    sink.json({ type: 'started', session: 'exec', job: this.id, cwd: this.cwd, reattached: Boolean(reattach), cmd: this.cmd });
    for (const chunk of this.chunks) sink.binary(chunk, null);
    if (this.truncated) sink.json({ type: 'error', message: `job ${this.id}: output was truncated` });
    if (this.done) {
      // already finished: hand over the result straight away
      const sink2 = this.sink;
      this.sink = null;
      if (sink2.conn && sink2.conn.myJob === this) sink2.conn.myJob = null;
      sink2.json({ type: 'exit', code: typeof this.code === 'number' ? this.code : 0, job: this.id });
    }
  }

  /** The watching client went away — the job itself keeps running. */
  unwatch() {
    if (!this.sink) return;
    const previous = this.sink;
    this.sink = null;
    if (previous.conn && previous.conn.myJob === this) previous.conn.myJob = null;
    previous.json({ type: 'detached', job: this.id, state: this.done ? 'done' : 'running' });
  }

  finish(code) {
    if (this.done) return;
    this.done = true;
    this.code = typeof code === 'number' ? code : 0;
    this.endedAt = Date.now();
    execs.delete(this);
    if (this.sink) {
      const sink = this.sink;
      this.sink = null;
      if (sink.conn && sink.conn.myJob === this) sink.conn.myJob = null;
      sink.json({ type: 'exit', code: this.code, job: this.id });
    } else {
      log(`job ${this.id}: finished (code ${this.code}) while nobody was watching: ${this.cmd.slice(0, 80)}`);
    }
    // keep the output around for a while so the phone can pick it up later
    this.dropTimer = setTimeout(() => {
      if (!this.sink) jobs.delete(this.id);
    }, RESULT_TTL_MS);
    if (this.dropTimer.unref) this.dropTimer.unref();
  }

  kill() {
    if (this.done) return;
    killTree(this.child);
  }
}

function startExec(sink, opts, ip) {
  const cmd = typeof opts.cmd === 'string' ? opts.cmd : '';
  if (!cmd.trim()) {
    sink.json({ type: 'error', message: 'empty command' });
    sink.json({ type: 'exit', code: 2 });
    return null;
  }
  const cwd = resolveCwd(opts.cwd);
  const job = new Job(cmd, cwd);
  execs.add(job);
  log(`job ${job.id}: started (pid ${job.child.pid}) from ${ip}: ${cmd.slice(0, 80)}`);
  job.watch(sink, false);
  return job;
}

// --------------------------------------------------------------------------
// HTTP + WebSocket entry point
// --------------------------------------------------------------------------

const httpServer = require('http').createServer((req, res) => {
  res.writeHead(426, { 'Content-Type': 'application/json', 'X-Robots-Tag': 'noindex' });
  res.end(JSON.stringify({ ok: false, error: 'websocket upgrade required' }));
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 1024 * 1024,
  perMessageDeflate: false,
  clientTracking: true,
});

httpServer.on('upgrade', (req, socket, head) => {
  const ip = clientIp(req);
  if (req.headers.origin) {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    socket.destroy();
    log(`reject (browser origin) from ${ip}`);
    return;
  }
  if (isLockedOut(ip)) {
    socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
    socket.destroy();
    log(`reject (locked out) from ${ip}`);
    return;
  }
  if (shells.size + execs.size >= MAX_SESSIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    log(`reject (busy) from ${ip}`);
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

/**
 * Ask a connection whether it is still there: send a websocket ping and wait
 * for the pong (or any message) for a moment. A phone that is online answers
 * in one round trip; a socket left behind by a dead mobile link answers nothing.
 */
function probeAlive(conn, timeoutMs = TAKEOVER_PROBE_MS) {
  return new Promise((resolve) => {
    if (conn.ws.readyState !== conn.ws.OPEN) { resolve(false); return; }
    let done = false;
    const finish = (alive) => {
      if (done) return;
      done = true;
      if (conn.probe === entry) conn.probe = null;
      clearTimeout(timer);
      resolve(alive);
    };
    const entry = { touch: () => finish(true) };
    conn.probe = entry;
    const timer = setTimeout(() => finish(false), timeoutMs);
    try { conn.ws.ping(); } catch { finish(false); }
  });
}

wss.on('connection', (ws, req) => {
  const ip = clientIp(req);
  const sink = new SocketSink(ws);
  // What this connection holds right now. It lives on the connection record
  // (not in a local of this handler) because a shell can change hands: when
  // the phone reconnects, the shell's claim moves to the new connection and
  // this record is cleared - so the old socket's close handler can no longer
  // detach the shell from the phone that is actually using it.
  const conn = { ws, ip, sink, myShell: null, myJob: null, probe: null };
  sink.conn = conn;
  let authed = false;

  // any traffic (protocol pong or a normal message) counts as "still here"
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
    if (conn.probe) conn.probe.touch();
  });

  const authTimer = setTimeout(() => {
    if (!authed) {
      log(`auth timeout from ${ip}`);
      try { ws.close(4401, 'auth timeout'); } catch { /* ignore */ }
    }
  }, AUTH_TIMEOUT_MS);

  const close = (code, reason) => {
    try { ws.close(code, reason); } catch { /* ignore */ }
  };

  // messages are handled one at a time, in order (the 'shell' case may wait a
  // moment for another connection to answer a liveness probe)
  let queue = Promise.resolve();

  ws.on('message', (data, isBinary) => {
    ws.isAlive = true;
    if (conn.probe) conn.probe.touch();
    if (!authed) {
      if (isBinary) return close(4401, 'auth required');
      let msg = null;
      try { msg = JSON.parse(data.toString('utf8')); } catch { /* ignore */ }
      if (!msg || msg.type !== 'auth') return close(4401, 'auth required');
      if (!tokenMatches(msg.token)) {
        const rec = noteAuthFailure(ip);
        log(`auth failed from ${ip} (${rec.count}/${MAX_AUTH_FAILURES})`);
        return close(4403, 'invalid security token');
      }
      authed = true;
      clearTimeout(authTimer);
      clearAuthFailures(ip);
      log(`auth ok from ${ip} (protocol ${msg.protocol || 1})`);
      sink.json({
        type: 'ready',
        protocol: PROTOCOL,
        server: VERSION,
        host: os.hostname(),
        user: safeUser(),
        cwd: os.homedir(),
        platform: process.platform,
        shells: [...shells.values()].map((s) => s.name),
      });
      return;
    }
    if (isBinary) {
      queue = queue.then(() => { if (conn.myShell) conn.myShell.writeInput(data); });
      return;
    }
    queue = queue.then(() => handleMessage(data)).catch((err) => {
      log(`message from ${ip} failed:`, err && err.stack ? err.stack : String(err));
    });
  });

  async function handleMessage(data) {
    let msg = null;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }

    switch (msg.type) {
      case 'ping':
        sink.json({ type: 'pong' });
        break;
      case 'shell': {
        if (conn.myShell) { conn.myShell.detach(); conn.myShell = null; }
        if (conn.myJob) { conn.myJob.unwatch(); conn.myJob = null; }
        const requested = cleanSessionName(msg.session);
        let shell = shells.get(requested);
        if (shell && shell.attached) {
          // The name is held by another connection. If that one still answers
          // (a second phone / Termux really is using it), leave it alone and
          // spill into a sibling. If it is a leftover from a link that died
          // without closing the socket ("phone offline"), take it over: the
          // phone that just came back gets *its* shell, state and all.
          const holder = shell.sink && shell.sink.conn ? shell.sink.conn : null;
          const alive = holder && holder !== conn ? await probeAlive(holder) : false;
          if (alive) {
            shell = null;                                // busy: fall through to a sibling
          } else {
            log(`shell ${shell.name}: taking over from an unresponsive connection from ${holder ? holder.ip : 'unknown'}`);
            if (holder) {
              holder.myShell = null;
              try { holder.ws.terminate(); } catch { /* ignore */ }
            }
          }
        }
        if (shell) {
          conn.myShell = shell;
          shell.attach(sink, msg.cols, msg.rows, true);
          log(`shell ${shell.name}: re-attached from ${ip}`);
          break;
        }
        const name = pickShellName(requested);
        if (!name) {
          sink.json({ type: 'error', message: 'session busy' });
          sink.json({ type: 'exit', code: 1 });
          break;
        }
        const fresh = new Shell(name, typeof msg.shell === 'string' && msg.shell.trim() ? msg.shell.trim() : DEFAULT_SHELL);
        shells.set(name, fresh);
        fresh.pending = sink;
        conn.myShell = fresh;
        log(`shell ${name}: starting (${fresh.shellExe}) from ${ip}`);
        fresh.start(msg.cols, msg.rows, msg.cwd)
          .then((ok) => {
            if (!ok) { if (conn.myShell === fresh) conn.myShell = null; return; }   // fail() already told the client why
            log(`shell ${name}: started (pid ${fresh.child.pid})`);
            if (conn.myShell === fresh && !fresh.torn) {
              // attach() repaints the console, which also delivers the banner
              fresh.attach(sink, msg.cols, msg.rows, false);
            }
          })
          .catch((err) => {
            log(`shell ${name}: start failed: ${err.message}`);
            fresh.fail(err.message);
          });
        break;
      }
      case 'exec': {
        if (conn.myJob) { conn.myJob.unwatch(); conn.myJob = null; }
        if (conn.myShell) { conn.myShell.detach(); conn.myShell = null; }
        conn.myJob = startExec(sink, msg, ip);
        break;
      }
      case 'watch': {
        // pick up a background job again: replay what it printed, then stream
        const job = jobs.get(String(msg.job || ''));
        if (!job) {
          sink.json({ type: 'error', message: `no such job: ${msg.job}` });
          sink.json({ type: 'exit', code: 2 });
          break;
        }
        if (conn.myJob && conn.myJob !== job) conn.myJob.unwatch();
        if (conn.myShell) { conn.myShell.detach(); conn.myShell = null; }
        conn.myJob = job;
        log(`job ${job.id}: watched again from ${ip}`);
        job.watch(sink, true);
        break;
      }
      case 'jobs':
        sink.json({ type: 'jobs', jobs: [...jobs.values()].map((j) => j.info()) });
        break;
      case 'kill-job': {
        const job = jobs.get(String(msg.job || ''));
        if (job) {
          log(`job ${job.id}: killed from ${ip}`);
          if (conn.myJob === job) conn.myJob = null;
          job.kill();
        }
        sink.json({ type: 'jobs', jobs: [...jobs.values()].map((j) => j.info()) });
        break;
      }
      case 'list':
        sink.json({ type: 'sessions', sessions: [...shells.values()].map((s) => s.info()) });
        break;
      case 'kill-session': {
        const name = cleanSessionName(msg.session);
        const target = shells.get(name);
        if (target) {
          log(`shell ${name}: killed from ${ip}`);
          const owner = target.sink && target.sink.conn ? target.sink.conn : null;
          if (owner && owner.myShell === target) owner.myShell = null;
          if (conn.myShell === target) conn.myShell = null;
          const wasAttached = target.attached ? target.sink : null;
          target.sink = null;
          target.kill();
          if (wasAttached) wasAttached.json({ type: 'exit', code: 0 });
        }
        sink.json({ type: 'sessions', sessions: [...shells.values()].map((s) => s.info()) });
        break;
      }
      case 'input':
        if (conn.myShell) conn.myShell.writeInput(msg.data || '');
        break;
      case 'resize':
        if (conn.myShell) conn.myShell.resize(msg.cols, msg.rows);
        break;
      case 'signal':
        if (conn.myShell) conn.myShell.sendControl({ t: 'signal', name: msg.name || 'intr' });
        break;
      case 'kill':
        if (conn.myShell) {
          const shell = conn.myShell;
          conn.myShell = null;
          log(`shell ${shell.name}: close requested from ${ip}`);
          shell.sink = null;
          shell.kill();
        }
        break;
      default:
        sink.json({ type: 'error', message: `unknown message type: ${msg.type}` });
    }
  }

  ws.on('close', () => {
    clearTimeout(authTimer);
    if (conn.myJob) {
      const job = conn.myJob;
      conn.myJob = null;
      // the job keeps running; only the watch is dropped
      log(`job ${job.id}: client ${ip} disconnected (job keeps running, ${job.done ? 'done' : 'still going'})`);
      if (job.sink === sink) job.sink = null;
    }
    if (conn.myShell) {
      const shell = conn.myShell;
      conn.myShell = null;
      // only the connection that still holds the shell may detach it: when the
      // phone re-attached elsewhere, the claim already moved on
      if (!shell.torn && shell.sink === sink) {
        // the console keeps running; a later `rsh` picks it up again
        log(`shell ${shell.name}: client ${ip} disconnected (shell stays alive)`);
        shell.detach();
      }
    }
  });
  ws.on('error', (err) => log(`socket error from ${ip}:`, err.message));
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, HEARTBEAT_MS);
heartbeat.unref();

httpServer.listen(PORT, HOST, () => {
  log(`rsh bridge ${VERSION} (protocol ${PROTOCOL}) listening on ws://${HOST}:${PORT} for ${safeUser()}@${os.hostname()} (idle reaping ${Math.round(IDLE_MS / 1000)}s)`);
  const py = resolvePython();
  log(py ? `console host python: ${py.name}` : 'console host python: NONE FOUND with pywinpty - run "npm run doctor" (or set RSH_PYTHON)');
});

function shutdown(signal) {
  log(`shutting down (${signal})`);
  for (const shell of [...shells.values()]) shell.teardown();
  for (const job of [...jobs.values()]) job.kill();
  try { wss.close(); } catch { /* ignore */ }
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => log('uncaught:', err && err.stack ? err.stack : String(err)));
process.on('unhandledRejection', (err) => log('unhandled rejection:', err && err.stack ? err.stack : String(err)));
