#!/usr/bin/env node
/**
 * Publishes the whole project (laptop bridge, phone client, scripts, tests and
 * docs) to the public GitHub repo as one commit, using a temporary clone so
 * the local folder stays clean. Never prints the token; config/, logs/ and
 * run/ are gitignored and are not copied.
 *
 *   node scripts/publish.js             # publish everything (npm run publish)
 *   node scripts/publish.js --dry-run   # show the plan only
 *   node scripts/publish.js -m "text"   # commit with your own message (default: generic publish message)
 *
 * Environment: GITHUB_ACCESS_TOKEN (required), RSH_GITHUB_OWNER (chern744),
 * RSH_GITHUB_REPO (rsh).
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
const DEFAULT_MESSAGE = 'publish full project: laptop bridge (server/), Termux client (client/), scripts, tests and docs';
/** Value of an option: -m text | --message text | --message=text */
function argValue(names) {
  for (let i = 2; i < process.argv.length; i += 1) {
    const a = process.argv[i];
    if (names.includes(a)) return process.argv[i + 1] || '';
    for (const n of names) if (a.startsWith(`${n}=`)) return a.slice(n.length + 1);
  }
  return '';
}
const COMMIT_MESSAGE = argValue(['-m', '--message']) || DEFAULT_MESSAGE;

const DESCRIPTION = "rsh - your laptop's PowerShell in Termux: token-protected Windows ConPTY bridge (server/) + Android client (client/) over Cloudflare Tunnel or LAN";
const TOPICS = ['termux', 'remote-shell', 'powershell', 'conpty', 'windows', 'cloudflare-tunnel', 'websocket', 'android', 'terminal'];

// files that must exist and keep their executable bit in the published tree
const EXECUTABLE = ['install.sh', 'client/install.sh', 'client/rsh.mjs'];
// files that must NOT be in the published tree (retired layout / tooling)
const MUST_BE_GONE = ['rcmd.mjs', 'scripts/publish-client.js', 'scripts/push-repo.js'];

if (!TOKEN) { console.error('missing GITHUB_ACCESS_TOKEN'); process.exit(1); }

// clone via HTTPS with the token in the URL; mask it before printing
const url = `https://x-access-token:${TOKEN}@github.com/${OWNER}/${REPO}.git`;
const masked = (text) => String(text).split(url).join('https://REDACTED@github.com');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-publish-'));

function sh(cmd, opts = {}) {
  try {
    return masked(execSync(cmd, { cwd: opts.cwd || tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }));
  } catch (err) {
    throw new Error(masked(err.stderr || err.message));
  }
}

async function gh(method, pathname, body) {
  const res = await fetch(`https://api.github.com${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'rsh-publisher',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { ok: res.ok, status: res.status };
}

async function main() {
try {
  let remote = null;
  try {
    remote = sh(`git ls-remote --heads ${url} ${BRANCH}`).trim() ? BRANCH : null;
  } catch { /* repo unreachable or empty */ }
  console.log(`repo: https://github.com/${OWNER}/${REPO}`);
  console.log(remote ? `remote has branch ${BRANCH} - shallow-cloning it` : 'remote is empty - fresh init');

  if (remote) {
    sh(`git clone --depth 1 --branch ${BRANCH} ${url} .`);
    // mirror: empty the cloned working tree (keeping .git) so files that no
    // longer exist locally - the old root-level rsh.mjs/vt.mjs,
    // publish-client.js - are deleted by the push instead of lingering
    for (const entry of fs.readdirSync(tmp)) {
      if (entry === '.git') continue;
      fs.rmSync(path.join(tmp, entry), { recursive: true, force: true });
    }
  } else {
    sh(`git init -b ${BRANCH} .`);
  }

  // copy the workspace in, excluding the local .git and everything gitignored
  const SKIP = new Set(['.git', 'node_modules', 'config', 'logs', 'run', 'tmp', '__pycache__']);
  function copy(src, dst) {
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const s = path.join(src, entry.name), d = path.join(dst, entry.name);
      if (entry.isDirectory()) { fs.mkdirSync(d, { recursive: true }); copy(s, d); }
      else fs.copyFileSync(s, d);
    }
  }
  copy(ROOT, tmp);

  // sanity: never publish runtime secrets or the publish token
  for (const dir of ['config', 'logs', 'run']) {
    if (fs.existsSync(path.join(tmp, dir))) throw new Error(`${dir}/ ended up in the publish tree - aborting`);
  }

  if (DRY) {
    console.log(`\ndry run: local tree ready in ${tmp} (not pushed)`);
    console.log(sh('git status --short', { cwd: tmp }));
  } else {
    sh('git add -A');
    for (const file of EXECUTABLE) if (fs.existsSync(path.join(tmp, file))) sh(`git update-index --chmod=+x ${JSON.stringify(file)}`);
    const msg = COMMIT_MESSAGE;
    sh(`git -c user.name=chern744 -c user.email=chern744@users.noreply.github.com commit -m ${JSON.stringify(msg)}`);
    // push; if the remote branch diverged, merge instead of failing
    try { sh(`git push ${url} ${BRANCH}`); }
    catch {
      sh(`git -c user.name=chern744 -c user.email=chern744@users.noreply.github.com merge ${BRANCH} --no-edit || true`);
      sh(`git push ${url} ${BRANCH}`);
    }
    console.log(`\npushed ${BRANCH} -> https://github.com/${OWNER}/${REPO}`);

    // friendly repo page: description, topics
    const meta = await gh('PATCH', `/repos/${OWNER}/${REPO}`, { description: DESCRIPTION, homepage: `https://github.com/${OWNER}/${REPO}#readme`, has_issues: true, has_wiki: false, has_projects: false });
    const top = await gh('PUT', `/repos/${OWNER}/${REPO}/topics`, { names: TOPICS });
    console.log(`metadata: description ${meta.ok ? 'updated' : 'unchanged (' + meta.status + ')'}, topics ${top.ok ? 'updated' : 'unchanged (' + top.status + ')'}`);

    // verify the published tree
    const EXPECTED = ['README.md', 'install.sh', 'rsh.mjs', 'vt.mjs', 'client/rsh.mjs', 'client/vt.mjs', 'server/server.js', 'server/pty_host.py'];
    let trouble = 0;
    for (const file of EXPECTED) {
      const r = await gh('GET', `/repos/${OWNER}/${REPO}/contents/${file}?ref=${BRANCH}`);
      if (!r.ok) { trouble += 1; console.log(`check:   MISSING ${file} (HTTP ${r.status})`); }
    }
    for (const file of MUST_BE_GONE) {
      const r = await gh('GET', `/repos/${OWNER}/${REPO}/contents/${file}?ref=${BRANCH}`);
      if (r.ok) { trouble += 1; console.log(`check:   stale ${file} is still at the repo root`); }
    }
    console.log(trouble === 0 ? 'check:   published tree looks right (no stale root files)' : `check:   ${trouble} problem(s) in the published tree`);
    if (trouble > 0) process.exitCode = 1;
    console.log('clone:   git clone https://github.com/' + OWNER + '/' + REPO + ' ~/rsh');
  }
} catch (err) {
  console.error('publish failed:', masked(err.message));
  process.exitCode = 1;
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
}

main();
