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
function tryPython(exe) {
  const res = spawnSync(exe, ['-c', 'import winpty, sys; print(sys.version.split()[0])'], { encoding: 'utf8' });
  return res.status === 0 ? (res.stdout || '').trim() : null;
}
{
  let exe = PYTHON;
  let ver = tryPython(exe);
  if (ver === null && process.platform === 'win32' && !process.env.RSH_PYTHON) {
    const alt = tryPython('py');
    if (alt !== null) {
      warn(`Python + pywinpty are only available as "py" (Python ${alt}), not "${PYTHON}"`,
        'set RSH_PYTHON=py before starting the bridge (or add python.exe to PATH)');
      exe = 'py'; ver = alt;
    }
  }
  if (ver === null) {
    bad(`Python + pywinpty (tried "${exe}")`,
      `${exe === 'py' ? 'py' : 'py'} -m pip install pywinpty   (or set RSH_PYTHON to a Python that has it)`);
  } else ok(`Python ${ver} with pywinpty (${exe})`);
}

// --- cloudflared -----------------------------------------------------------
const cf = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['cloudflared'], { encoding: 'utf8' });
if (cf.status === 0) ok('cloudflared on PATH');
else warn('cloudflared not found (only needed to reach the bridge from outside your network)',
  'install it from https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/ - or use -NoTunnel / RSH_HOST=0.0.0.0 on your LAN');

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
