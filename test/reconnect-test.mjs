#!/usr/bin/env node
/**
 * "Nothing dies with the connection", part 1: the client survives a broken
 * link. A TCP proxy sits between the client and the bridge and can cut every
 * connection on demand — like losing mobile signal.
 *
 *   node test/reconnect-test.mjs
 *
 * Checks:
 *   1. a command running when the link dies finishes anyway
 *   2. the client notices, reconnects on its own and re-attaches to the shell
 *   3. shell state (variables) is still there after the re-attach
 *   4. the scrollback is restored
 *   5. a link that stays down for several seconds (so reconnect attempts fail)
 *      does not stop the client: it keeps trying and re-attaches when it is back
 *   6. the session ends cleanly afterwards
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const TOKEN = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();
const CLIENT = path.join(root, 'client', 'rsh.mjs');

const BRIDGE_PORT = 8695;
const PROXY_PORT = 8694;

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- interruptible proxy ----------------------------------------------------
const live = new Set();
const proxy = net.createServer((client) => {
  const upstream = net.connect(BRIDGE_PORT, '127.0.0.1');
  live.add(client); live.add(upstream);
  client.pipe(upstream);
  upstream.pipe(client);
  const close = () => { client.destroy(); upstream.destroy(); live.delete(client); live.delete(upstream); };
  client.on('error', close); upstream.on('error', close);
  client.on('close', close); upstream.on('close', close);
});
const dropAll = () => { for (const s of [...live]) s.destroy(); live.clear(); };
/** The link is gone for `ms`: live sockets die and new ones are refused. */
const outage = async (ms) => {
  dropAll();
  await new Promise((r) => proxy.close(() => r()));
  await sleep(ms);
  await new Promise((r) => proxy.listen(PROXY_PORT, '127.0.0.1', r));
};

const bridge = spawn(process.execPath, [path.join(root, 'server', 'server.js')], {
  env: { ...process.env, RSH_PORT: String(BRIDGE_PORT), RSH_TOKEN: TOKEN },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let bridgeOut = '';
bridge.stdout.on('data', (d) => { bridgeOut += d.toString(); });
bridge.stderr.on('data', (d) => { bridgeOut += d.toString(); });

await new Promise((r) => proxy.listen(PROXY_PORT, '127.0.0.1', r));
await sleep(1500);

const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-reconnect-'));
fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ url: `ws://127.0.0.1:${PROXY_PORT}`, token: TOKEN }));
let oneShot = null;
const session = `recon-${Date.now().toString(36).slice(-5)}`;

const child = spawn(process.execPath, [
  CLIENT, '--url', `ws://127.0.0.1:${PROXY_PORT}`, '-S', session,
], {
  env: { ...process.env, RSH_CONFIG_DIR: cfgDir, RSH_TOKEN: '' },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let out = '';
let err = '';
child.stdout.on('data', (d) => { out += d.toString('utf8'); });
child.stderr.on('data', (d) => { err += d.toString('utf8'); });
const exitPromise = new Promise((resolve) => child.on('close', (code) => resolve(code)));

const clean = (s) => s
  .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
  .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

async function waitFor(needle, ms, where = 'out', since = 0) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const text = clean((where === 'out' ? out : err).slice(since));
    if (text.includes(needle)) return true;
    await sleep(120);
  }
  return false;
}

try {
  check('client reached the laptop through the proxy', await waitFor('PS ', 30000), JSON.stringify(clean(out + err).slice(0, 200)));

  // state + a long-running command, then the link dies mid-command
  child.stdin.write('$marker = "keep-me-42"; Write-Output "before-drop-111"\r');
  check('first command ran', await waitFor('before-drop-111', 20000), JSON.stringify(clean(out).slice(-200)));

  child.stdin.write('Start-Sleep -Seconds 6; Write-Output "survived-drop-777"\r');
  await sleep(900);
  console.log('  -- cutting the connection --');
  dropAll();

  check('client noticed the drop and is reconnecting', await waitFor('reconnecting', 15000, 'err'), JSON.stringify(clean(err).slice(-200)));
  check('client re-attached by itself', await waitFor('re-attached to shell', 30000, 'err'), JSON.stringify(clean(err).slice(-200)));
  check('the command survived and finished', await waitFor('survived-drop-777', 30000), JSON.stringify(clean(out).slice(-240)));
  check('scrollback was restored (earlier output present)', await waitFor('before-drop-111', 15000), JSON.stringify(clean(out).slice(0, 200)));

  child.stdin.write('Write-Output "after=$marker"\r');
  check('shell state survived the interruption', await waitFor('after=keep-me-42', 20000), JSON.stringify(clean(out).slice(-240)));

  // a real outage: the link is gone long enough for reconnect attempts to fail
  const errMark = err.length;
  console.log('  -- link down for 4 s (reconnect attempts fail) --');
  await outage(4000);
  check('client kept trying on its own after failed attempts',
    await waitFor('re-attached to shell', 30000, 'err', errMark), JSON.stringify(clean(err.slice(errMark)).slice(-300)));
  child.stdin.write('Write-Output "after-outage=$marker"\r');
  check('shell state survived the outage',
    await waitFor('after-outage=keep-me-42', 20000), JSON.stringify(clean(out).slice(-240)));

  child.stdin.write('exit\r');
  const code = await Promise.race([exitPromise, sleep(20000).then(() => 'timeout')]);
  check('session ended cleanly', code === 0, `exit=${code} ${JSON.stringify(clean(out).slice(-160))}`);

  console.log('one-shot command interrupted by the network');
  oneShot = spawn(process.execPath, [
    CLIENT, '--url', `ws://127.0.0.1:${PROXY_PORT}`, 'Start-Sleep -Seconds 5; Write-Output "job-keeps-running-333"',
  ], {
    env: { ...process.env, RSH_CONFIG_DIR: cfgDir, RSH_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let osOut = '';
  let osErr = '';
  oneShot.stdout.on('data', (d) => { osOut += d.toString('utf8'); });
  oneShot.stderr.on('data', (d) => { osErr += d.toString('utf8'); });
  const osCode = new Promise((resolve) => oneShot.on('close', resolve));

  await sleep(1800);                       // the job is running by now
  dropAll();                               // ... and the link dies
  const interrupted = await Promise.race([osCode, sleep(15000).then(() => 'timeout')]);
  const jobMatch = /job (j\d+) keeps running/.exec(clean(osErr));
  check('client reports the job keeps running', Boolean(jobMatch), JSON.stringify(clean(osErr)));
  check('client exits non-zero when it lost the job', interrupted === 1, `exit=${interrupted}`);

  if (jobMatch) {
    const jobId = jobMatch[1];
    const pickup = spawn(process.execPath, [CLIENT, '--url', `ws://127.0.0.1:${PROXY_PORT}`, '--job', jobId], {
      env: { ...process.env, RSH_CONFIG_DIR: cfgDir, RSH_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let pOut = '';
    pickup.stdout.on('data', (d) => { pOut += d.toString('utf8'); });
    const pCode = await Promise.race([new Promise((r) => pickup.on('close', r)), sleep(25000).then(() => 'timeout')]);
    check(`rsh --job ${jobId} shows the finished output`, pOut.includes('job-keeps-running-333'), JSON.stringify(pOut));
    check('and its exit code', pCode === 0, `exit=${pCode}`);
  }
} catch (err2) {
  failures += 1;
  console.log(`  FAIL unexpected: ${err2.message}`);
}

try { child.kill(); } catch { /* ignore */ }
try { oneShot && oneShot.kill(); } catch { /* ignore */ }
bridge.kill();
proxy.close();
for (const s of live) s.destroy();
fs.rmSync(cfgDir, { recursive: true, force: true });
if (bridgeOut.includes('uncaught')) console.log('bridge said:', bridgeOut.slice(-300));

console.log(failures === 0 ? '\nall reconnect tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
