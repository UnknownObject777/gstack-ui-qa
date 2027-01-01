import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const driver = fileURLToPath(new URL('./qa-driver.mjs', import.meta.url));

function fixture(t, customize = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-compare-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const data = path.join(dir, 'QA #data'), out = path.join(dir, 'compare.html');
  const events = [];
  for (const [id, arm] of [['a', 'dom_only'], ['b', 'vision_only'], ['c', 'hybrid']]) {
    const run = path.join(data, 'runs', id);
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(run, 'report.html'), id);
    const event = (type, fields) => events.push({ event: type, run_id: id, ...fields });
    event('run_start', { arm, git_commit: id === 'c' ? 'def' : 'abc', target_url: id === 'c' ? 'about:blank#other' : 'about:blank', media_resolution: 'medium' });
    event('step', { action_ok: true, axtree_pruned_chars: 12, screenshot_taken: true, screenshot_bytes: 2048, screenshot_path: 'private-image.png' });
    event('step', { action_ok: false });
    event('finding', { finding_id: 'F01', category: 'Layout', selector: '#price', title: '<b>Sale & Tax</b>' });
    event('finding', { finding_id: 'F02', category: 'layout', title: id === 'a' ? 'First only' : '  Across   two  ' });
    event('feedback', { finding_id: 'F01', verdict: 'fp' });
    event('feedback', { finding_id: 'F01', verdict: 'tp' });
    event('feedback', { verdict: 'fn' });
    event('run_end', { wall_ms: 500 });
    if (id === 'a') {
      event('llm_usage', { input_tokens: 12, cache_read_tokens: 36, output_tokens: 8 });
      event('llm_usage', { input_tokens: 50, cache_read_tokens: 150, output_tokens: 5 });
    }
  }
  const telemetry = path.join(data, 'telemetry.jsonl');
  customize(events);
  const original = events.map(e => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(telemetry, original);
  const invoke = (...args) => spawnSync(process.execPath, [driver, 'compare', ...args], {
    encoding: 'utf8', cwd: dir, env: { ...process.env, QA_DATA_DIR: data },
  });
  const compare = runs => {
    const result = invoke('--runs', runs, '--out', out);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).report_path, out);
    assert.equal(fs.readFileSync(telemetry, 'utf8'), original);
    return fs.readFileSync(out, 'utf8');
  };
  return { data, out, telemetry, original, compare, invoke };
}

test('two-run report compares latest metrics and overlap offline without changing inputs', t => {
  const { compare } = fixture(t);
  const html = compare('a,b');
  assert.match(html, /<th[^>]*>Tokens\/TP<\/th><td>55<\/td><td>—<\/td>/);
  assert.match(html, /<th[^>]*>Cache hit<\/th><td>75\.0%<\/td><td>—<\/td>/);
  assert.match(html, /<th[^>]*>Steps \(OK\)<\/th><td>2 \(50\.0%\)<\/td>/);
  assert.match(html, /<th[^>]*>Screenshots \(count \/ KiB\)<\/th><td>0 \/ 0<\/td><td>1 \/ 2<\/td>/);
  assert.match(html, /<th[^>]*>TP \/ FP \/ FN<\/th><td>1 \/ 0 \/ 1<\/td>/);
  assert.match(html, /href="(?:\.\/)?QA%20%23data\/runs\/a\/report\.html"/);
  assert.match(html, /Shared: a, b/);
  assert.match(html, /Only: a/);
  assert.match(html, /&lt;b&gt;Sale &amp; Tax&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<b>Sale|private-image|<img\b|<script\b|Different git commits|Different target URLs/);
});

test('three runs warn on different inputs and distinguish pairwise from all-run overlaps', t => {
  const html = fixture(t).compare('a,b,c');
  for (const value of ['Different git commits', 'Different target URLs', 'Shared: a, b, c', 'Shared: b, c', 'Only: a'])
    assert.ok(html.includes(value), value);
});

test('rejects invalid, duplicate, missing, and unknown run IDs without writing output', t => {
  const { invoke, out } = fixture(t);
  for (const runs of ['a', 'a,b,c,d', 'a,a', 'a,', 'a,../b', 'a,x/y', 'a,missing']) {
    const result = invoke('--runs', runs, '--out', out);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /run/i);
    assert.equal(fs.existsSync(out), false);
  }
});

test('does not overwrite telemetry or an individual report', t => {
  const { invoke, data, telemetry, original } = fixture(t);
  for (const dest of [telemetry, path.join(data, 'runs', 'a', 'report.html')]) {
    assert.notEqual(invoke('--runs', 'a,b', '--out', dest).status, 0);
  }
  assert.equal(fs.readFileSync(telemetry, 'utf8'), original);
  assert.equal(fs.readFileSync(path.join(data, 'runs', 'a', 'report.html'), 'utf8'), 'a');
});

test('missing or linked reports are not offered as local report links', t => {
  const { data, compare } = fixture(t);
  const a = path.join(data, 'runs', 'a', 'report.html');
  fs.unlinkSync(a);
  if (process.platform !== 'win32') fs.symlinkSync(path.join(data, 'telemetry.jsonl'), a);
  const html = compare('a,b');
  assert.doesNotMatch(html, /href="[^"]*\/a\/report\.html"/);
  assert.match(html, /href="[^"]*\/b\/report\.html"/);
});

test('zero measured tokens differ from missing usage; absent denominators are not 0%', t => {
  const { compare } = fixture(t, events => {
    events.push({ run_id: 'a', event: 'llm_usage', input_tokens: 0, cache_read_tokens: 0, output_tokens: 0 });
    for (const e of events) if (e.run_id === 'a' && e.event === 'feedback') e.verdict = 'unrecorded';
  });
  const html = compare('a,b');
  assert.match(html, /Uncached input<\/th><td>0<\/td><td>—<\/td>/);
  assert.match(html, /Cache hit<\/th><td>—<\/td>/);
  assert.match(html, /Precision<\/th><td>—<\/td>/);
  assert.match(html, /Tokens\/TP<\/th><td>—<\/td>/);
});

test('works without --out and will not replace a previous comparison', t => {
  const { data, invoke } = fixture(t);
  const first = invoke('--runs', 'a,b');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(JSON.parse(first.stdout).report_path, path.join(data, 'compare.html'));
  const second = invoke('--runs', 'a,b');
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /exist/i);
});
