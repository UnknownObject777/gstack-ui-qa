import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  collectViewportLabels, filterHttpErrorLines, httpStatusFromNetworkLine, inferLocatorType, parseCliArgs,
} from './qa-driver.mjs';

test('parseCliArgs separates repeated args, switches, values and everything after --', () => {
  const args = parseCliArgs([
    'click', '--run', 'sample', '--quiet', '--arg', 'one two', '--arg', '--literal',
    '--json', '--', '--arg', 'three', '--quiet', 'last',
  ]);
  assert.deepEqual(args, {
    flags: { run: 'sample', quiet: true, json: true },
    positional: ['click', '--arg', 'three', '--quiet', 'last'],
    multiArgs: ['one two', '--literal'],
  });
});

test('inferLocatorType classifies the first target, with goto taking precedence', () => {
  for (const [action, args, expected] of [
    ['goto', ['/docs'], 'url'],
    ['click', ['@e12'], 'ax_ref'],
    ['click', ['@c0'], 'ax_ref'],
    ['click', ['10  42'], 'coord'],
    ['fill', ['#name', '@e12'], 'css'],
    ['click', ['@e12suffix'], 'css'],
    ['reload', [], 'none'],
  ]) {
    assert.equal(inferLocatorType(action, args), expected, `${action} ${args.join(' ')}`);
  }
});

function statsFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa stats-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'telemetry.jsonl');
  const driver = fileURLToPath(new URL('./qa-driver.mjs', import.meta.url));
  const now = Date.now();
  const lines = [];
  function add(run_id, event, fields) {
    lines.push(JSON.stringify({ run_id, event, ...fields }));
  }
  function start(id, arm, media_resolution, daysAgo = 0) {
    add(id, 'run_start', { arm, media_resolution, ts: new Date(now - daysAgo * 86400000).toISOString() });
  }
  function stats(...args) {
    fs.writeFileSync(file, lines.join('\n'));
    return JSON.parse(execFileSync(process.execPath, [driver, 'stats', '--json', ...args], {
      encoding: 'utf8', env: { ...process.env, QA_DATA_DIR: dir },
    }));
  }
  return { add, start, stats, file, lines };
}

test('stats skips malformed lines and uses the latest labels and token counts per run', (t) => {
  const { start, add, stats, lines } = statsFixture(t);
  start('a', 'hybrid', 'high');
  add('a', 'step', { action_ok: true, axtree_pruned_chars: 100, screenshot_tiles: 2 });
  lines.push('{broken json', '', '{}');
  add('a', 'step', { action_ok: false });
  add('a', 'finding', { finding_id: 'F01' });
  add('a', 'feedback', { finding_id: 'F01', verdict: 'fp' });
  add('a', 'feedback', { finding_id: 'F01', verdict: 'tp' });
  add('a', 'finding', { finding_id: 'F02' });
  add('a', 'feedback', { finding_id: 'F02', verdict: 'fp' });
  add('a', 'feedback', { finding_id: 'F02', verdict: 'tp' });
  add('a', 'feedback', { verdict: 'fn' });
  add('a', 'llm_usage', { input_tokens: 999 });
  add('a', 'llm_usage', { input_tokens: 60, cache_read_tokens: 20, output_tokens: 15, ttft_image_ratio: 0.2 });
  add('a', 'run_end', { wall_ms: 1500 });

  start('b', 'hybrid', 'high');
  add('b', 'step', { action_ok: true, screenshot_taken: true });
  add('b', 'finding', { finding_id: 'F01' });
  add('b', 'feedback', { finding_id: 'F01', verdict: 'tp' });
  add('b', 'feedback', { finding_id: 'F01', verdict: 'fp' });
  add('b', 'llm_usage', { input_tokens: 40, cache_read_tokens: 30, output_tokens: 5, ttft_image_ratio: 0.5 });
  add('b', 'run_end', { wall_ms: 2500 });

  assert.deepEqual(stats().rows, [{
    arm_res: 'hybrid (high)', runs: 2, avg_steps: 1.5, action_ok_pct: 66.7, avg_wall_s: 2,
    avg_ax_chars: 50, avg_shots: 1.5, avg_uncached_in: 50, cache_hit_pct: 33.3, avg_out: 10,
    img_ttft_ratio: 0.35, findings: 3, tp: 2, fp: 1, fn: 1, precision_pct: 66.7, tokens_per_tp: 60,
  }]);
});

test('stats distinguishes zero precision from missing feedback or token data', (t) => {
  const { start, add, stats } = statsFixture(t);
  start('c', 'hybrid', 'low');
  add('c', 'finding', { finding_id: 'F01' });
  add('c', 'feedback', { finding_id: 'F01', verdict: 'fp' });
  add('c', 'llm_usage', { input_tokens: 20 });
  start('empty', 'dom_only', 'high');
  const rows = stats().rows;
  const zeroTp = rows.find(row => row.arm_res === 'hybrid (low)');
  assert.equal(zeroTp.precision_pct, 0);
  assert.equal(zeroTp.tokens_per_tp, null);
  const empty = rows.find(row => row.arm_res === 'dom_only (high)');
  assert.equal(empty.findings, 0);
  assert.equal(empty.action_ok_pct, 100);
  assert.equal(empty.precision_pct, null);
  assert.equal(empty.cache_hit_pct, null);
  assert.equal(empty.tokens_per_tp, null);
});

test('stats buckets by arm and resolution and applies --days and --arm to JSON output', (t) => {
  const { start, stats, file } = statsFixture(t);
  start('high', 'hybrid', 'high');
  start('low', 'hybrid', 'low');
  start('dom', 'dom_only', 'high');
  start('old', 'hybrid', 'high', 7);
  const result = stats('--days', '1');
  assert.equal(result.days, 1);
  assert.equal(result.telemetry_file, file);
  assert.deepEqual(result.rows.map(row => [row.arm_res, row.runs]).sort(), [
    ['dom_only (high)', 1], ['hybrid (high)', 1], ['hybrid (low)', 1],
  ]);
  const filtered = stats('--arm', 'hybrid');
  assert.equal(filtered.days, 30);
  assert.deepEqual(filtered.rows.map(row => [row.arm_res, row.runs]).sort(), [
    ['hybrid (high)', 2], ['hybrid (low)', 1],
  ]);
});

test('font filenames containing 400/500 with a 200 status are not HTTP errors', () => {
  const lines = [
    'GET http://localhost:3000/fonts/puhuiti-400.woff2 -> 200',
    'GET http://localhost:3000/fonts/puhuiti-500.woff2 -> 200',
  ];
  assert.equal(httpStatusFromNetworkLine(lines[0]), 200);
  assert.deepEqual(filterHttpErrorLines(lines), []);
});

test('real 404/500/502 statuses after -> are HTTP errors', () => {
  const lines = [
    'GET http://localhost:3000/missing -> 404',
    'POST http://localhost:3000/api/save -> 500',
    'GET http://localhost:3000/api/proxy -> 502',
    'GET http://localhost:3000/fonts/puhuiti-400.woff2 -> 200',
  ];
  assert.deepEqual(filterHttpErrorLines(lines), lines.slice(0, 3));
});

test('fallback without -> strips URLs, paths and filenames before reading status', () => {
  assert.equal(
    httpStatusFromNetworkLine('GET http://localhost:3000/fonts/puhuiti-400.woff2 200'),
    200,
  );
  assert.deepEqual(
    filterHttpErrorLines([
      'GET http://localhost:3000/fonts/puhuiti-500.woff2 200',
      'GET /api/items 500',
      'puhuiti-400.woff2 200',
    ]),
    ['GET /api/items 500'],
  );
});

test('real gstack browse Unicode arrow (→) format parses status directly', () => {
  const lines = [
    'GET http://127.0.0.1:33427/fonts/puhuiti-400.woff2 → 200 (152ms, 12B)',
    'GET http://127.0.0.1:33427/fonts/puhuiti-500.woff2 → 200 (152ms, 12B)',
    'GET http://127.0.0.1:33427/missing-item → 404 (11ms, 19B)',
    'GET http://127.0.0.1:33427/api/boom → 500 (11ms, 22B)',
  ];
  assert.equal(httpStatusFromNetworkLine(lines[0]), 200);
  assert.equal(httpStatusFromNetworkLine(lines[2]), 404);
  assert.deepEqual(filterHttpErrorLines(lines), lines.slice(2));
});

// Windows does not execute a shebang script directly via execFileSync.
const fixtureOptions = { skip: process.platform === 'win32' ? 'POSIX executable fixture' : false };

// Model the browse daemon's ref table: every snapshot replaces it. Older
// browse versions may produce different -i and -i -c maps, and even with
// identical flags a second capture can observe a different page.
function driverFixture(t, arm, ...startArgs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-driver-test-'));
  const browse = path.join(dir, 'browse');
  const callsFile = path.join(dir, 'calls');
  const driver = fileURLToPath(new URL('./qa-driver.mjs', import.meta.url));
  const run = path.basename(dir);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(path.join(os.tmpdir(), 'gstack-ui-qa', run), { recursive: true, force: true });
  });
  fs.writeFileSync(browse, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = path.dirname(__filename);
fs.appendFileSync(path.join(dir, 'calls'), JSON.stringify(args) + '\\n');
const state = path.join(dir, 'refs');
if (args[0] === 'snapshot') {
  const compact = args.includes('-c');
  const text = compact ? '@e1 [button] "Target"' : '@e1 [heading] "Other"\\n@e2 [button] "Target"';
  fs.writeFileSync(state, compact ? '@e1' : '@e2');
  console.log(text);
  if (args.includes('-a')) {
    if (process.env.FAIL_ANNOTATION === '1') process.exit(1);
    const output = args[args.indexOf('-o') + 1];
    // A deterministic contract fixture rather than a real PNG.
    fs.writeFileSync(output, fs.readFileSync(state));
    console.log('\\n[annotated screenshot: ' + output + ']');
    console.log('[annotated: 1 skipped: @e9]');
  }
} else if (args[0] === 'js' && args[1].endsWith('?.show()')) {
  console.log(process.env.NO_LABELS === '1' ? 'false' : 'true');
} else if (args[0] === 'screenshot') {
  const view = args.includes('--viewport');
  fs.writeFileSync(args.at(-1), view && fs.existsSync(state)
    ? 'viewport ' + fs.readFileSync(state, 'utf8') : 'plain screenshot');
  if (view && process.env.FAIL_VIEWPORT === '1') process.exit(1);
} else if (args[0] === 'click') {
  if (args[1] !== fs.readFileSync(state, 'utf8')) process.exit(1);
  console.log('Target clicked');
} else if (args[0] === 'eval') {
  console.log('{}');
}
`, { mode: 0o700 });
  const env = { ...process.env, GSTACK_BROWSE_BIN: browse, QA_DATA_DIR: dir };
  function invoke(...args) {
    const text = execFileSync(process.execPath, [driver, ...args], { env, encoding: 'utf8' });
    return JSON.parse(text.slice(text.indexOf('{')));
  }
  const start = invoke('start', '--url', 'http://127.0.0.1/', '--arm', arm, '--run-id', run, ...startArgs);
  function step(...args) { return invoke('step', '--run', run, '--no-probe', ...args); }
  function calls() {
    return fs.readFileSync(callsFile, 'utf8').trim().split('\n').map(JSON.parse);
  }
  return { start, step, calls, env, invoke, run };
}

test('hybrid annotation returns refs from the same compact capture as its image', fixtureOptions, (t) => {
  const { step, calls } = driverFixture(t, 'hybrid');
  const previous = calls().length;
  const frame = step('--action', 'noop', '--capture', 'both', '--annotate', '--measure-raw');
  assert.equal(frame.snapshot, '@e1 [button] "Target"');
  assert.equal(frame.axtree_stats.interactive_nodes, 1);
  assert.equal(frame.screenshot_warning, '[annotated: 1 skipped: @e9]');
  assert.ok(frame.axtree_stats.raw_chars > frame.axtree_stats.pruned_chars);
  assert.equal(fs.readFileSync(frame.screenshot_path, 'utf8'), '@e1');
  const snapshots = calls().slice(previous).filter(args => args[0] === 'snapshot');
  assert.equal(snapshots.length, 2);
  assert.deepEqual(snapshots[0], ['snapshot']);
  assert.deepEqual(snapshots[1].slice(0, -1), ['snapshot', '-i', '-c', '-a', '-o']);
  const click = step('--action', 'click', '--arg', '@e1', '--capture', 'none');
  assert.equal(click.action_ok, true);
  assert.equal(click.action_output, 'Target clicked');
});

test('raw measurement does not clobber refs from a regular compact snapshot', fixtureOptions, (t) => {
  const { start, step } = driverFixture(t, 'hybrid');
  assert.equal(start.snapshot, '@e1 [button] "Target"');
  assert.equal(step('--action', 'click', '--arg', '@e1', '--capture', 'none').action_ok, true);
  const frame = step('--action', 'noop', '--capture', 'auto', '--measure-raw');
  assert.equal(frame.snapshot, '@e1 [button] "Target"');
  assert.equal(step('--action', 'click', '--arg', '@e1', '--capture', 'none').action_ok, true);
});

test('annotate does not expose screenshots to dom_only or snapshot text to vision_only', fixtureOptions, (t) => {
  const dom = driverFixture(t, 'dom_only');
  const domFrame = dom.step('--action', 'noop', '--capture', 'both', '--annotate');
  assert.equal(domFrame.snapshot, '@e1 [button] "Target"');
  assert.equal(domFrame.screenshot_path, undefined);
  assert.ok(dom.calls().every(args => !args.includes('-a') && args[0] !== 'screenshot'));

  const vision = driverFixture(t, 'vision_only');
  const visionFrame = vision.step('--action', 'noop', '--capture', 'both', '--annotate');
  assert.equal(visionFrame.snapshot, undefined);
  assert.equal(visionFrame.axtree_stats, undefined);
  assert.ok(visionFrame.screenshot_annotated);
  assert.equal(vision.start.snapshot, undefined);
  assert.ok(vision.start.screenshot_annotated);
});

test('failed combined annotation restores a plain compact snapshot without exposing a broken image', fixtureOptions, (t) => {
  const { step, env } = driverFixture(t, 'hybrid');
  env.FAIL_ANNOTATION = '1';
  const frame = step('--action', 'noop', '--capture', 'both', '--annotate');
  assert.equal(frame.snapshot, '@e1 [button] "Target"');
  assert.equal(frame.screenshot_path, undefined);
  assert.equal(step('--action', 'click', '--arg', '@e1', '--capture', 'none').action_ok, true);
});

test('viewport annotations keep the compact refs and only return the viewport image', fixtureOptions, (t) => {
  const { start, step, calls, env } = driverFixture(t, 'hybrid', '--annotate', 'viewport');
  assert.equal(fs.readFileSync(start.screenshot_path, 'utf8'), 'viewport @e1');
  assert.equal(start.snapshot, '@e1 [button] "Target"');
  const previous = calls().length;
  const frame = step('--action', 'noop', '--capture', 'both', '--annotate', 'viewport');
  assert.equal(fs.readFileSync(frame.screenshot_path, 'utf8'), 'viewport @e1');
  assert.equal(frame.snapshot, '@e1 [button] "Target"');
  assert.equal(frame.screenshot_warning, '[annotated: 1 skipped: @e9]');
  const capture = calls().slice(previous);
  assert.equal(capture.filter(([cmd]) => cmd === 'snapshot').length, 1);
  assert.equal(fs.existsSync(capture.find(([cmd]) => cmd === 'snapshot').at(-1)), false);
  assert.equal(step('--action', 'click', '--arg', '@e1', '--capture', 'none').action_ok, true);
  env.NO_LABELS = '1';
  const empty = step('--action', 'noop', '--capture', 'both', '--annotate', 'viewport');
  assert.equal(empty.screenshot_path, undefined);
  assert.equal(empty.snapshot, frame.snapshot);
  assert.match(calls().at(-1)[1], /clear\(\)$/);
});

test('viewport annotations respect the arm and discard failed captures', fixtureOptions, (t) => {
  const dom = driverFixture(t, 'dom_only');
  dom.step('--action', 'noop', '--capture', 'both', '--annotate', 'viewport');
  assert.ok(dom.calls().every(args => !args.includes('-a') && args[0] !== 'screenshot'));

  const vision = driverFixture(t, 'vision_only');
  const frame = vision.step('--action', 'noop', '--capture', 'both', '--annotate', 'viewport');
  assert.equal(frame.snapshot, undefined);
  assert.equal(frame.axtree_stats, undefined);
  assert.equal(fs.readFileSync(frame.screenshot_path, 'utf8'), 'viewport @e2');
  vision.env.FAIL_VIEWPORT = '1';
  const failed = vision.step('--action', 'noop', '--capture', 'both', '--annotate', 'viewport');
  assert.equal(failed.screenshot_path, undefined);
  assert.equal(vision.calls().at(-1)[0], 'js');
});

test('only visible browse labels survive the fold and cleanup removes them', (t) => {
  const html = `<!doctype html><body style="height:6500px"><script>
    scrollTo(0, 3800);
    (${collectViewportLabels})('qaTest');
    for (const [ref, y] of [['@e1', -3700], ['@c2', 90], ['@e3', innerHeight + 4]]) {
      const box = document.createElement('div');
      box.className = '__browse_annotation__';
      box.style.cssText = 'position:absolute;left:40px;width:120px;height:40px;top:' + y + 'px';
      box.textContent = ref;
      document.body.appendChild(box);
    }
    queueMicrotask(() => {
      const labels = () => [...document.querySelectorAll('.__browse_annotation__')];
      labels().forEach(box => box.remove()); // browse cleans up before returning the snapshot
      window.qaTest.show();
      const visible = labels().map(box => [box.textContent, box.getBoundingClientRect().top]);
      window.qaTest.clear();
      document.body.textContent = JSON.stringify([visible, labels().length, scrollY]);
    });
  </script>`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-viewport-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const result = spawnSync(process.env.CHROME_BIN || 'google-chrome', [
    '--headless', '--disable-gpu', '--no-first-run', '--user-data-dir=' + profile,
    '--disable-background-networking', '--dump-dom', 'data:text/html,' + encodeURIComponent(html),
  ], { encoding: 'utf8', timeout: 20000 });
  if (result.error?.code === 'ENOENT') return t.skip('Set CHROME_BIN to run this browser test');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('[[["@c2",90]],0,3800]'), result.stdout);
});

test('step and finding can attach a run-local Figma reference without an ingestion adapter', fixtureOptions, (t) => {
  const { step, invoke, run, env } = driverFixture(t, 'hybrid');
  const runDir = path.join(env.QA_DATA_DIR, 'runs', run);
  fs.writeFileSync(path.join(runDir, 'reference.png'), 'synthetic image');
  const frame = step('--action', 'noop', '--capture', 'both', '--figma-screenshot', 'reference.png', '--figma-spec-diff-count', '2');
  invoke('finding', '--run', run, '--title', 'Mismatch', '--screenshot', frame.screenshot_path, '--figma-screenshot', 'reference.png');
  const events = fs.readFileSync(path.join(env.QA_DATA_DIR, 'telemetry.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const event = events.filter(e => e.event === 'step').at(-1);
  assert.equal(event.figma_screenshot, 'reference.png');
  assert.equal(event.figma_spec_diff_count, 2);
  assert.equal(events.at(-1).figma_screenshot, 'reference.png');
  assert.ok(!path.isAbsolute(events.at(-1).screenshot));
});

test('rejects invalid or outside comparison references and never attaches them in dom_only', fixtureOptions, (t) => {
  const { step, env } = driverFixture(t, 'hybrid');
  const outside = path.join(env.QA_DATA_DIR, 'outside.png');
  fs.writeFileSync(outside, 'outside');
  assert.throws(() => step('--action', 'noop', '--figma-screenshot', outside), /inside the run directory/);
  const dom = driverFixture(t, 'dom_only');
  assert.throws(() => dom.step('--action', 'noop', '--figma-screenshot', 'figma.png'), /dom_only/);
});
