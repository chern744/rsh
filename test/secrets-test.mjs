#!/usr/bin/env node
/**
 * Leak check: no credential may appear in the workspace files that are meant to
 * be shared, in the logs, or in the public repo.
 *
 *   node test/secrets-test.mjs
 *
 * It never prints a secret value, only where (if anywhere) one was found.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

const secrets = [];
const add = (label, value) => {
  if (value && String(value).trim().length >= 8) secrets.push({ label, value: String(value).trim() });
};
const readIf = (p) => { try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; } };

add('security_token', readIf(path.join(root, 'config', 'security_token.txt')));
add('tunnel_token', readIf(path.join(root, 'config', 'tunnel-token.txt')));
add('CLOUDFLARE_API_TOKEN', process.env.CLOUDFLARE_API_TOKEN);
add('GITHUB_ACCESS_TOKEN', process.env.GITHUB_ACCESS_TOKEN);
add('CLOUDFLARE_ACCOUNT_ID', process.env.CLOUDFLARE_ACCOUNT_ID);

const SKIP_DIRS = new Set(['config', 'logs', 'run', 'node_modules', 'tmp', '.git']);
const SKIP_FILES = new Set(['secrets-test.mjs']);

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(full, out);
    } else if (!SKIP_FILES.has(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

console.log(`known secrets: ${secrets.map((s) => s.label).join(', ')}`);

console.log('workspace files (excluding config/, logs/, run/, node_modules/)');
{
  const files = walk(root);
  const hits = [];
  for (const file of files) {
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const s of secrets) {
      if (text.includes(s.value)) hits.push(`${path.relative(root, file)} contains ${s.label}`);
    }
  }
  check(`${files.length} files clean`, hits.length === 0, hits.join('; '));
}

console.log('logs');
{
  const hits = [];
  const logDir = path.join(root, 'logs');
  if (fs.existsSync(logDir)) {
    for (const name of fs.readdirSync(logDir)) {
      const text = readIf(path.join(logDir, name));
      for (const s of secrets) if (text.includes(s.value)) hits.push(`logs/${name} contains ${s.label}`);
    }
  }
  check('no secret in logs', hits.length === 0, hits.join('; '));
}

console.log('public repo chern744/rsh (raw.githubusercontent.com)');
{
  // both ends of the project: phone client + laptop bridge + docs
  const files = ['README.md', 'install.sh', 'client/README.md', 'client/rsh.mjs', 'client/vt.mjs', 'server/server.js', 'server/pty_host.py'];
  const hits = [];
  let fetched = 0;
  for (const name of files) {
    try {
      const res = await fetch(`https://raw.githubusercontent.com/chern744/rsh/main/${name}`, {
        headers: { 'User-Agent': 'rsh-leak-check' },
      });
      if (!res.ok) { hits.push(`${name}: HTTP ${res.status}`); continue; }
      const text = await res.text();
      fetched += 1;
      for (const s of secrets) if (text.includes(s.value)) hits.push(`${name} contains ${s.label}`);
    } catch (err) {
      hits.push(`${name}: ${err.message}`);
    }
  }
  check(`${fetched}/${files.length} public files fetched and clean`, hits.length === 0, hits.join('; '));

  // the root rsh.mjs / vt.mjs must stay thin shims into client/ (they keep
  // installs made from the old client-only layout working after a git pull),
  // never stale copies of the real code
  const stale = [];
  for (const [name, target] of [['rsh.mjs', './client/rsh.mjs'], ['vt.mjs', './client/vt.mjs']]) {
    try {
      const res = await fetch(`https://raw.githubusercontent.com/chern744/rsh/main/${name}`, {
        headers: { 'User-Agent': 'rsh-leak-check' },
      });
      if (!res.ok) { stale.push(`${name}: HTTP ${res.status}`); continue; }
      const text = await res.text();
      if (!text.includes(target) || text.length > 400) stale.push(`${name} is not a shim into ${target}`);
    } catch (err) {
      stale.push(`${name}: ${err.message}`);
    }
  }
  check('root rsh.mjs / vt.mjs are shims into client/', stale.length === 0, stale.join('; '));
}

console.log(failures === 0 ? '\nno credentials leaked' : `\n${failures} leak check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
