#!/usr/bin/env node
/**
 * Protocol test for the rsh bridge. Runs against a local bridge:
 *   node server/server.js &   (or via scripts/start-bridge.ps1)
 *   node test/protocol-test.mjs [ws://127.0.0.1:8690]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const URL_ = process.argv[2] || 'ws://127.0.0.1:8690';
const TOKEN = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
}

function attach(ws) {
  const api = { events: [], waiters: [], closed: null };
  ws.addEventListener('message', (ev) => {
    const item = typeof ev.data === 'string' ? JSON.parse(ev.data) : { type: 'data', data: Buffer.from(ev.data) };
    api.events.push(item);
    for (const w of [...api.waiters]) if (w.pred(item)) { api.waiters.splice(api.waiters.indexOf(w), 1); w.resolve(item); }
  });
  ws.addEventListener('close', (ev) => {
    api.closed = { code: ev.code, reason: ev.reason };
    for (const w of [...api.waiters]) if (w.pred({ type: 'close', ...api.closed })) { api.waiters.splice(api.waiters.indexOf(w), 1); w.resolve({ type: 'close', ...api.closed }); }
  });
  api.wait = (pred, ms = 30000) => {
    const found = api.events.find(pred);
    if (found) return Promise.resolve(found);
    if (api.closed && pred({ type: 'close', ...api.closed })) return Promise.resolve({ type: 'close', ...api.closed });
    return new Promise((res, rej) => {
      const entry = { pred, resolve: res };
      api.waiters.push(entry);
      setTimeout(() => { const i = api.waiters.indexOf(entry); if (i !== -1) { api.waiters.splice(i, 1); rej(new Error('wait timeout')); } }, ms);
    });
  };
  api.text = () => api.events.filter((e) => e.type === 'data').map((e) => e.data.toString('utf8')).join('');
  api.send = (o) => ws.send(JSON.stringify(o));
  api.raw = (b) => ws.send(b);
  return api;
}

function connect(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL_);
    ws.binaryType = 'arraybuffer';
    const api = attach(ws);
    const timer = setTimeout(() => reject(new Error('connect timeout')), 20000);
    ws.addEventListener('open', () => { clearTimeout(timer); ws.send(JSON.stringify({ type: 'auth', token })); resolve({ ws, api }); });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('socket error')); });
  });
}

async function testBadToken() {
  console.log('bad token is rejected');
  const { ws, api } = await connect('definitely-not-the-token');
  const closed = await api.wait((e) => e.type === 'close', 15000);
  check('closed with 4403', closed.code === 4403, `got ${closed.code}`);
  check('no ready frame', !api.events.some((e) => e.type === 'ready'));
  ws.close();
}

async function testNoAuthThenCommand() {
  console.log('command before auth is rejected');
  const ws = new WebSocket(URL_);
  ws.binaryType = 'arraybuffer';
  const api = attach(ws);
  await new Promise((r) => ws.addEventListener('open', r));
  ws.send(JSON.stringify({ type: 'exec', cmd: 'whoami' }));
  const closed = await api.wait((e) => e.type === 'close', 15000);
  check('closed with 4401', closed.code === 4401, `got ${closed.code}`);
  check('no output leaked', api.text() === '');
}

async function testExec() {
  console.log('exec over websocket');
  const { ws, api } = await connect(TOKEN);
  const ready = await api.wait((e) => e.type === 'ready', 15000);
  check('ready has host', typeof ready.host === 'string' && ready.host.length > 0);
  check('ready has user', typeof ready.user === 'string');
  api.send({ type: 'exec', cmd: 'Write-Output "hello-from-laptop"; whoami' });
  const exit = await api.wait((e) => e.type === 'exit', 30000);
  const out = api.text();
  check('output contains marker', out.includes('hello-from-laptop'), JSON.stringify(out));
  check('output contains user', out.toLowerCase().includes(ready.user.toLowerCase()), JSON.stringify(out));
  check('exit code 0', exit.code === 0, `got ${exit.code}`);
  ws.close();
}

async function testShell() {
  console.log('interactive console (ConPTY)');
  const { ws, api } = await connect(TOKEN);
  await api.wait((e) => e.type === 'ready', 15000);
  const SESSION = 'proto-shell-' + Date.now().toString(36).slice(-5);
  api.send({ type: 'shell', session: SESSION, cols: 100, rows: 30 });
  const started = await api.wait((e) => e.type === 'started', 20000);
  check('shell started in the requested session', started.session === SESSION && started.reattached === false, JSON.stringify(started));
  await api.wait((e) => e.type === 'data' && /PS /.test(e.data.toString()), 25000);
  const prompt = api.text();
  check('powershell prompt arrived', /PS [A-Za-z]:\\/.test(prompt), JSON.stringify(prompt.slice(0, 200)));

  api.raw(Buffer.from('Write-Output "shell-roundtrip-ok"\r'));
  await api.wait((e) => e.type === 'data' && /shell-roundtrip-ok/.test(e.data.toString()), 25000);
  check('command output streamed', true);

  api.send({ type: 'resize', cols: 60, rows: 20 });
  api.raw(Buffer.from('(Get-Host).UI.RawUI.WindowSize | Out-String\r'));
  await api.wait((e) => e.type === 'data' && /Width/.test(e.data.toString()), 25000);
  const tail = api.text();
  check('resize reached the shell', /Width\s*:\s*60/.test(tail) || /60/.test(tail), JSON.stringify(tail.slice(-200)));

  api.send({ type: 'list' });
  const list = await api.wait((e) => e.type === 'sessions', 15000);
  check('shell shows up as attached in the session list', list.sessions.some((s) => s.name === SESSION && s.attached), JSON.stringify(list.sessions));

  api.raw(Buffer.from('exit\r'));
  const closed = await api.wait((e) => e.type === 'exit' || e.type === 'close', 25000);
  check('session ends on exit', closed.type === 'exit' || closed.type === 'close', JSON.stringify(closed));
  ws.close();
}

async function testDetachKeepsShell() {
  console.log('closing the socket leaves the console alive, kill-session stops it');
  const SESSION = 'proto-detach-' + Date.now().toString(36).slice(-5);
  const first = await connect(TOKEN);
  await first.api.wait((e) => e.type === 'ready', 15000);
  first.api.send({ type: 'shell', session: SESSION, cols: 80, rows: 24 });
  await first.api.wait((e) => e.type === 'started', 20000);
  first.ws.close();
  await new Promise((r) => setTimeout(r, 800));

  const second = await connect(TOKEN);
  await second.api.wait((e) => e.type === 'ready', 15000);
  second.api.send({ type: 'list' });
  const list = await second.api.wait((e) => e.type === 'sessions', 15000);
  const entry = list.sessions.find((s) => s.name === SESSION);
  check('detached shell still running', Boolean(entry) && entry.attached === false, JSON.stringify(list.sessions));
  second.api.send({ type: 'kill-session', session: SESSION });
  const after = await second.api.wait((e) => e.type === 'sessions' && !e.sessions.some((s) => s.name === SESSION), 15000);
  check('kill-session removes it', !after.sessions.some((s) => s.name === SESSION), JSON.stringify(after.sessions.map((s) => s.name)));
  second.ws.close();
}

const tests = [testBadToken, testNoAuthThenCommand, testExec, testShell, testDetachKeepsShell];
for (const t of tests) {
  try { await t(); } catch (err) { failures += 1; console.log(`  FAIL ${t.name}: ${err.message}`); }
}
console.log(failures === 0 ? '\nall protocol tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
