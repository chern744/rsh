#!/usr/bin/env node
/**
 * Create (or rotate) the security token that guards remote access to this
 * laptop. Writes config/security_token.txt (mode 600) and never prints it to
 * the log files. Run:  npm run token
 *
 * The token is what you type into `rsh --login` on your phone. Losing it means
 * generating a new one here and running `rsh --login` again on the phone.
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FILE = process.env.RSH_TOKEN_FILE || path.join(ROOT, 'config', 'security_token.txt');

function makeToken(length) {
  // 29 unambiguous characters, uniform draws -> ~4.86 bits per character.
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}

const token = makeToken(24); // ~116 bits

fs.mkdirSync(path.dirname(FILE), { recursive: true });
const existed = fs.existsSync(FILE);
fs.writeFileSync(FILE, token + '\n', { mode: 0o600 });
try { fs.chmodSync(FILE, 0o600); } catch { /* windows */ }

console.log(`${existed ? 'Rotated' : 'Created'} security token -> ${FILE}`);
console.log(`Token (use it with:  rsh --login   on the phone): ${token}`);
console.log('Restart the bridge so it picks up the new token.');
