#!/usr/bin/env node
/**
 * rsh doctor - checks the laptop side and prints exactly what to fix.
 *
 *   npm run doctor
 *
 * Checks: Node 22+, the `ws` package, Python + pywinpty, cloudflared, the
 * security token, the tunnel token, and whether the bridge is listening on
 * 127.0.0.1:8690. Nothing is modified; exit code 1 means something required
 * is missing.
 */
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PORT = Number(process.env.RSH_PORT || 8690);
const TOKEN_FILE = process.env.RSH_TOKEN_FILE || path.join(ROOT, 'config', 'security_token.txt');
const TUNNEL_TOKEN_FILE = process.env.RSH_TUNNEL_TOKEN_FILE || path.join(ROOT, 'config', 'tunnel-token.txt');
const PYTHON = process.env.RSH_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

let failed = 0;
let warned = 0;

const ok = (name, detail = '') => console.log(`  ok    ${name}${detail ? '  - ' + detail : ''}`);
const warn = (name, fix) => { warned += 1; console.log(`  warn  ${name}\n        fix: ${fix}`); };
const bad = (name, fix) => { failed += 1; console.log(`  FAIL  ${name}\n        fix: ${fix}`); };

function nonEmpty(file) {
  try { return fs.readFileSync(file, 'utf8').trim().length > 0; } catch { return false; }
}

console.log('rsh doctor - laptop side\n');

// --- Node ------------------------------------------------------------------
const major = Number(process.versions.node.split('.')[0]);
if (major >= 22) ok(`Node ${process.versions.node}`);
else bad(`Node ${process.versions.node} is too old (the client uses the built-in WebSocket)`, 'install Node.js 22 or newer from https://nodejs.org');

// --- ws --------------------------------------------------------------------
try {
  require.resolve('ws', { paths: [ROOT] });
  ok('node package "ws"');
} catch {
  bad('node package "ws" is not installed', 'cd into the repo and run:  npm install');
}

// --- Python + pywinpty -----------------------------------------------------
// The bridge looks for a working interpreter itself (RSH_PYTHON, python, py,
// then the usual install folders), so check the same candidates here.
function tryPython(exe, args = []) {
  const res = spawnSync(exe, [...args, '-c', 'import winpty, sys; print(sys.version.split()[0])'], { encoding: 'utf8' });
  return res.status === 0 ? (res.stdout || '').trim() : null;
}
function pythonCandidates() {
  const list = [];
  if (process.env.RSH_PYTHON) list.push({ exe: process.env.RSH_PYTHON, args: [] });
  if (process.platform === 'win32') {
    list.push({ exe: 'python', args: [] }, { exe: 'py', args: ['-3'] });
    const roots = ['C:\\'];
    if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python'));
    if (process.env.ProgramFiles) roots.push(process.env.ProgramFiles);
    if (process.env['ProgramFiles(x86)']) roots.push(process.env['ProgramFiles(x86)']);
    for (const root of roots) {
      let names = [];
      try { names = fs.readdirSync(root); } catch { continue; }
      for (const name of names.filter((n) => /^python3/i.test(n)).sort().reverse()) {
        const exe = /\.exe$/i.test(name) ? path.join(root, name) : path.join(root, name, 'python.exe');
        if (fs.existsSync(exe)) list.push({ exe, args: [] });
      }
    }
  } else {
    list.push({ exe: 'python3', args: [] }, { exe: 'python', args: [] });
  }
  return list;
}
{
  let found = null;
  const tried = [];
  for (const c of pythonCandidates()) {
    const label = [c.exe, ...c.args].join(' ');
    const ver = tryPython(c.exe, c.args);
    if (ver !== null) { found = { ...c, ver, label }; break; }
    tried.push(label);
  }
  if (!found) {
    bad(`Python + pywinpty (tried: ${tried.join(', ')})`,
      'install Python 3 from python.org and run:  py -m pip install pywinpty   (or set RSH_PYTHON to a Python that has it)');
  } else if (found.label !== PYTHON) {
    warn(`Python ${found.ver} with pywinpty found at "${found.label}", not "${PYTHON}" (the bridge finds it on its own)`,
      'optional: add it to PATH, or set RSH_PYTHON so every script uses the same one');
  } else ok(`Python ${found.ver} with pywinpty (${found.label})`);
}

// --- cloudflared -----------------------------------------------------------
// Same candidates the supervisor uses: RSH_CLOUDFLARED, PATH, the usual spots.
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
const cloudflaredExe = findCloudflared();
if (cloudflaredExe) ok(`cloudflared (${cloudflaredExe})`);
else warn('cloudflared not found (only needed to reach the bridge from outside your network)',
  'install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ - or use -NoTunnel / RSH_HOST=0.0.0.0 on your LAN');

// --- tunnel connector ------------------------------------------------------
// The supervisor starts and restarts cloudflared itself; check it is running
// when a tunnel token is present (it retries on its own if the network was not
// ready yet, so a missing process right after logon is not a failure).
const TUNNEL_PID_FILE = path.join(ROOT, 'run', 'cloudflared.pid');
function tunnelConnectorPid() {
  try {
    const pid = Number(fs.readFileSync(TUNNEL_PID_FILE, 'utf8').trim());
    if (!Number.isFinite(pid) || pid <= 0) return 0;
    process.kill(pid, 0);                       // throws if it is not there
    return pid;
  } catch { return 0; }
}
const tunnelPid = tunnelConnectorPid();
if (tunnelPid) ok(`tunnel connector running (cloudflared pid ${tunnelPid})`);
else if (nonEmpty(TUNNEL_TOKEN_FILE)) {
  warn('tunnel connector (cloudflared) is not running',
    'the supervisor starts it and retries while the network is not ready; if it stays down: powershell -ExecutionPolicy Bypass -File scripts\\start-bridge.ps1 -NoTunnel  (LAN only) - logs\\bridge.log says why');
}

// --- tokens ----------------------------------------------------------------
if (nonEmpty(TOKEN_FILE)) ok(`security token  ${path.relative(ROOT, TOKEN_FILE)}`);
else warn(`no security token at ${path.relative(ROOT, TOKEN_FILE)}`,
  'run:  npm run token   (then use that token with  rsh --login  on the phone)');

if (nonEmpty(TUNNEL_TOKEN_FILE)) ok(`tunnel token    ${path.relative(ROOT, TUNNEL_TOKEN_FILE)}`);
else warn('no tunnel token (not needed for LAN-only use)',
  'set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID and run scripts\\start-bridge.ps1, or paste the tunnel token into ' + path.relative(ROOT, TUNNEL_TOKEN_FILE));

// --- bridge listening ------------------------------------------------------
let listening = false;

function checkListening() {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port: PORT });
    const done = (up) => {
      socket.destroy();
      listening = up;
      if (up) ok(`bridge listening on ws://127.0.0.1:${PORT}`);
      else warn(`bridge is not listening on 127.0.0.1:${PORT}`, 'start it:  powershell -ExecutionPolicy Bypass -File scripts\\start-bridge.ps1');
      resolve();
    };
    socket.setTimeout(1000);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

checkListening().then(() => {
  console.log('');
  if (failed > 0) {
    console.log(`${failed} required item(s) missing - fix the FAIL lines above and run "npm run doctor" again.`);
    process.exit(1);
  }
  console.log(warned > 0 ? 'Required items are in place. Fix the warnings above if they apply to you.' : 'Everything is in place.');
  if (!listening) console.log('Next:  powershell -ExecutionPolicy Bypass -File scripts\\start-bridge.ps1');
  console.log('Phone: rsh --login  (token from config\\security_token.txt), then  rsh');
});
