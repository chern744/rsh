#!/usr/bin/env node
/**
 * Fetch the Cloudflare tunnel token for the rsh tunnel and store it in
 * config/tunnel-token.txt (mode 600, never printed, never committed).
 *
 * Uses CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID from the environment.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const API = process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4';
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || '';
const TUNNEL_NAME = process.env.RSH_TUNNEL_NAME || 'rcmd';
const ROOT = path.resolve(__dirname, '..');
const OUT = process.env.RSH_TUNNEL_TOKEN_FILE || path.join(ROOT, 'config', 'tunnel-token.txt');

async function cf(method, pathname) {
  const res = await fetch(`${API}${pathname}`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    throw new Error(`${pathname} -> HTTP ${res.status}`);
  }
  return json.result;
}

async function main() {
  if (!TOKEN || !ACCOUNT) throw new Error('missing CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  const tunnels = await cf('GET', `/accounts/${ACCOUNT}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(TUNNEL_NAME)}`);
  const tunnel = tunnels.find((t) => t.name === TUNNEL_NAME);
  if (!tunnel) throw new Error(`tunnel ${TUNNEL_NAME} not found`);
  const token = await cf('GET', `/accounts/${ACCOUNT}/cfd_tunnel/${tunnel.id}/token`);
  const value = typeof token === 'string' ? token : (token && token.token) || '';
  if (!value) throw new Error('empty tunnel token');
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, value + '\n', { mode: 0o600 });
  try { fs.chmodSync(OUT, 0o600); } catch { /* windows */ }
  console.log(`tunnel token for "${tunnel.name}" written to ${OUT}`);
}

main().catch((err) => {
  console.error('fetch-tunnel-token failed:', err.message);
  process.exit(1);
});
