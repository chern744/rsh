#!/usr/bin/env node
/**
 * Prints a plain-text transcript of a real interactive session over the public
 * endpoint (ANSI colours stripped), so you can see what the phone shows.
 *
 *   node test/demo-session.mjs [wss://rsh.proksycloud.stream]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const url = process.argv[2] || 'wss://rsh.proksycloud.stream';
const token = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();
const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-demo-'));
fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ url, token }));

const child = spawn(process.execPath, [path.join(root, 'client', 'rsh.mjs'), '--url', url], {
  env: { ...process.env, RSH_CONFIG_DIR: cfgDir, RSH_TOKEN: '' },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let raw = '';
child.stdout.on('data', (d) => { raw += d.toString('utf8'); });
child.stderr.on('data', (d) => process.stderr.write(d));

const steps = [
  { delay: 2500, data: 'ls\r' },
  { delay: 1800, data: 'hostname; node -v\r' },
  { delay: 1800, data: 'exit\r' },
];
let i = 0;
const tick = () => {
  if (i >= steps.length) return;
  const step = steps[i++];
  setTimeout(() => { try { child.stdin.write(step.data); } catch { /* ignore */ } tick(); }, step.delay);
};
tick();
setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, 30_000);

child.on('close', (code) => {
  const plain = raw
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\r/g, '')
    .replace(/[ \t]+$/gm, '');
  console.log(plain.trimEnd());
  console.log(`\n[exit code ${code}]`);
  fs.rmSync(cfgDir, { recursive: true, force: true });
  process.exit(0);
});
