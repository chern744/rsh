#!/usr/bin/env node
/**
 * Persistent-shell checks: does an interactive PowerShell keep its state, and
 * does it survive the phone going away?
 *
 *   node test/session-test.mjs [ws://127.0.0.1:8690]
 *
 * Sections 1-6 run against a bridge that is already up; sections 7-8 start
 * their own bridges on spare ports (idle reaping, console host failure).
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
const URL_ = process.argv[2] || 'ws://127.0.0.1:8690';
const TOKEN = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.events = [];
    this.waiters = [];
    this.closedByServer = null;
    ws.on('message', (data, isBinary) => {
      const item = isBinary ? { type: 'data', data: Buffer.from(data) } : JSON.parse(data.toString('utf8'));
      this.events.push(item);
      for (const w of [...this.waiters]) if (w.pred(item)) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve(item); }
    });
    ws.on('close', (code, reason) => {
      this.closedByServer = { code, reason: reason ? reason.toString() : '' };
      for (const w of [...this.waiters]) if (w.pred({ type: 'close' })) { this.waiters.splice(this.waiters.indexOf(w), 1); w.resolve({ type: 'close' }); }
    });
  }

  send(obj) { this.ws.send(JSON.stringify(obj)); }

  type(input) { this.ws.send(Buffer.from(input)); }

  wait(pred, ms = 30000) {
    const found = this.events.find(pred);
    if (found) return Promise.resolve(found);
    if (this.closedByServer && pred({ type: 'close' })) return Promise.resolve({ type: 'close' });
    return new Promise((resolve, reject) => {
      const entry = { pred, resolve };
      this.waiters.push(entry);
      setTimeout(() => {
        const i = this.waiters.indexOf(entry);
        if (i !== -1) { this.waiters.splice(i, 1); reject(new Error('timeout waiting for a frame')); }
      }, ms);
    });
  }

  text() {
    return this.events.filter((e) => e.type === 'data').map((e) => e.data.toString('utf8')).join('');
  }

  clear() { this.events.length = 0; }

  /** Wait until the console output contains `needle` (ANSI-stripped). */
  async expect(needle, ms = 25000) {
    const clean = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (clean(this.text()).includes(needle)) return true;
      await sleep(120);
    }
    return false;
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function dial(url = URL_, token = TOKEN) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const conn = new Conn(ws);
    const timer = setTimeout(() => reject(new Error('connect timeout')), 20000);
    ws.on('open', () => {
      clearTimeout(timer);
      ws.send(JSON.stringify({ type: 'auth', token, protocol: 2 }));
      resolve(conn);
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(new Error(`socket error: ${err.message}`)); });
  });
}

async function listShells(conn) {
  conn.clear();
  conn.send({ type: 'list' });
  const msg = await conn.wait((e) => e.type === 'sessions', 15000);
  return msg.sessions;
}

const NAME = 'sess-test-' + Date.now().toString(36).slice(-5);

try {
  console.log('1. one shell keeps its state between commands');
  const a = await dial();
  await a.wait((e) => e.type === 'ready', 15000);
  a.send({ type: 'shell', session: NAME, cols: 110, rows: 34 });
  const started = await a.wait((e) => e.type === 'started', 25000);
  check('shell started in its own session', started.session === NAME && started.reattached === false, JSON.stringify(started));
  check('prompt arrived', await a.expect('PS C:\\'), JSON.stringify(a.text().slice(-120)));

  const steps = [
    ['$x = 41; $env:RSH_KEEP = "kept-value"; function Get-Marker { "function-alive" }', null],
    ['Write-Output "x=$($x + 1) env=$($env:RSH_KEEP) fn=$(Get-Marker)"', 'x=42 env=kept-value fn=function-alive'],
    ['Set-Location C:\\Windows', 'PS C:\\Windows>'],
    ['(Get-Location).Path', 'C:\\Windows'],
    ['$PSVersionTable.PSVersion.Major', '5'],
  ];
  for (const [cmd, want] of steps) {
    if (!want) {
      a.type(`${cmd}\r`);
      await a.expect('PS C:\\Users\\Bryce>');
      continue;
    }
    a.type(`${cmd}\r`);
    const ok = await a.expect(want);
    check(`output of: ${cmd.slice(0, 46)}`, ok, JSON.stringify(a.text().slice(-200)));
  }
  check('history kept', await (async () => { a.type('(Get-History).Count\r'); return a.expect('5'); })());

  console.log('2. detach (phone goes away) -> re-attach keeps state and scrollback');
  a.clear();
  a.type('Write-Output "scrollback-marker-777"\r');
  check('marker printed before detaching', await a.expect('scrollback-marker-777'));
  a.close();
  await sleep(800);

  const b = await dial();
  await b.wait((e) => e.type === 'ready', 15000);
  const listed = await listShells(b);
  const entry = listed.find((s) => s.name === NAME);
  check('shell is still alive and detached', Boolean(entry) && entry.attached === false, JSON.stringify(listed));
  b.clear();
  b.send({ type: 'shell', session: NAME, cols: 100, rows: 30 });
  const back = await b.wait((e) => e.type === 'started', 25000);
  check('re-attached to the same session', back.session === NAME && back.reattached === true, JSON.stringify(back));
  check('scrollback replayed', await b.expect('scrollback-marker-777'), JSON.stringify(b.text().slice(0, 200)));
  b.type('Write-Output "after=$($x + 1) env=$($env:RSH_KEEP) cwd=$((Get-Location).Path) fn=$(Get-Marker)"\r');
  check('variables, env, function and cwd survived', await b.expect('after=42 env=kept-value cwd=C:\\Windows fn=function-alive'), JSON.stringify(b.text().slice(-260)));

  console.log('3. a command keeps running while the phone is away');
  b.clear();
  b.type('Start-Sleep -Seconds 6; Write-Output "finished-while-detached-888"\r');
  await sleep(600);
  b.close();
  await sleep(7000);
  const c = await dial();
  await c.wait((e) => e.type === 'ready', 15000);
  c.send({ type: 'shell', session: NAME, cols: 100, rows: 30 });
  const started3 = await c.wait((e) => e.type === 'started', 25000);
  check('re-attached after the long command', started3.reattached === true);
  check('the detached command finished and its output is there', await c.expect('finished-while-detached-888'), JSON.stringify(c.text().slice(-200)));
  check('prompt is back', await c.expect('PS C:\\Windows>'), JSON.stringify(c.text().slice(-120)));

  console.log('4. a second client on the same name gets a sibling session');
  const d = await dial();
  await d.wait((e) => e.type === 'ready', 15000);
  d.send({ type: 'shell', session: NAME, cols: 90, rows: 28 });
  const sib = await d.wait((e) => e.type === 'started', 25000);
  check('second client spilled to a sibling', sib.session === `${NAME}-2` && sib.reattached === false, JSON.stringify(sib));
  const list2 = await (async () => { const x = await listShells(d); return x; })();
  check('both shells listed', list2.filter((s) => s.name.startsWith(NAME)).length === 2, JSON.stringify(list2.map((s) => s.name)));

  console.log('5. a phone that fell silent without closing its socket is taken over');
  {
    const STALE = `stale-${Date.now().toString(36).slice(-5)}`;
    const s1 = await dial();
    await s1.wait((e) => e.type === 'ready', 15000);
    s1.send({ type: 'shell', session: STALE, cols: 100, rows: 30 });
    const st1 = await s1.wait((e) => e.type === 'started', 25000);
    check('shell started for the first phone', st1.session === STALE && st1.reattached === false, JSON.stringify(st1));
    check('prompt arrived', await s1.expect('PS '), JSON.stringify(s1.text().slice(-120)));
    s1.type('$staleKeep = "taken-over-ok"\r');
    check('state set before the link died', await s1.expect('taken-over-ok'), JSON.stringify(s1.text().slice(-160)));
    // losing mobile signal: the socket stays open on both ends, nothing gets through
    s1.ws._socket.pause();
    await sleep(300);

    const s2 = await dial();
    await s2.wait((e) => e.type === 'ready', 15000);
    s2.send({ type: 'shell', session: STALE, cols: 100, rows: 30 });
    const st2 = await s2.wait((e) => e.type === 'started', 25000);
    check('the phone that came back gets the same shell, not a sibling',
      st2.session === STALE && st2.reattached === true, JSON.stringify(st2));
    s2.type('Write-Output "state=$staleKeep"\r');
    check('shell state survived the takeover', await s2.expect('state=taken-over-ok'), JSON.stringify(s2.text().slice(-200)));

    s1.close();
    try { s1.ws.terminate(); } catch { /* ignore */ }
    await sleep(500);
    s2.type('Write-Output "still-attached-123"\r');
    check('the old socket going away does not detach the new phone', await s2.expect('still-attached-123'), JSON.stringify(s2.text().slice(-200)));
    const staleList = await listShells(s2);
    check('still exactly one shell with that name',
      staleList.filter((s) => s.name === STALE).length === 1 && Boolean((staleList.find((s) => s.name === STALE) || {}).attached),
      JSON.stringify(staleList.map((s) => [s.name, s.attached])));
    s2.send({ type: 'kill-session', session: STALE });
    await s2.wait((e) => e.type === 'sessions', 15000);
    s2.close();
  }

  console.log('6. sessions can be listed and killed');
  d.clear();
  d.send({ type: 'kill-session', session: `${NAME}-2` });
  await d.wait((e) => e.type === 'sessions', 15000);
  const after1 = (await listShells(d)).map((s) => s.name);
  check('sibling killed', !after1.includes(`${NAME}-2`), JSON.stringify(after1));
  c.clear();
  c.send({ type: 'kill-session', session: NAME });
  await c.wait((e) => e.type === 'sessions', 15000);
  const after2 = (await listShells(c)).map((s) => s.name);
  check('main session killed', !after2.includes(NAME), JSON.stringify(after2));
  d.close();
  c.close();

  console.log('7. a detached shell is reaped after the idle timeout');
  const PORT = 8698;
  const bridge = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    env: { ...process.env, RSH_PORT: String(PORT), RSH_TOKEN: TOKEN, RSH_IDLE_MS: '2500' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let bridgeOut = '';
  bridge.stdout.on('data', (d) => { bridgeOut += d.toString(); });
  bridge.stderr.on('data', (d) => { bridgeOut += d.toString(); });
  const url2 = `ws://127.0.0.1:${PORT}`;
  let up = false;
  for (let i = 0; i < 40 && !up; i += 1) {
    await sleep(250);
    try { const probe = await dial(url2); await probe.wait((e) => e.type === 'ready', 5000); probe.close(); up = true; } catch { /* retry */ }
  }
  check('test bridge came up', up, bridgeOut.slice(-200));
  if (up) {
    const e1 = await dial(url2);
    await e1.wait((e) => e.type === 'ready', 15000);
    e1.send({ type: 'shell', session: 'idle-test', cols: 90, rows: 28 });
    await e1.wait((e) => e.type === 'started', 25000);
    e1.close();
    const e2 = await dial(url2);
    await e2.wait((e) => e.type === 'ready', 15000);
    check('shell alive right after detach', (await listShells(e2)).some((s) => s.name === 'idle-test'));
    await sleep(4500);
    const left = await listShells(e2);
    check('shell reaped after RSH_IDLE_MS', !left.some((s) => s.name === 'idle-test'), JSON.stringify(left.map((s) => s.name)));
    e2.close();
  }
  bridge.kill();
  await sleep(300);

  console.log('8. a console that cannot start says why (no silent 30 s hang)');
  const PORT3 = 8697;
  const bad = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    env: { ...process.env, RSH_PORT: String(PORT3), RSH_TOKEN: TOKEN, RSH_PYTHON: path.join(root, 'no-such-python.exe') },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const url3 = `ws://127.0.0.1:${PORT3}`;
  let up3 = false;
  for (let i = 0; i < 40 && !up3; i += 1) {
    await sleep(250);
    try { const probe = await dial(url3); await probe.wait((e) => e.type === 'ready', 5000); probe.close(); up3 = true; } catch { /* retry */ }
  }
  check('test bridge came up', up3);
  if (up3) {
    const b = await dial(url3);
    await b.wait((e) => e.type === 'ready', 15000);
    const t0 = Date.now();
    b.send({ type: 'shell', session: 'broken', cols: 80, rows: 24 });
    let told = null;
    try {
      told = await b.wait((e) => e.type === 'error' || e.type === 'exit', 8000);
    } catch { /* reported below */ }
    const ms = Date.now() - t0;
    check('the client is told at once (no hang)', Boolean(told) && ms < 6000, `${ms} ms ${JSON.stringify(told)}`);
    check('and the reason is in the message', Boolean(told && /could not start/.test(told.message || (told.type === 'exit' ? 'exit' : ''))),
      JSON.stringify(told));
    b.close();
  }
  bad.kill();
  await sleep(300);
} catch (err) {
  failures += 1;
  console.log(`  FAIL unexpected: ${err.message}`);
}

console.log(failures === 0 ? '\nall persistent-shell tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
