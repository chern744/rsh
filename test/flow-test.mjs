#!/usr/bin/env node
/**
 * "A phone that falls behind must not freeze the shell": when a burst of
 * console output cannot be delivered right now (weak signal, phone busy), the
 * bridge holds the console back instead of dropping anything - and it has to
 * start flowing again by itself, both when the phone catches up and when a
 * phone comes back to the shell after the event.
 *
 *   node test/flow-test.mjs
 *
 * The bridge under test runs with tiny flow-control marks (64 KiB / 8 KiB) so
 * a short burst is enough to hit them.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const TOKEN = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();
const PORT = 8696;
const URL_ = `ws://127.0.0.1:${PORT}`;

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clean = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.events = [];
    this.text = '';
    this.waiters = [];
    ws.on('message', (data, isBinary) => {
      const item = isBinary ? { type: 'data' } : JSON.parse(data.toString('utf8'));
      if (isBinary) this.text += data.toString('utf8');
      this.events.push(item);
      for (const w of [...this.waiters]) if (w.pred(item)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(item); }
    });
  }

  send(obj) { this.ws.send(JSON.stringify(obj)); }

  type(input) { this.ws.send(Buffer.from(input)); }

  wait(pred, ms = 30000) {
    const found = this.events.find(pred);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const entry = { pred, resolve };
      this.waiters.push(entry);
      setTimeout(() => {
        const i = this.waiters.indexOf(entry);
        if (i !== -1) { this.waiters.splice(i, 1); reject(new Error('timeout waiting for a frame')); }
      }, ms);
    });
  }

  async expect(needle, ms = 30000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (clean(this.text).includes(needle)) return true;
      await sleep(120);
    }
    return false;
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function dial() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL_);
    const conn = new Conn(ws);
    const timer = setTimeout(() => reject(new Error('connect timeout')), 20000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({ type: 'auth', token: TOKEN, protocol: 3 }));
      resolve(conn);
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(new Error(`socket error: ${err.message}`)); });
  });
}

const bridge = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
  env: {
    ...process.env,
    RSH_PORT: String(PORT),
    RSH_TOKEN: TOKEN,
    RSH_FLOW_PAUSE_BYTES: String(64 * 1024),
    RSH_FLOW_RESUME_BYTES: String(8 * 1024),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let bridgeOut = '';
bridge.stdout.on('data', (d) => { bridgeOut += d.toString(); });
bridge.stderr.on('data', (d) => { bridgeOut += d.toString(); });

const sessions = [];
try {
  let up = false;
  for (let i = 0; i < 40 && !up; i += 1) {
    await sleep(250);
    try { const probe = await dial(); await probe.wait((e) => e.type === 'ready', 5000); probe.close(); up = true; } catch { /* retry */ }
  }
  check('test bridge came up', up, bridgeOut.slice(-200));

  const name = `flow-${Date.now().toString(36).slice(-5)}`;
  const a = await dial();
  sessions.push(a);
  await a.wait((e) => e.type === 'ready', 15000);
  a.send({ type: 'shell', session: name, cols: 100, rows: 30 });
  const started = await a.wait((e) => e.type === 'started', 25000);
  check('shell started', started.session === name, JSON.stringify(started));
  check('prompt arrived', await a.expect('PS ', 25000), JSON.stringify(clean(a.text).slice(-120)));

  console.log('the phone stops reading its socket, the console prints a burst');
  a.ws._socket.pause();                       // weak signal: nothing gets consumed
  a.type('1..4000 | ForEach-Object { "flood-line-$_ " + ("x" * 120) }\r');
  let paused = false;
  for (let i = 0; i < 100 && !paused; i += 1) {
    if (bridgeOut.includes('holding the console back')) { paused = true; break; }
    await sleep(150);
  }
  check('bridge noticed the phone is behind and held the console back', paused, bridgeOut.slice(-300));

  console.log('that phone is gone for good; a new one comes back to the shell');
  try { a.ws.terminate(); } catch { /* ignore */ }
  await sleep(800);

  const b = await dial();
  sessions.push(b);
  await b.wait((e) => e.type === 'ready', 15000);
  b.send({ type: 'shell', session: name, cols: 100, rows: 30 });
  const back = await b.wait((e) => e.type === 'started', 25000);
  check('re-attached to the same shell', back.session === name && back.reattached === true, JSON.stringify(back));
  check('the console flows again (the burst finishes)', await b.expect('flood-line-4000', 60000), JSON.stringify(clean(b.text).slice(-200)));

  b.type('Write-Output "alive-after-flood-555"\r');
  check('and the shell answers new commands', await b.expect('alive-after-flood-555', 30000), JSON.stringify(clean(b.text).slice(-300)));

  b.send({ type: 'kill-session', session: name });
  await b.wait((e) => e.type === 'sessions', 15000);
  b.close();
} catch (err2) {
  failures += 1;
  console.log(`  FAIL unexpected: ${err2.message}`);
}

for (const c of sessions) c.close();
bridge.kill();
await sleep(400);
if (bridgeOut.includes('uncaught')) console.log('bridge said:', bridgeOut.slice(-300));
console.log(failures === 0 ? '\nall flow-control tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
