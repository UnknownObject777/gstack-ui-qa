import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { showCallouts } from './callouts.mjs';

const boxes = [{ selector: '#target', label: '<b>F01</b>' }, { selector: '#missing', label: 'F02' }];

test('annotate captures only the viewport and clears overlays even on failure', {
  skip: process.platform === 'win32' && 'POSIX executable fixture',
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'browse');
  const run = path.join(dir, 'runs', 'demo');
  fs.mkdirSync(run, { recursive: true });
  const arm = value => fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ arm: value }));
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const [cmd, arg, out] = process.argv.slice(2);
if (cmd === 'js' && arg.endsWith('?.clear()')) fs.appendFileSync(__dirname + '/clear', 'x');
else if (cmd === 'js') console.log(JSON.stringify({ matched: 1, unmatched: ['#missing'] }));
else if (cmd === 'screenshot' && arg === '--viewport') {
  fs.writeFileSync(out, 'fixture');
  if (process.env.FAIL_SHOT) process.exit(1);
} else process.exit(2);
`, { mode: 0o700 });
  const driver = fileURLToPath(new URL('./qa-driver.mjs', import.meta.url));
  const invoke = (name, fail = '') => spawnSync(process.execPath, [
    driver, 'annotate', '--run', 'demo', '--boxes', JSON.stringify(boxes), '--out', name,
  ], { encoding: 'utf8', env: { ...process.env, QA_DATA_DIR: dir, GSTACK_BROWSE_BIN: bin, FAIL_SHOT: fail } });
  arm('dom_only');
  assert.match(invoke('shot.png').stderr, /disabled/);
  arm('hybrid');
  assert.match(invoke('../escape.png').stderr, /filename/);
  const result = invoke('shot.png');
  assert.equal(result.status, 0, result.stderr);
  const shot = path.join(run, 'shot.png');
  assert.deepEqual(JSON.parse(result.stdout), { screenshot_path: shot, matched: 1, unmatched: ['#missing'] });
  assert.equal(fs.readFileSync(shot, 'utf8'), 'fixture');
  arm('vision_only');
  assert.notEqual(invoke('failed.png', '1').status, 0);
  assert.deepEqual(fs.readdirSync(run).sort(), ['shot.png', 'state.json']);
  assert.equal(fs.readFileSync(path.join(dir, 'clear'), 'utf8'), 'xx');
});

test('callouts align after smooth scrolling and restore the page', t => {
  const html = `<!doctype html><style>html{scroll-behavior:smooth}body{height:6000px}</style>
    <button id="target" style="position:absolute;top:3100px;left:100px">Test</button>
    <script>
      const original = window.requestAnimationFrame;
      const result = (${showCallouts})('qaTest', ${JSON.stringify(boxes)}, '#ff3b30', true);
      const layer = document.body.lastElementChild;
      const box = layer.firstElementChild;
      const rect = document.querySelector('#target').getBoundingClientRect();
      const bounds = box.getBoundingClientRect();
      const aligned = ['top','left','width','height'].every(k => Math.abs(rect[k] - bounds[k]) < 1);
      const valid = scrollY > 0 && aligned && result.matched === 1 && result.unmatched[0] === '#missing'
        && box.textContent === '<b>F01</b>' && getComputedStyle(box).pointerEvents === 'none'
        && window.requestAnimationFrame !== original;
      window.qaTest.clear();
      const clean = !layer.isConnected && !window.qaTest && original === window.requestAnimationFrame
        && getComputedStyle(document.documentElement).scrollBehavior === 'smooth';
      document.body.textContent = valid && clean ? 'PASS' : 'FAIL';
    </script>`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-callouts-test-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const result = spawnSync(process.env.CHROME_BIN || 'google-chrome', [
    '--headless', '--disable-gpu', '--no-first-run', '--user-data-dir=' + profile,
    '--disable-background-networking', '--dump-dom', 'data:text/html,' + encodeURIComponent(html),
  ], { encoding: 'utf8', timeout: 20000 });
  if (result.error?.code === 'ENOENT') return t.skip('Set CHROME_BIN to run this browser test');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /<body[^>]*>PASS/);
});

test('annotate reads boxes from a file or stdin, and rejects bad input', {
  skip: process.platform === 'win32' && 'POSIX executable fixture',
}, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'browse');
  const run = path.join(dir, 'runs', 'demo');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ arm: 'hybrid' }));
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
const [cmd, arg, out] = process.argv.slice(2);
if (cmd === 'js' && arg.endsWith('?.clear()')) {}
else if (cmd === 'js') console.log(JSON.stringify({ matched: 1, unmatched: [] }));
else if (cmd === 'screenshot' && arg === '--viewport') fs.writeFileSync(out, 'fixture');
else process.exit(2);
`, { mode: 0o700 });
  const driver = fileURLToPath(new URL('./qa-driver.mjs', import.meta.url));
  const invoke = (args, input) => spawnSync(process.execPath,
    [driver, 'annotate', '--run', 'demo', ...args],
    { encoding: 'utf8', input, env: { ...process.env, QA_DATA_DIR: dir, GSTACK_BROWSE_BIN: bin } });

  const both = invoke(['--boxes', '[]', '--boxes-file', 'boxes.json']);
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /Usage: annotate/);
  const neither = invoke([]);
  assert.notEqual(neither.status, 0);
  assert.match(neither.stderr, /Usage: annotate/);

  const missing = invoke(['--boxes-file', path.join(dir, 'nope.json')]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /Cannot read boxes file/);

  const badFile = path.join(dir, 'bad.json');
  fs.writeFileSync(badFile, 'not json');
  const malformed = invoke(['--boxes-file', badFile]);
  assert.notEqual(malformed.status, 0);
  assert.match(malformed.stderr, /Invalid JSON in --boxes-file/);
  assert.deepEqual(fs.readdirSync(run).sort(), ['state.json']);

  const goodFile = path.join(dir, 'boxes.json');
  fs.writeFileSync(goodFile, JSON.stringify([{ selector: '#target', label: 'F01' }]));
  const fromFile = invoke(['--boxes-file', goodFile, '--out', 'file.png']);
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.equal(fs.readFileSync(path.join(run, 'file.png'), 'utf8'), 'fixture');

  const fromStdin = invoke(['--boxes-file', '-', '--out', 'stdin.png'],
    JSON.stringify([{ selector: '#target', label: 'F01' }]));
  assert.equal(fromStdin.status, 0, fromStdin.stderr);
  assert.equal(fs.readFileSync(path.join(run, 'stdin.png'), 'utf8'), 'fixture');
});
