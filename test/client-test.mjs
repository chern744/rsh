#!/usr/bin/env node
/**
 * End-to-end test of the Termux client script (client/rsh.mjs) against a
 * bridge. Uses a temp config dir so it never touches ~/.config/rsh.
 *
 *   node test/client-test.mjs [ws://127.0.0.1:8690]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const url = process.argv[2] || 'ws://127.0.0.1:8690';
const token = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();
const client = path.join(root, 'client', 'rsh.mjs');
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-test-'));

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
}

function runClient(args, { input = null, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [client, '--url', url, ...args], {
      env: { ...process.env, RSH_CONFIG_DIR: cfgDir, RSH_TOKEN: '', ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', (code) => resolve({ code, out, err }));
    if (input !== null) {
      const writer = child.stdin;
      const steps = Array.isArray(input) ? input : [input];
      let i = 0;
      const tick = () => {
        if (i >= steps.length) { writer.end(); return; }
        const step = steps[i++];
        setTimeout(() => {
          try { writer.write(step.data); } catch { /* ignore */ }
          tick();
        }, step.delay || 600);
      };
      tick();
    } else {
      child.stdin.end();
    }
    setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 60_000);
  });
}

async function main() {
  console.log('client: version + help');
  {
    const r = await runClient(['--version']);
    check('version prints endpoint + protocol', /rsh \d+\.\d+\.\d+ \(protocol \d+\) -> /.test(r.out), r.out.trim());
    const h = await runClient(['--help']);
    check('help lists --login', /--login/.test(h.out));
  }

  console.log('client: --login validates and stores the token');
  {
    const bad = await runClient(['--login', 'wrong-token-xxx']);
    check('bad token refused', bad.code !== 0 && /invalid security token/i.test(bad.err), bad.err.trim());
    check('nothing stored for a bad token', !fs.existsSync(path.join(cfgDir, 'config.json')));

    const good = await runClient(['--login', token]);
    check('good token accepted', good.code === 0, good.err.trim());
    const cfgPath = path.join(cfgDir, 'config.json');
    check('config written', fs.existsSync(cfgPath));
    const stored = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    check('token stored', stored.token === token);
    check('url stored', stored.url === url, stored.url);
  }

  console.log('client: one-shot command');
  {
    const r = await runClient(['Write-Output "client-exec-ok"; (Get-Location).Path']);
    check('output comes back', r.out.includes('client-exec-ok'), JSON.stringify(r.out));
    check('exit code 0', r.code === 0, `got ${r.code}`);
    const f = await runClient(['exit 7']);
    check('exit code propagates', f.code === 7, `got ${f.code}`);
    const c = await runClient(['-C', 'C:\\Windows', '(Get-Location).Path']);
    check('-C changes the directory', /C:\\Windows/i.test(c.out), c.out.trim());
  }

  console.log('client: interactive shell over stdin/stdout pipes');
  {
    // A DA answer like a real terminal would send must be swallowed, not typed
    // into the remote PowerShell prompt.
    const r = await runClient([], {
      input: [
        { data: '\x1b[?1;2c', delay: 1500 },                  // terminal answers ConPTY's DA query
        { data: 'Write-Output "pty-roundtrip-ok"\r', delay: 1200 },
        { data: 'Get-Date -Format yyyy\r', delay: 1200 },
        { data: 'exit\r', delay: 1200 },
      ],
    });
    check('prompt arrived', /PS [A-Za-z]:\\/.test(r.out), JSON.stringify(r.out.slice(0, 200)));
    const plain = r.out.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
    check('typed command ran', plain.includes('pty-roundtrip-ok'), JSON.stringify(r.out.slice(-400)));
    check('date command ran', new RegExp(`\\b${new Date().getFullYear()}\\b`).test(plain), JSON.stringify(plain.slice(-300)));
    check('terminal answer not echoed into the shell', !/\[\?1;2c/.test(r.out.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')), JSON.stringify(r.out.slice(0, 400)));
    check('clean exit', r.code === 0, `got ${r.code} stderr=${r.err.trim()}`);
  }

  console.log('client: wrong token in config is reported clearly');
  {
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-bad-'));
    fs.writeFileSync(path.join(badDir, 'config.json'), JSON.stringify({ url, token: 'nope-nope-nope' }));
    const child = spawn(process.execPath, [client, '--url', url, 'Write-Output nope'], {
      env: { ...process.env, RSH_CONFIG_DIR: badDir, RSH_TOKEN: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', (d) => { err += d.toString(); });
    const code = await new Promise((res) => child.on('close', res));
    check('reports invalid token', code !== 0 && /invalid security token/i.test(err), err.trim());
  }

  fs.rmSync(cfgDir, { recursive: true, force: true });
  console.log(failures === 0 ? '\nall client tests passed' : `\n${failures} failure(s)`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => { console.error(err); process.exit(1); });
