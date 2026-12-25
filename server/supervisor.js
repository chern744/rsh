#!/usr/bin/env node
/**
 * Keeps the rsh bridge (server.js) - and, unless started with --no-tunnel, the
 * Cloudflare tunnel connector (cloudflared) - alive: restarts either one if it
 * exits, backing off from 1s up to 10s (tunnel: 2s up to 30s, because right
 * after logon the network/DNS is often not ready yet and cloudflared gives up
 * at once). Started detached by scripts/start-bridge.ps1 and registered for
 * logon by scripts/install-autostart.ps1.
 *
 *   node server/supervisor.js [--no-tunnel]
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RUN_DIR = path.join(ROOT, 'run');
const LOG_DIR = path.join(ROOT, 'logs');
const LOG_FILE = path.join(LOG_DIR, 'bridge.log');
const RAW_LOG = path.join(LOG_DIR, 'bridge.raw.log');
const TUNNEL_LOG = path.join(LOG_DIR, 'cloudflared.log');
const PID_FILE = path.join(RUN_DIR, 'supervisor.pid');
const TUNNEL_PID_FILE = path.join(RUN_DIR, 'cloudflared.pid');
const TUNNEL_TOKEN_FILE = process.env.RSH_TUNNEL_TOKEN_FILE || path.join(ROOT, 'config', 'tunnel-token.txt');
const SERVER = path.join(__dirname, 'server.js');
const NO_TUNNEL = process.argv.includes('--no-tunnel');

fs.mkdirSync(RUN_DIR, { recursive: true });
fs.mkdirSync(LOG_DIR, { recursive: true });
fs.writeFileSync(PID_FILE, String(process.pid));

function stamp() {
  return new Date().toISOString();
}

function log(line) {
  try { fs.appendFileSync(LOG_FILE, `${stamp()} [supervisor] ${line}\n`); } catch { /* ignore */ }
}

let stopping = false;
const children = new Set();
const timers = new Set();

/**
 * Keep one long-running process alive. `output` gets its raw stdout/stderr,
 * `pidFile` (optional) gets its pid so scripts can see/kill it.
 */
function supervise(spec) {
  let child = null;
  let delay = spec.minDelay;
  let healthy = null;

  const start = () => {
    if (stopping) return;
    const proc = spawn(spec.command, spec.args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child = proc;
    children.add(proc);
    // the bridge logs to logs/bridge.log by itself; raw stdio stays separate
    // so lines are not written twice
    const note = (d) => { try { fs.appendFileSync(spec.output, d.toString()); } catch { /* ignore */ } };
    proc.stdout.on('data', note);
    proc.stderr.on('data', note);
    proc.on('error', (err) => note(`[supervisor] ${spec.name}: ${err.message}\n`));
    proc.on('exit', (code, signal) => {
      children.delete(proc);
      if (child === proc) child = null;
      if (healthy) { clearTimeout(healthy); healthy = null; }
      if (spec.pidFile) { try { fs.unlinkSync(spec.pidFile); } catch { /* ignore */ } }
      if (stopping) return;
      log(`${spec.name} exited (code=${code} signal=${signal}); restarting in ${delay} ms`);
      const timer = setTimeout(() => {
        timers.delete(timer);
        delay = Math.min(delay * 2, spec.maxDelay);
        start();
      }, delay);
      timers.add(timer);
      if (timer.unref) timer.unref();
    });
    if (spec.pidFile) { try { fs.writeFileSync(spec.pidFile, String(proc.pid)); } catch { /* ignore */ } }
    log(`${spec.name} started (pid ${proc.pid})`);
    // a run that lasts counts as healthy: start the backoff from the bottom again
    healthy = setTimeout(() => {
      delay = spec.minDelay;
      timers.delete(healthy);
      healthy = null;
    }, spec.healthyAfter || 30_000);
    timers.add(healthy);
    if (healthy.unref) healthy.unref();
  };

  return { start };
}

/** Locate cloudflared: RSH_CLOUDFLARED, then PATH, then the usual install spots. */
function findCloudflared() {
  const candidates = [];
  if (process.env.RSH_CLOUDFLARED) candidates.push(process.env.RSH_CLOUDFLARED);
  const exts = process.platform === 'win32' ? ['.exe'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) candidates.push(path.join(dir.replace(/"/g, ''), `cloudflared${ext}`));
  }
  if (process.platform === 'win32') {
    candidates.push('C:\\Program Files (x86)\\cloudflared\\cloudflared.exe');
    candidates.push('C:\\Program Files\\cloudflared\\cloudflared.exe');
    if (process.env.LOCALAPPDATA) candidates.push(path.join(process.env.LOCALAPPDATA, 'cloudflared', 'cloudflared.exe'));
  }
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* next */ }
  }
  return null;
}

function stop(signal) {
  stopping = true;
  log(`stopping (${signal})`);
  for (const timer of timers) clearTimeout(timer);
  timers.clear();
  for (const c of [...children]) { try { c.kill(); } catch { /* ignore */ } }
  try { fs.unlinkSync(PID_FILE); } catch { /* ignore */ }
  try { fs.unlinkSync(TUNNEL_PID_FILE); } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGHUP', () => stop('SIGHUP'));

log(`supervisor up (pid ${process.pid})`);
supervise({
  name: 'bridge',
  command: process.execPath,
  args: [SERVER],
  output: RAW_LOG,
  minDelay: 1000,
  maxDelay: 10_000,
}).start();

// --- the tunnel connector ---------------------------------------------------
// It is supervised here (not by start-bridge.ps1) because cloudflared exits
// by itself when the network is not up yet - typical right after logon, when
// the scheduled task starts the bridge - and then the endpoint stays dead
// until somebody runs start-bridge.ps1 again. With the retry loop it comes
// up as soon as DNS works, and a network blip that kills it heals by itself.
let tunnelToken = '';
try { tunnelToken = fs.readFileSync(TUNNEL_TOKEN_FILE, 'utf8').trim(); } catch { /* handled below */ }
const cloudflared = findCloudflared();
if (NO_TUNNEL) {
  log('tunnel: not started (--no-tunnel)');
} else if (!tunnelToken) {
  log(`tunnel: not started (no tunnel token at ${path.relative(ROOT, TUNNEL_TOKEN_FILE)})`);
} else if (!cloudflared) {
  log('tunnel: not started (cloudflared not found - install it or set RSH_CLOUDFLARED)');
} else {
  supervise({
    name: 'tunnel',
    command: cloudflared,
    args: ['tunnel', '--no-autoupdate', 'run', '--token-file', TUNNEL_TOKEN_FILE],
    output: TUNNEL_LOG,
    pidFile: TUNNEL_PID_FILE,
    minDelay: 2000,
    maxDelay: 30_000,
    healthyAfter: 60_000,
  }).start();
}
