#!/usr/bin/env node
/**
 * Verifies the public endpoint end-to-end through Cloudflare:
 *
 *   wss://rsh.proksycloud.stream  ->  tunnel "rcmd" (Cloudflare tunnel name)  ->  127.0.0.1:8690
 *
 * Uses the `ws` package (like the bridge) so the connection can be pinned to a
 * resolver of our choice; the local router here still has the brand new
 * hostname in its negative cache. On the phone the normal resolver is used.
 *
 *   node test/tunnel-test.mjs [wss://rsh.proksycloud.stream]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import dns from 'node:dns';

const require = createRequire(import.meta.url);
const WebSocket = require('ws');

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const URL_ = process.argv[2] || 'wss://rsh.proksycloud.stream';
const TOKEN = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();
const host = new URL(URL_).hostname;
const SHELL_SESSION = `tunnel-test-${Date.now().toString(36).slice(-5)}`;

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};

async function resolvePublic(name) {
  const resolver = new dns.promises.Resolver();
  resolver.setServers(['1.1.1.1', '8.8.8.8']);
  try {
    const addrs = await resolver.resolve4(name);
    return addrs[0];
  } catch {
    return null;
  }
}

function dial(ip) {
  const options = { handshakeTimeout: 25000 };
  if (ip) {
    const lookup = (hostname, opts, cb) => (opts && opts.all ? cb(null, [{ address: ip, family: 4 }]) : cb(null, ip, 4));
    options.lookup = lookup;
  }
  return new WebSocket(URL_, options);
}

function session(ws) {
  const api = { events: [], waiters: [], closed: null };
  ws.on('message', (data, isBinary) => {
    const item = isBinary ? { type: 'data', data: Buffer.from(data) } : JSON.parse(data.toString('utf8'));
    api.events.push(item);
    for (const w of [...api.waiters]) if (w.pred(item)) { api.waiters.splice(api.waiters.indexOf(w), 1); w.resolve(item); }
  });
  ws.on('close', (code, reason) => {
    api.closed = { code, reason: reason ? reason.toString() : '' };
    for (const w of [...api.waiters]) if (w.pred({ type: 'close', ...api.closed })) { api.waiters.splice(api.waiters.indexOf(w), 1); w.resolve({ type: 'close', ...api.closed }); }
  });
  api.wait = (pred, ms = 30000) => {
    const found = api.events.find(pred);
    if (found) return Promise.resolve(found);
    if (api.closed && pred({ type: 'close', ...api.closed })) return Promise.resolve({ type: 'close', ...api.closed });
    return new Promise((res, rej) => {
      const entry = { pred, resolve: res };
      api.waiters.push(entry);
      setTimeout(() => { const i = api.waiters.indexOf(entry); if (i !== -1) { api.waiters.splice(i, 1); rej(new Error('timeout waiting for a frame')); } }, ms);
    });
  };
  api.text = () => api.events.filter((e) => e.type === 'data').map((e) => e.data.toString('utf8')).join('');
  api.send = (o) => ws.send(JSON.stringify(o));
  return api;
}

function connect(token, ip) {
  return new Promise((resolve, reject) => {
    const ws = dial(ip);
    const api = session(ws);
    const timer = setTimeout(() => reject(new Error('connect timeout through the tunnel')), 30000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({ type: 'auth', token }));
      resolve({ ws, api });
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(new Error(`socket error: ${err.message}`)); });
    ws.on('unexpected-response', (_req, res) => { clearTimeout(timer); reject(new Error(`HTTP ${res.statusCode} from the endpoint`)); });
  });
}

const ip = await resolvePublic(host);
console.log(`endpoint: ${URL_} (resolved via 1.1.1.1 -> ${ip || 'system resolver'})`);

console.log('tunnel + token gate');
{
  try {
    const { ws, api } = await connect('wrong-token-here', ip);
    const closed = await api.wait((e) => e.type === 'close', 20000);
    check('bad token rejected with 4403', closed.code === 4403, `got ${closed.code} ${closed.reason}`);
    ws.close();
  } catch (err) { check('bad token rejected with 4403', false, err.message); }
}

console.log('tunnel + one-shot command');
{
  try {
    const { ws, api } = await connect(TOKEN, ip);
    const ready = await api.wait((e) => e.type === 'ready', 20000);
    check('authenticated through Cloudflare', typeof ready.host === 'string', JSON.stringify(ready));
    api.send({ type: 'exec', cmd: 'Write-Output "tunnel-exec-ok"; $env:COMPUTERNAME' });
    const exit = await api.wait((e) => e.type === 'exit', 30000);
    const out = api.text();
    check('command output came back', out.includes('tunnel-exec-ok'), JSON.stringify(out));
    check('exit frame', exit.code === 0, `code=${exit.code}`);
    ws.close();
  } catch (err) { check('tunnel + one-shot command', false, err.message); }
}

console.log('tunnel + interactive console');
{
  try {
    const { ws, api } = await connect(TOKEN, ip);
    await api.wait((e) => e.type === 'ready', 20000);
    api.send({ type: 'shell', session: SHELL_SESSION, cols: 100, rows: 30 });
    const started = await api.wait((e) => e.type === 'started', 25000);
    check('console started through the tunnel', started.session === SHELL_SESSION && started.reattached === false, JSON.stringify(started));
    await api.wait((e) => e.type === 'data' && /PS [A-Za-z]:\\/.test(e.data.toString()), 25000);
    check('PowerShell prompt streamed', true);
    ws.send(Buffer.from('Write-Output "tunnel-shell-ok"\r'));
    await api.wait((e) => e.type === 'data' && /tunnel-shell-ok/.test(e.data.toString()), 25000);
    check('keystrokes round-tripped', true);
    ws.send(Buffer.from('exit\r'));
    const done = await api.wait((e) => e.type === 'exit' || e.type === 'close', 25000);
    check('console closed cleanly', done.type === 'exit' && done.code === 0, JSON.stringify(done));
    ws.close();
  } catch (err) { check('tunnel + interactive console', false, err.message); }
}

console.log(failures === 0 ? '\nall tunnel tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
