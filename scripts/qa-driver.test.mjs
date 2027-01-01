import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { collectViewportLabels, filterHttpErrorLines, httpStatusFromNetworkLine } from './qa-driver.mjs';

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

// Finish consumes telemetry and writes a report without needing a browser.
function finishFixture(t, events = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-finish-test-'));
  const run = 'qa-gate-test';
  const runDir = path.join(dir, 'runs', run);
  const driver = fileURLToPath(new URL('./qa-driver.mjs', import.meta.url));
  const telemetry = path.join(dir, 'telemetry.jsonl');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify({
    run_id: run, arm: 'hybrid', media_resolution: 'medium',
    started_at_ms: Date.now(), step_count: events.filter(e => e.event === 'step').length,
    finding_count: events.filter(e => e.event === 'finding').length
  }));
  const start = { event: 'run_start', run_id: run, arm: 'hybrid', media_resolution: 'medium' };
  fs.writeFileSync(telemetry, [start, ...events].map(e =>
    typeof e === 'string' ? e : JSON.stringify({ run_id: run, ...e })).join('\n') + '\n');
  function finish(...flags) {
    return spawnSync(process.execPath, [driver, 'finish', '--run', run, ...flags],
      { env: { ...process.env, QA_DATA_DIR: dir }, encoding: 'utf8' });
  }
  function assertFinished(result, exitCode) {
    assert.equal(result.status, exitCode, result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.report_path, path.join(runDir, 'report.html'));
    assert.ok(fs.readFileSync(json.report_path, 'utf8').includes('<html'));
    assert.equal(JSON.parse(fs.readFileSync(telemetry, 'utf8').trim().split('\n').at(-1)).event, 'run_end');
    return json;
  }
  return { finish, assertFinished, telemetry, runDir };
}

test('finish without gate flags keeps its previous output and always reports', t => {
  const f = finishFixture(t, [{ event: 'finding', finding_id: 'F01', severity: 'high' }]);
  const json = f.assertFinished(f.finish(), 0);
  assert.equal(Object.hasOwn(json, 'gate'), false);
  assert.equal(json.status, 'completed');
});

test('finish gates by minimum severity and writes its report even on failure', t => {
  const f = finishFixture(t, [
    { event: 'finding', finding_id: 'F01', severity: 'high' },
    { event: 'finding', finding_id: 'F02', severity: 'medium' },
    { event: 'finding', finding_id: 'F03', severity: 'low' }
  ]);
  for (const [threshold, ids] of [
    ['high', ['F01']], ['medium', ['F01', 'F02']], ['low', ['F01', 'F02', 'F03']]
  ]) {
    const json = f.assertFinished(f.finish('--fail-on', threshold), 1);
    assert.equal(json.gate.passed, false);
    assert.equal(json.gate.reason, 'blocking_findings');
    assert.deepEqual(json.gate.blocking_findings, ids);
  }
});

test('finish passes for lower-severity or false-positive findings and uses the latest verdict', t => {
  const f = finishFixture(t, [
    { event: 'finding', finding_id: 'F01', severity: 'high' },
    { event: 'feedback', finding_id: 'F01', verdict: 'tp' },
    { event: 'feedback', finding_id: 'F01', verdict: 'fp' },
    { event: 'finding', finding_id: 'F02', severity: 'medium' },
    { event: 'feedback', finding_id: 'F02', verdict: 'fp' },
    { event: 'feedback', finding_id: 'F02', verdict: 'tp' },
    { event: 'finding', finding_id: 'F03', severity: 'low' },
    { event: 'finding', finding_id: 'F04', severity: 'high', run_id: 'other-run' },
    'malformed telemetry line'
  ]);
  const pass = f.assertFinished(f.finish('--fail-on', 'high'), 0);
  assert.equal(pass.gate.passed, true);
  assert.equal(pass.gate.reason, null);
  assert.deepEqual(pass.gate.blocking_findings, []);
  const fail = f.assertFinished(f.finish('--fail-on', 'medium'), 1);
  assert.deepEqual(fail.gate.blocking_findings, ['F02']);
  assert.deepEqual(f.assertFinished(f.finish('--fail-on', 'low'), 1).gate.blocking_findings, ['F02', 'F03']);
});

test('finish gates independently on recorded step console and HTTP errors', t => {
  const f = finishFixture(t, [
    { event: 'step', step_idx: 0, console_error_count: 2, http_error_count: 0 },
    { event: 'step', step_idx: 1, console_error_count: 0, http_error_count: 3 },
    { event: 'step', run_id: 'other-run', step_idx: 2, console_error_count: 10, http_error_count: 10 }
  ]);
  const consoleOnly = f.assertFinished(f.finish('--fail-on-console-errors'), 1).gate;
  assert.equal(consoleOnly.reason, 'console_errors');
  assert.equal(consoleOnly.console_error_steps, 1);
  assert.equal(consoleOnly.http_error_steps, 1);
  assert.deepEqual(consoleOnly.blocking_findings, []);
  const httpOnly = f.assertFinished(f.finish('--fail-on-http-errors'), 1).gate;
  assert.equal(httpOnly.passed, false);
  assert.equal(httpOnly.reason, 'http_errors');
  const both = f.assertFinished(f.finish('--fail-on-console-errors', '--fail-on-http-errors'), 1).gate;
  assert.equal(both.passed, false);
  assert.equal(both.reason, 'console_errors,http_errors');
  // Probe errors alone do not activate an unrequested gate.
  assert.equal(f.assertFinished(f.finish('--fail-on', 'low'), 0).gate.passed, true);
});

test('finish passes clean runs and ignores error counts recorded on another run', t => {
  const f = finishFixture(t, [
    { event: 'step', step_idx: 0, console_error_count: 0, http_error_count: 0 },
    { event: 'step', run_id: 'other-run', console_error_count: 5, http_error_count: 5 }
  ]);
  const json = f.assertFinished(f.finish('--fail-on', 'low', '--fail-on-console-errors', '--fail-on-http-errors'), 0);
  assert.equal(json.gate.passed, true);
  assert.equal(json.gate.console_error_steps, 0);
  assert.equal(json.gate.http_error_steps, 0);
});

test('finish rejects unknown and missing severity before finalizing a run', t => {
  const f = finishFixture(t);
  for (const flags of [['--fail-on', 'critical'], ['--fail-on']]) {
    const result = f.finish(...flags);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Invalid --fail-on/);
    assert.equal(result.stdout, '');
    assert.equal(fs.existsSync(path.join(f.runDir, 'report.html')), false);
    assert.ok(!fs.readFileSync(f.telemetry, 'utf8').includes('run_end'));
  }
});
