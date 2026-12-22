#!/usr/bin/env node
/**
 * The whole thing, exactly as the phone will do it:
 * the real client script (client/rsh.mjs) talking to the public endpoint
 * wss://rsh.proksycloud.stream through Cloudflare, using the system resolver.
 *
 *   node test/e2e-tunnel-client.mjs
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const URL_ = process.env.RSH_URL_TEST || 'wss://rsh.proksycloud.stream';
const token = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();
const client = path.join(root, 'client', 'rsh.mjs');
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-e2e-'));

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};

function run(args, { steps = null, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [client, '--url', URL_, ...args], {
      env: { ...process.env, RSH_CONFIG_DIR: cfgDir, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', (code) => resolve({ code, out, err }));
    if (steps) {
      let i = 0;
      const tick = () => {
        if (i >= steps.length) { child.stdin.end(); return; }
        const step = steps[i++];
        setTimeout(() => { try { child.stdin.write(step.data); } catch { /* ignore */ } tick(); }, step.delay);
      };
      tick();
    } else {
      child.stdin.end();
    }
    setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 60_000);
  });
}

console.log(`endpoint: ${URL_}`);
console.log('1. rsh --login (token check against the laptop, over Cloudflare)');
{
  const bad = await run(['--login'], { env: { RSH_TOKEN: 'not-the-token' } });
  check('wrong token refused', bad.code !== 0 && /invalid security token/i.test(bad.err), bad.err.trim());

  const good = await run(['--login'], { env: { RSH_TOKEN: token } });
  check('token accepted and stored', good.code === 0 && fs.existsSync(path.join(cfgDir, 'config.json')), good.err.trim());
}

console.log('2. rsh ls  (one-shot, like a script would)');
{
  const r = await run(['ls']);
  check('directory listing came back', /Directory:/.test(r.out), JSON.stringify(r.out.slice(0, 300)));
  check('exit code 0', r.code === 0, `got ${r.code} ${r.err.trim()}`);
}

console.log('3. rsh  (interactive PowerShell, as in the sample session)');
{
  const r = await run([], {
    steps: [
      { data: 'Write-Output "e2e-tunnel-ok"\r', delay: 2000 },
      { data: 'ls\r', delay: 1500 },
      { data: 'exit\r', delay: 1500 },
    ],
  });
  const plain = r.out.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  check('PowerShell prompt shown', /PS [A-Za-z]:\\/.test(plain), JSON.stringify(plain.slice(0, 200)));
  check('typed command ran', plain.includes('e2e-tunnel-ok'), JSON.stringify(plain.slice(-300)));
  check('ls produced a listing', /Directory:/.test(plain), JSON.stringify(plain.slice(-400)));
  check('clean exit 0', r.code === 0, `got ${r.code} ${r.err.trim()}`);
}

fs.rmSync(cfgDir, { recursive: true, force: true });
console.log(failures === 0 ? '\nall end-to-end tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
