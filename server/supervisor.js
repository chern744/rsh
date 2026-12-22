#!/usr/bin/env node
/**
 * Keeps the rsh bridge (server.js) alive: restarts it if it exits, backing off
 * from 1s up to 10s. Started detached by scripts/start-bridge.ps1 and
 * registered for logon by scripts/install-autostart.ps1.
 */
'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const RUN_DIR = path.join(ROOT, 'run');
const LOG_FILE = path.join(ROOT, 'logs', 'bridge.log');
const PID_FILE = path.join(RUN_DIR, 'supervisor.pid');
const SERVER = path.join(__dirname, 'server.js');

fs.mkdirSync(RUN_DIR, { recursive: true });
fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
fs.writeFileSync(PID_FILE, String(process.pid));

function stamp() {
  return new Date().toISOString();
}

function log(line) {
  try { fs.appendFileSync(LOG_FILE, `${stamp()} [supervisor] ${line}\n`); } catch { /* ignore */ }
}

let child = null;
let stopping = false;
let delay = 1000;

function start() {
  child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // the bridge logs to logs/bridge.log by itself; keep raw stdio separate so
  // lines are not written twice
  const rawLog = path.join(path.dirname(LOG_FILE), 'bridge.raw.log');
  const note = (d) => { try { fs.appendFileSync(rawLog, d.toString()); } catch { /* ignore */ } };
  child.stdout.on('data', note);
  child.stderr.on('data', note);
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) process.exit(0);
    log(`bridge exited (code=${code} signal=${signal}); restarting in ${delay} ms`);
    setTimeout(() => {
      delay = Math.min(delay * 2, 10000);
      start();
    }, delay);
  });
  log(`bridge started (pid ${child.pid})`);
  // reset backoff after a healthy run
  setTimeout(() => { delay = 1000; }, 30_000).unref();
}

function stop(signal) {
  stopping = true;
  log(`stopping (${signal})`);
  if (child) {
    try { child.kill(); } catch { /* ignore */ }
  }
  try { fs.unlinkSync(PID_FILE); } catch { /* ignore */ }
  setTimeout(() => process.exit(0), 500).unref();
}

process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
process.on('SIGHUP', () => stop('SIGHUP'));

log(`supervisor up (pid ${process.pid})`);
start();
