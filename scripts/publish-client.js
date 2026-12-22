#!/usr/bin/env node
/**
 * Publishes the Termux client (client/*) to the public GitHub repo
 * chern744/rsh as a single commit. Idempotent: re-run after editing.
 *
 * Only files from client/ are published. Nothing from config/ (security token,
 * tunnel token) or logs/ ever goes out. Uses GITHUB_ACCESS_TOKEN from the
 * environment and never prints it.
 *
 *   npm run publish
 */
'use strict';

const fs = require('fs');
const path = require('path');

const TOKEN = process.env.GITHUB_ACCESS_TOKEN || '';
const OWNER = process.env.RSH_GITHUB_OWNER || 'chern744';
const REPO = process.env.RSH_GITHUB_REPO || 'rsh';
const BRANCH = 'main';
const ROOT = path.resolve(__dirname, '..');
const CLIENT_DIR = path.join(ROOT, 'client');

const FILES = [
  { from: 'README.md', to: 'README.md', mode: '100644' },
  { from: 'install.sh', to: 'install.sh', mode: '100644' },
  { from: 'rsh.mjs', to: 'rsh.mjs', mode: '100755' },
  { from: 'vt.mjs', to: 'vt.mjs', mode: '100644' },
];

// files that used to be in the public repo and are gone now (old command name)
const REMOVED = ['rcmd.mjs'];

const API = 'https://api.github.com';

if (!TOKEN) {
  console.error('missing GITHUB_ACCESS_TOKEN');
  process.exit(1);
}

async function gh(method, pathname, body) {
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'rsh-publisher',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* ignore */ }
  return { status: res.status, ok: res.ok, json };
}

async function ensureRepo() {
  const existing = await gh('GET', `/repos/${OWNER}/${REPO}`);
  if (existing.ok) {
    if (existing.json.private) {
      await gh('PATCH', `/repos/${OWNER}/${REPO}`, { private: false });
    }
    console.log(`repo: ${OWNER}/${REPO} (exists)`);
    return existing.json;
  }
  const created = await gh('POST', '/user/repos', {
    name: REPO,
    description: 'rcmd - Termux client for a remote PowerShell over a Cloudflare tunnel (wss://rsh.proksycloud.stream)',
    homepage: 'https://rsh.proksycloud.stream',
    private: false,
    has_issues: false,
    has_wiki: false,
    has_projects: false,
    auto_init: false,
  });
  if (!created.ok) throw new Error(`create repo failed: ${created.status} ${JSON.stringify(created.json)}`);
  console.log(`repo: ${OWNER}/${REPO} (created)`)
  return created.json;
}

async function main() {
  const repo = await ensureRepo();

  // Contents API: works on an empty repo too (needs the blob sha to overwrite)
  const message = `rcmd client for Termux (${new Date().toISOString().slice(0, 10)})`;
  let changed = 0;
  let headSha = '';

  for (const file of FILES) {
    const full = path.join(CLIENT_DIR, file.from);
    const content = fs.readFileSync(full, 'utf8');
    const b64 = Buffer.from(content, 'utf8').toString('base64');
    const existing = await gh('GET', `/repos/${OWNER}/${REPO}/contents/${file.to}?ref=${BRANCH}`);
    const sha = existing.ok ? existing.json.sha : undefined;
    if (existing.ok) {
      const current = Buffer.from(existing.json.content || '', 'base64').toString('utf8');
      if (current === content) {
        headSha = existing.json.sha;
        console.log(`  ${file.to.padEnd(12)} unchanged`);
        continue;
      }
    }
    const body = { message, content: b64, branch: BRANCH };
    if (sha) body.sha = sha;
    const put = await gh('PUT', `/repos/${OWNER}/${REPO}/contents/${file.to}`, body);
    if (!put.ok) throw new Error(`put ${file.to} failed: ${put.status} ${JSON.stringify(put.json)}`);
    changed += 1;
    console.log(`  ${file.to.padEnd(12)} ${sha ? 'updated' : 'created'}  ${String(content.length).padStart(6)} B`);
  }

  for (const gone of REMOVED) {
    const existing = await gh('GET', `/repos/${OWNER}/${REPO}/contents/${gone}?ref=${BRANCH}`);
    if (existing.ok) {
      const del = await gh('DELETE', `/repos/${OWNER}/${REPO}/contents/${gone}`, {
        message: `remove ${gone} (renamed to rsh)`,
        sha: existing.json.sha,
        branch: BRANCH,
      });
      if (!del.ok) throw new Error(`delete ${gone} failed: ${del.status} ${JSON.stringify(del.json)}`);
      console.log(`  ${gone.padEnd(12)} removed`);
      changed += 1;
    }
  }

  console.log(`\nrepo:   https://github.com/${OWNER}/${REPO} (public: ${!repo.private}, branch ${repo.default_branch || BRANCH})`);
  console.log(`files:  ${changed} changed this run`);
  console.log(`clone:  git clone https://github.com/${OWNER}/${REPO} ~/${REPO}`);
}

main().catch((err) => {
  console.error('publish failed:', err.message);
  process.exit(1);
});
