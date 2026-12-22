#!/usr/bin/env node
/**
 * Unit tests for client/vt.mjs (the screen model behind `rsh` scrolling).
 *
 *   node test/vt-test.mjs
 */
import { VirtualScreen } from '../client/vt.mjs';

let failures = 0;
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ok   ${name}`);
  else { failures += 1; console.log(`  FAIL ${name} ${detail}`); }
};

const plain = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
const lineText = (vt, r) => plain(vt.renderRow(vt.screen[r])).replace(/\s+$/, '');
const bufferText = (vt) => vt.scrollback.concat(vt.screen).map((l) => lineText({ renderRow: (x) => vt.renderRow(x) }, 0)).join('\n');

console.log('text, wrapping, scrolling');
{
  const vt = new VirtualScreen(80, 10);
  vt.feed('one\r\ntwo\r\nthree');
  check('lines land where they should', lineText(vt, 0) === 'one' && lineText(vt, 1) === 'two' && lineText(vt, 2) === 'three', JSON.stringify([lineText(vt, 0), lineText(vt, 1), lineText(vt, 2)]));
  check('cursor is after the text', vt.row === 2 && vt.col === 5, `${vt.row},${vt.col}`);

  let payload = '';
  for (let i = 1; i <= 30; i += 1) payload += `line-${String(i).padStart(2, '0')}\r\n`;
  vt.feed(payload);
  check('scrolled lines go to scrollback', vt.scrollback.length === 23, String(vt.scrollback.length));
  check('scrollback starts with the very first line', plain(vt.renderRow(vt.scrollback[0])).trim() === 'one', JSON.stringify(plain(vt.renderRow(vt.scrollback[0]))));
  check('then the lines that scrolled off', plain(vt.renderRow(vt.scrollback[2])).includes('line-01')
    && plain(vt.renderRow(vt.scrollback[3])).trim() === 'line-02', JSON.stringify([plain(vt.renderRow(vt.scrollback[2])), plain(vt.renderRow(vt.scrollback[3]))]));
  check('screen holds the newest lines', lineText(vt, 8) === 'line-30' || lineText(vt, 7) === 'line-30', JSON.stringify([lineText(vt, 7), lineText(vt, 8), lineText(vt, 9)]));

  const vt2 = new VirtualScreen(20, 5);
  vt2.feed('x'.repeat(45));
  check('long lines wrap', lineText(vt2, 0) === 'x'.repeat(20) && lineText(vt2, 1) === 'x'.repeat(20) && lineText(vt2, 2) === 'x'.repeat(5), JSON.stringify([lineText(vt2, 0), lineText(vt2, 1), lineText(vt2, 2)]));

  const vt3 = new VirtualScreen(20, 5);
  vt3.feed('abcdef\rXY');
  check('carriage return overwrites', lineText(vt3, 0) === 'XYcdef', lineText(vt3, 0));
  vt3.feed('\b\b!');                     // cursor was at column 2 after "XY"
  check('backspace moves left', lineText(vt3, 0) === '!Ycdef', lineText(vt3, 0));
}

console.log('cursor addressing (what ConPTY uses)');
{
  const vt = new VirtualScreen(40, 10);
  vt.feed('\x1b[5;3Hhello');
  check('CUP places the cursor', lineText(vt, 4) === '  hello', JSON.stringify(lineText(vt, 4)));
  vt.feed('\x1b[1;1Htop');
  check('CUP row 1', lineText(vt, 0) === 'top', lineText(vt, 0));
  vt.feed('\x1b[2J\x1b[H');
  check('erase display clears the screen', lineText(vt, 4) === '' && lineText(vt, 0) === '', JSON.stringify([lineText(vt, 0), lineText(vt, 4)]));
  check('erase display keeps scrollback', vt.scrollback.length === 0);

  const vt2 = new VirtualScreen(40, 10);
  vt2.feed('12345\x1b[3DXY');       // cursor back 3 then overwrite
  check('cursor back', lineText(vt2, 0) === '12XY5', lineText(vt2, 0));
  vt2.feed('\x1b[2K');               // erase whole line
  check('erase line', lineText(vt2, 0) === '', lineText(vt2, 0));
  vt2.feed('\x1b[1;1Habcdef\x1b[1;4H\x1b[K');
  check('erase to end of line', lineText(vt2, 0) === 'abc', lineText(vt2, 0));
}

console.log('colours');
{
  const vt = new VirtualScreen(40, 5);
  vt.feed('\x1b[93mhi\x1b[0m there');
  const rendered = vt.renderRow(vt.screen[0]);
  check('SGR is kept per cell', rendered.includes('\x1b[93m') && rendered.includes('hi') && rendered.includes(' there'), JSON.stringify(rendered));
  vt.feed('\r\n\x1b[32mgreen\x1b[39m plain');
  check('colour reset to default', plain(vt.renderRow(vt.screen[1])).startsWith('green plain'), JSON.stringify(plain(vt.renderRow(vt.screen[1]))));
  vt.feed('\r\n\x1b[1;4;31;47mX\x1b[0m');
  const r2 = vt.renderRow(vt.screen[2]);
  check('combined attributes', /\[0m\x1b\[1;4;31;47mX/.test(r2), JSON.stringify(r2));
  vt.feed('\r\n\x1b[38;5;196mfg256\x1b[0m \x1b[38;2;1;2;3mrgb\x1b[0m');
  const r3 = vt.renderRow(vt.screen[3]);
  check('256-colour and truecolour survive', r3.includes('38;5;196') && r3.includes('38;2;1;2;3'), JSON.stringify(r3));
}

console.log('wide and combining characters');
{
  const vt = new VirtualScreen(20, 5);
  vt.feed('中文ok');
  check('wide chars take two cells', lineText(vt, 0) === '中文ok' && vt.col === 6, `${JSON.stringify(lineText(vt, 0))} col=${vt.col}`);
  check('rendered width matches', plain(vt.renderRow(vt.screen[0])) === '中文ok', JSON.stringify(plain(vt.renderRow(vt.screen[0]))));
  const vt2 = new VirtualScreen(20, 5);
  vt2.feed('e\u0301x');
  check('combining mark attaches to the previous cell', lineText(vt2, 0) === 'e\u0301x', JSON.stringify(lineText(vt2, 0)));
}

console.log('scroll regions (full-screen apps)');
{
  const vt = new VirtualScreen(30, 8);
  vt.feed('header\r\n');
  vt.feed('\x1b[3;6r');                     // region rows 3..6, cursor home
  vt.feed('\x1b[6;1H');
  vt.feed('a\r\nb\r\nc\r\nd\r\n');
  check('scrolling inside a region does not pollute scrollback', vt.scrollback.length === 0, String(vt.scrollback.length));
  check('the area above the region is untouched', lineText(vt, 0) === 'header', lineText(vt, 0));
  vt.feed('\x1b[r');                        // back to the whole screen
  vt.feed('\x1b[8;1H');
  let payload = '';
  for (let i = 0; i < 12; i += 1) payload += `row-${i}\r\n`;
  vt.feed(payload);
  check('after resetting the region, scrolling goes to scrollback again', vt.scrollback.length > 0, String(vt.scrollback.length));
}

console.log('renderLive / renderScroll');
{
  const vt = new VirtualScreen(40, 6);
  vt.feed('\x1b[?25l\x1b[2;3Habc');
  const live = vt.renderLive();
  check('live render clears and draws', live.startsWith('\x1b[0m\x1b[H\x1b[2J') && live.includes('abc'), JSON.stringify(live.slice(0, 80)));
  check('live render hides the cursor when the console does', live.includes('\x1b[?25l'), JSON.stringify(live.slice(-20)));
  check('live render places the cursor', /\x1b\[2;6H/.test(live), JSON.stringify(live.slice(-30)));

  let payload = '';
  for (let i = 1; i <= 20; i += 1) payload += `row-${String(i).padStart(2, '0')}\r\n`;
  vt.feed(payload);
  const total = vt.totalLines();
  check('total lines = scrollback + screen', total === vt.scrollback.length + vt.screen.length, `${total}`);

  const top = vt.renderScroll(vt.maxScrollOffset(5), 6, 40);
  check('scrolling to the top shows the oldest line', plain(top.text).includes('row-01'), JSON.stringify(plain(top.text).slice(0, 120)));
  check('status line shows the position', /rsh scroll/.test(plain(top.text)) && /of \d+/.test(plain(top.text)), JSON.stringify(plain(top.text).slice(-90)));
  check('view keeps the last row for the status line', top.text.includes('\x1b[6;1H\x1b[0m\x1b[7m'), JSON.stringify(top.text.slice(-120)));

  const mid = vt.renderScroll(3, 6, 40);
  check('mid scroll window is consistent', mid.offset === 3 && mid.end === total - 3, `${mid.offset} ${mid.end} ${total}`);
  check('scroll offset is clamped', vt.renderScroll(99999, 6, 40).offset === vt.maxScrollOffset(5), String(vt.renderScroll(99999, 6, 40).offset));
  check('live offset 0 is allowed', vt.renderScroll(0, 6, 40).offset === 0);
}

console.log('resize, scrollback limit, robustness');
{
  const vt = new VirtualScreen(40, 10);
  vt.feed('keep-me\r\nsecond');
  vt.resize(60, 12);
  check('resize keeps the text', lineText(vt, 0) === 'keep-me' && lineText(vt, 1) === 'second', JSON.stringify([lineText(vt, 0), lineText(vt, 1)]));

  const small = new VirtualScreen(30, 6, { scrollbackMax: 10 });
  let payload = '';
  for (let i = 0; i < 60; i += 1) payload += `n${i}\r\n`;
  small.feed(payload);
  check('scrollback is capped', small.scrollback.length === 10, String(small.scrollback.length));

  const vt2 = new VirtualScreen(30, 6);
  vt2.feed('\x1b]0;window title\x07\x1b[?1004h\x1b[?2004h\x1b(B\x1bP>|xterm\x1b\\text-after');
  check('OSC/DCS/private modes are skipped, text survives', lineText(vt2, 0) === 'text-after', JSON.stringify(lineText(vt2, 0)));
  vt2.feed('\xff\xfe\u0000');
  check('invalid bytes do not throw', true);

  // multi-byte characters split across feed() calls (they arrive that way)
  const vt3 = new VirtualScreen(30, 6);
  const bytes = Buffer.from('中文', 'utf8');
  vt3.feed(bytes.subarray(0, 2));
  vt3.feed(bytes.subarray(2));
  check('UTF-8 split across chunks is reassembled', lineText(vt3, 0) === '中文', JSON.stringify(lineText(vt3, 0)));
}

console.log(failures === 0 ? '\nall vt tests passed' : `\n${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
