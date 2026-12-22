#!/usr/bin/env node
/**
 * "Nothing dies with the connection", part 2: one-shot commands are background
 * jobs on the laptop.
 *
 *   node test/jobs-test.mjs [ws://127.0.0.1:8690]
 *
 * Checks:
 *   1. a one-shot command keeps running when the client disconnects
 *   2. `jobs` still lists it, `watch` picks its output up again
 *   3. a job that finishes while nobody watches is kept (output + exit code)
 *   4. watching again replays the whole output
 *   5. kill-job stops a running job
 *   6. a shell that is still printing is not reaped by the idle timer, a
 *      silent one is (own bridge with a short RSH_IDLE_MS)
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

function dial(url = URL_) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const api = { events: [], waiters: [] };
    ws.on('message', (data, isBinary) => {
      const item = isBinary ? { type: 'data', data: Buffer.from(data) } : JSON.parse(data.toString('utf8'));
      api.events.push(item);
      for (const w of [...api.waiters]) if (w.pred(item)) { api.waiters.splice(api.waiters.indexOf(w), 1); w.resolve(item); }
    });
    api.wait = (pred, ms = 25000) => {
      const found = api.events.find(pred);
      if (found) return Promise.resolve(found);
      return new Promise((res, rej) => {
        const entry = { pred, resolve: res };
        api.waiters.push(entry);
        setTimeout(() => { const i = api.waiters.indexOf(entry); if (i !== -1) { api.waiters.splice(i, 1); rej(new Error('timeout waiting for a frame')); } }, ms);
      });
    };
    api.send = (obj) => ws.send(JSON.stringify(obj));
    api.raw = (buf) => ws.send(buf);
    api.text = () => api.events.filter((e) => e.type === 'data').map((e) => e.data.toString('utf8')).join('');
    api.clear = () => { api.events.length = 0; };
    /** Wait until the accumulated console text contains `needle`. */
    api.expect = async (needle, ms = 20000) => {
      const clean = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (clean(api.text()).includes(needle)) return true;
        await sleep(100);
      }
      return false;
    };
    ws.on('open', () => {
      ws.send(JSON.stringify({ type: 'auth', token: TOKEN, protocol: 3 }));
      resolve({ ws, api });
    });
    ws.on('error', (err) => reject(new Error(err.message)));
  });
}

async function listJobs(api) {
  api.clear();
  api.send({ type: 'jobs' });
  const msg = await api.wait((e) => e.type === 'jobs', 15000);
  return msg.jobs;
}

async function waitJobState(api, id, state, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const job = (await listJobs(api)).find((j) => j.id === id);
    if (job && job.state === state) return job;
    await sleep(400);
  }
  return null;
}

try {
  console.log('1. a one-shot command keeps running when the client goes away');
  const a = await dial();
  await a.api.wait((e) => e.type === 'ready', 15000);
  a.api.send({ type: 'exec', cmd: 'Start-Sleep -Seconds 5; Write-Output "job-done-marker-901"' });
  const started = await a.api.wait((e) => e.type === 'started' && e.session === 'exec', 15000);
  const jobId = started.job;
  check('server assigned a job id', typeof jobId === 'string' && jobId.length > 1, JSON.stringify(started));
  a.ws.close();                                      // phone loses the link
  await sleep(400);

  console.log('2. the job is still there and can be watched again');
  const b = await dial();
  await b.api.wait((e) => e.type === 'ready', 15000);
  let job = (await listJobs(b.api)).find((j) => j.id === jobId);
  check('listed after the disconnect', Boolean(job) && job.state === 'running', JSON.stringify(job));
  b.api.clear();
  b.api.send({ type: 'watch', job: jobId });
  const back = await b.api.wait((e) => e.type === 'started' && e.job === jobId, 15000);
  check('watch re-attaches to the job', back.reattached === true && back.cmd.includes('job-done-marker-901'), JSON.stringify(back));
  const exit = await b.api.wait((e) => e.type === 'exit' && e.job === jobId, 25000);
  check('job ran to completion while unwatched', b.api.text().includes('job-done-marker-901'), JSON.stringify(b.api.text()));
  check('exit frame carries the code', exit.code === 0, JSON.stringify(exit));
  b.ws.close();

  console.log('3. a finished job is kept, with its output');
  const c = await dial();
  await c.api.wait((e) => e.type === 'ready', 15000);
  job = (await listJobs(c.api)).find((j) => j.id === jobId);
  check('finished job still listed (state done)', Boolean(job) && job.state === 'done' && job.code === 0, JSON.stringify(job));

  console.log('4. watching a finished job replays its whole output');
  c.api.clear();
  c.api.send({ type: 'watch', job: jobId });
  const replayExit = await c.api.wait((e) => e.type === 'exit' && e.job === jobId, 20000);
  check('output replayed', c.api.text().includes('job-done-marker-901'), JSON.stringify(c.api.text()));
  check('exit code replayed', replayExit.code === 0, JSON.stringify(replayExit));

  console.log('5. kill-job stops a running job');
  c.api.clear();
  c.api.send({ type: 'exec', cmd: 'Start-Sleep -Seconds 60; Write-Output "never-printed"' });
  const longJob = await c.api.wait((e) => e.type === 'started' && e.session === 'exec', 15000);
  check('long job started', Boolean(longJob.job), JSON.stringify(longJob));
  c.ws.close();                                      // detach first, then kill it from elsewhere
  const d = await dial();
  await d.api.wait((e) => e.type === 'ready', 15000);
  d.api.clear();
  d.api.send({ type: 'kill-job', job: longJob.job });
  await d.api.wait((e) => e.type === 'jobs', 15000);
  const killed = await waitJobState(d.api, longJob.job, 'done', 15000);
  check('job stopped', Boolean(killed) && killed.code !== 0, JSON.stringify(killed));
  const out = await (async () => {
    d.api.clear();
    d.api.send({ type: 'watch', job: longJob.job });
    await d.api.wait((e) => e.type === 'exit' && e.job === longJob.job, 15000);
    return d.api.text();
  })();
  check('killed job produced no further output', !out.includes('never-printed'), JSON.stringify(out));
  d.ws.close();

  console.log('6. a shell that is still printing is never reaped; a silent one is');
  const PORT = 8696;
  const IDLE = 2500;
  const bridge = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
    env: { ...process.env, RSH_PORT: String(PORT), RSH_TOKEN: TOKEN, RSH_IDLE_MS: String(IDLE) },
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
    try { const probe = await dial(url2); await probe.api.wait((e) => e.type === 'ready', 5000); probe.ws.close(); up = true; } catch { /* retry */ }
  }
  check('test bridge came up', up, bridgeOut.slice(-200));

  if (up) {
    const busyName = 'busy-' + Date.now().toString(36).slice(-4);
    const quietName = 'quiet-' + Date.now().toString(36).slice(-4);

    const e1 = await dial(url2);
    await e1.api.wait((e) => e.type === 'ready', 15000);
    e1.api.send({ type: 'shell', session: busyName, cols: 100, rows: 30 });
    await e1.api.wait((e) => e.type === 'started', 25000);
    // ~9s of steady output, well past the 2.5s idle window
    e1.api.raw(Buffer.from('1..22 | ForEach-Object { Write-Output "tick $_"; Start-Sleep -Milliseconds 400 }\r'));
    check('busy shell is producing output', await e1.api.expect('tick 2', 25000), JSON.stringify(e1.api.text().slice(-200)));

    const e2 = await dial(url2);
    await e2.api.wait((e) => e.type === 'ready', 15000);
    e2.api.send({ type: 'shell', session: quietName, cols: 100, rows: 30 });
    await e2.api.wait((e) => e.type === 'started', 25000);

    e1.ws.close();
    e2.ws.close();
    await sleep(IDLE + 2500);

    const e3 = await dial(url2);
    await e3.api.wait((e) => e.type === 'ready', 15000);
    e3.api.clear();
    e3.api.send({ type: 'list' });
    const alive = (await e3.api.wait((e) => e.type === 'sessions', 15000)).sessions.map((s) => s.name);
    check('busy shell survived the idle window', alive.includes(busyName), JSON.stringify(alive));
    check('silent shell was reaped', !alive.includes(quietName), JSON.stringify(alive));

    // and once the busy shell goes quiet, it is reaped too
    await sleep(9000 + IDLE + 1500);
    e3.api.clear();
    e3.api.send({ type: 'list' });
    const later = (await e3.api.wait((e) => e.type === 'sessions', 15000)).sessions.map((s) => s.name);
    check('busy shell reaped after it went quiet', !later.includes(busyName), JSON.stringify(later));
    e3.ws.close();
  }
  bridge.kill();
  await sleep(300);
} catch (err) {
  failures += 1;
  console.log(`  FAIL unexpected: ${err.message}`);
}

console.log(failures === 0 ? '\nall job tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
