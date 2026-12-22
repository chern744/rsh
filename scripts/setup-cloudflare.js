#!/usr/bin/env node
/**
 * Idempotent Cloudflare setup for the remote shell:
 *
 *   1. CNAME  rsh.proksycloud.stream  ->  <tunnel>.cfargotunnel.com  (proxied)
 *   2. tunnel ingress rule: rsh.proksycloud.stream -> http://127.0.0.1:8690
 *      (existing hostnames on that tunnel are left untouched)
 *
 * Needs CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID in the environment
 * (never printed). Run:  npm run setup
 */
'use strict';

const API = process.env.CLOUDFLARE_API_BASE || 'https://api.cloudflare.com/client/v4';
const TOKEN = process.env.CLOUDFLARE_API_TOKEN || '';
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID || '';

const HOSTNAME = process.env.RSH_HOSTNAME || 'rsh.proksycloud.stream';
const ORIGIN = process.env.RSH_ORIGIN || 'http://127.0.0.1:8690';
const TUNNEL_NAME = process.env.RSH_TUNNEL_NAME || 'rcmd';

if (!TOKEN || !ACCOUNT) {
  console.error('missing CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID');
  process.exit(1);
}

async function cf(method, pathname, body) {
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) {
    const detail = (json.errors || []).map((e) => e.message || JSON.stringify(e)).join('; ');
    throw new Error(`${method} ${pathname} -> HTTP ${res.status} ${detail}`);
  }
  return json.result;
}

async function main() {
  const parent = HOSTNAME.split('.').slice(1).join('.');
  const recordName = HOSTNAME.split('.')[0];

  // --- find tunnel ---------------------------------------------------------
  const tunnels = await cf('GET', `/accounts/${ACCOUNT}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(TUNNEL_NAME)}`);
  const tunnel = tunnels.find((t) => t.name === TUNNEL_NAME);
  if (!tunnel) throw new Error(`tunnel "${TUNNEL_NAME}" not found in account`);
  console.log(`tunnel:  ${tunnel.name} ${tunnel.id}`);

  // --- tunnel ingress ------------------------------------------------------
  const current = (await cf('GET', `/accounts/${ACCOUNT}/cfd_tunnel/${tunnel.id}/configurations`)).config || {};
  const ingress = Array.isArray(current.ingress) ? [...current.ingress] : [];
  const withoutCatchAll = ingress.filter((rule) => rule.hostname);
  const catchAll = ingress.find((rule) => !rule.hostname) || { service: 'http_status:404' };
  const existing = withoutCatchAll.find((rule) => rule.hostname === HOSTNAME);
  if (existing && existing.service === ORIGIN) {
    console.log(`ingress: ${HOSTNAME} -> ${ORIGIN} (already set)`);
  } else {
    const rules = withoutCatchAll.filter((rule) => rule.hostname !== HOSTNAME);
    rules.push({ hostname: HOSTNAME, service: ORIGIN });
    rules.push(catchAll);
    await cf('PUT', `/accounts/${ACCOUNT}/cfd_tunnel/${tunnel.id}/configurations`, {
      config: { ...current, ingress: rules },
    });
    console.log(`ingress: ${HOSTNAME} -> ${ORIGIN} (${existing ? 'updated' : 'added'})`);
  }
  const finalCfg = (await cf('GET', `/accounts/${ACCOUNT}/cfd_tunnel/${tunnel.id}/configurations`)).config;
  console.log('ingress now:', JSON.stringify(finalCfg.ingress));

  // --- DNS -----------------------------------------------------------------
  const zones = await cf('GET', `/zones?name=${encodeURIComponent(parent)}`);
  const zone = zones.find((z) => z.name === parent);
  if (!zone) throw new Error(`zone ${parent} not found on this account`);

  const target = `${tunnel.id}.cfargotunnel.com`;
  const records = await cf('GET', `/zones/${zone.id}/dns_records?type=CNAME&name=${encodeURIComponent(HOSTNAME)}`);
  const record = records.find((r) => r.name === HOSTNAME);

  if (record && record.content === target && record.proxied) {
    console.log(`dns:     ${HOSTNAME} CNAME ${target} (already set)`);
  } else if (record) {
    await cf('PUT', `/zones/${zone.id}/dns_records/${record.id}`, {
      type: 'CNAME', name: HOSTNAME, content: target, proxied: true, ttl: 1,
    });
    console.log(`dns:     ${HOSTNAME} CNAME ${target} (updated)`);
  } else {
    const created = await cf('POST', `/zones/${zone.id}/dns_records`, {
      type: 'CNAME', name: HOSTNAME, content: target, proxied: true, ttl: 1, comment: 'rsh remote shell bridge',
    });
    console.log(`dns:     ${HOSTNAME} CNAME ${target} (created ${created.id})`);
  }

  // make sure the zone-level setting that allows the tunnel CNAME exists
  console.log(`\nready: wss://${HOSTNAME} -> ${ORIGIN} (tunnel ${tunnel.name})`);
}

main().catch((err) => {
  console.error('setup failed:', err.message);
  process.exit(1);
});
