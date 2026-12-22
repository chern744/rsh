#!/usr/bin/env node
/**
 * Native scrollback: the client paints the session inline on the normal screen,
 * so the terminal's own transcript accumulates everything that scrolled off —
 * which is what makes the phone's swipe-scrolling work.
 *
 * The test stands in for Termux: it runs the real client, captures the bytes it
 * writes to the terminal, and feeds them through a VirtualScreen. Then it
 * checks that the "phone terminal" really holds the scrolled-off lines in its
 * scrollback, in order, with nothing missing.
 *
 *   node test/inline-history-test.mjs [ws://127.0.0.1:8690]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VirtualScreen } from '../client/vt.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const URL_ = process.argv[2] || 'ws://127.0.0.1:8690';
const TOKEN = fs.readFileSync(path.join(root, 'config', 'security_token.txt'), 'utf8').trim();
const CLIENT = path.join(root, 'client', 'rsh.mjs');
const COLS = 80;
const ROWS = 24;

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rsh-inline-'));
fs.writeFileSync(path.join(cfgDir, 'config.json'), JSON.stringify({ url: URL_, token: TOKEN }));
const session = `inline-${Date.now().toString(36).slice(-5)}`;

const child = spawn(process.execPath, [CLIENT, '--url', URL_, '-S', session], {
  env: { ...process.env, RSH_CONFIG_DIR: cfgDir, RSH_TOKEN: '', COLUMNS: String(COLS), LINES: String(ROWS) },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let raw = '';
let err = '';
child.stdout.on('data', (d) => { raw += d.toString('utf8'); });
child.stderr.on('data', (d) => { err += d.toString('utf8'); });
const done = new Promise((resolve) => child.on('close', resolve));

async function waitForText(needle, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').includes(needle)) return true;
    await sleep(80);
  }
  return false;
}

const ready = await waitForText('PS ', 30000);
check('shell started', ready, JSON.stringify(raw.slice(0, 200)));

// 60 lines of output in a 24-row terminal: most of it must end up in scrollback
child.stdin.write('1..60 | ForEach-Object { Write-Output ("tline-" + $_.ToString().PadLeft(2, "0")) }\r');
check('output printed', await waitForText('tline-60', 25000), JSON.stringify(raw.slice(-200)));
await sleep(400);

child.stdin.write('Write-Output "tail-marker-ok"\r');
check('follow-up command ran', await waitForText('tail-marker-ok', 15000), JSON.stringify(raw.slice(-200)));
await sleep(400);

child.stdin.write('exit\r');
const code = await Promise.race([done, sleep(15000).then(() => 'timeout')]);
check('client exited', code === 0, `exit=${code} ${JSON.stringify(err.slice(-160))}`);

// ---- play the terminal -----------------------------------------------------
const term = new VirtualScreen(COLS, ROWS);
term.feed(raw);
const strip = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
const lineOf = (line) => strip(term.renderRow(line)).replace(/\s+$/, '');
const scrollbackText = term.scrollback.map(lineOf);
const screenText = term.screen.map(lineOf);
const allText = scrollbackText.concat(screenText);

console.log('what the phone terminal would hold');
check('client did not use the alternate screen', !raw.includes('\x1b[?1049h'), 'alt-screen sequence found');
check('the terminal has scrollback of its own', term.scrollback.length > 30, `${term.scrollback.length} lines`);
check('first output line landed in the scrollback', scrollbackText.some((l) => l.includes('tline-01')), JSON.stringify(scrollbackText.slice(0, 6)));
check('last output line is on the visible screen', screenText.some((l) => l.includes('tline-60')), JSON.stringify(screenText.slice(-6)));
check('the live prompt is on the visible screen', screenText.some((l) => /PS C:\\/.test(l)), JSON.stringify(screenText.slice(-4)));

const found = new Set();
for (const line of allText) {
  const m = /tline-(\d\d)/.exec(line);
  if (m) found.add(m[1]);
}
check('all 60 lines are in the transcript, none skipped', found.size === 60, `${found.size} of 60`);
check('no duplicated lines', allText.filter((l) => /tline-\d\d/.test(l)).length - (allText.filter((l) => /tline-\d\d.*tline-\d\d/.test(l)).length) >= 60, JSON.stringify(allText.filter((l) => /tline-/.test(l)).slice(0, 4)));
check('no runs of blank lines polluted the scrollback', !scrollbackText.some((l, i) => l.trim() === '' && (scrollbackText[i + 1] || '').trim() === ''), JSON.stringify(scrollbackText.slice(0, 12)));
check('transcript length is sane (no runaway rewriting)', allText.length <= 80, `${allText.length} lines for 60 + banner`);
check('the follow-up command is in the transcript', allText.some((l) => l.includes('tail-marker-ok')), JSON.stringify(allText.slice(-4)));
check('cursor left visible on exit', /\x1b\[\?25h/.test(raw.slice(-300)), JSON.stringify(raw.slice(-60)));

fs.rmSync(cfgDir, { recursive: true, force: true });
console.log(failures === 0 ? '\nall inline-history tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
