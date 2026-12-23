#!/usr/bin/env node
// Compatibility shim: the client lives in client/rsh.mjs.
// It keeps `rsh` installs made from the old client-only repo layout working
// after `git pull` (their wrapper runs `node <clone>/rsh.mjs`).
// New installs:  bash install.sh   -> wrapper runs client/rsh.mjs directly.
import './client/rsh.mjs';
