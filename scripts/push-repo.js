#!/usr/bin/env node
/**
 * Pushes the full workspace (server/, client/, scripts/, test/, docs) to the
 * public GitHub repo chern744/rsh as one commit, using a temporary clone so the
 * local folder stays clean. Never prints the token; secrets are gitignored.
 *
 *   node scripts/push-repo.js            # push everything
 *   node scripts/push-repo.js --dry-run  # show the plan only
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');

const TOKEN = process.env.GITHUB_ACCESS_TOKEN || '';
const OWNER = process.env.RSH_GITHUB_OWNER || 'chern744';
const REPO = process.env.RSH_GITHUB_REPO || 'rsh';
const BRANCH = 'main';
const ROOT = path.resolve(__dirname, '..');
const DRY = process.argv.includes('--dry-run');

if (!TOKEN) { console.error('missing GITHUB_ACCESS_TOKEN'); process.exit(1); }

// clone via HTTPS with the token in the URL; mask it before printing
const url = `https://x-access-token:${TOKEN}@github.com/${OWNER}/${REPO}.git`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-push-'));

function sh(cmd, opts = {}) {
  return execSync(cmd, { cwd: opts.cwd || tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts })
    .replace(new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), 'https://REDACTED@github.com');
}

try {
  let remote = null;
  try {
    const out = sh(`git ls-remote --heads ${url} ${BRANCH}`);
    remote = out.trim() ? BRANCH : null;
  } catch { /* repo unreachable or empty */ }
  console.log(`repo: https://github.com/${OWNER}/${REPO}`);
  console.log(remote ? `remote has branch ${BRANCH} - shallow-cloning it` : 'remote is empty - fresh init');

  if (remote) {
    sh(`git clone --depth 1 --branch ${BRANCH} ${url} .`);
    // mirror: remove the remote's tracked files from the index so stale files
    // (old rsh.mjs at the root) are deleted by this push instead of lingering
    sh('git rm -r --cached --quiet .');
  } else {
    sh(`git init -b ${BRANCH} .`);
  }

    // copy the workspace in, excluding the local .git and everything gitignored
  const SKIP = new Set(['.git', 'node_modules', 'config', 'logs', 'run', 'tmp']);
  function copy(src, dst) {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const s = path.join(src, entry.name), d = path.join(dst, entry.name);
      if (entry.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copy(s, d); }
      else fs.copyFileSync(s, d);
    }
  }
  copy(ROOT, tmp);

  if (DRY) {
    console.log(`\ndry run: local tree ready in ${tmp} (not pushed)`);
    console.log(sh('git status --short', { cwd: tmp }));
  } else {
    sh('git add -A');
    const msg = 'publish full project: server bridge, Termux client, scripts, tests';
    sh(`git -c user.name=chern744 -c user.email=chern744@users.noreply.github.com commit -m ${JSON.stringify(msg)}`);
    // push; if the remote branch already diverged, merge instead of failing
    try { sh(`git push ${url} ${BRANCH}`); }
    catch {
      sh(`git -c user.name=chern744 -c user.email=chern744@users.noreply.github.com merge ${BRANCH} --no-edit || true`);
      sh(`git push ${url} ${BRANCH}`);
    }
    console.log(`\npushed ${BRANCH} -> https://github.com/${OWNER}/${REPO}`);
  }
} catch (err) {
  console.error('push failed:', String(err).replace(new RegExp(url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), 'https://REDACTED@github.com'));
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}