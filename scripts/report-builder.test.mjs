import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildReport } from './report-builder.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR/cAAAAASUVORK5CYII=', 'base64');

function fixture(t, arm = 'hybrid') {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-report-'));
  t.after(() => fs.rmSync(data, { recursive: true, force: true }));
  const runId = 'synthetic';
  const run = path.join(data, 'runs', runId);
  fs.mkdirSync(run, { recursive: true });
  const image = (name) => {
    fs.writeFileSync(path.join(run, name), png);
    return path.join(run, name);
  };
  const events = [{ event: 'run_start', run_id: runId, arm }];
  function report(...extra) {
    fs.writeFileSync(path.join(data, 'telemetry.jsonl'), [...events, ...extra.map(e => ({ run_id: runId, arm, ...e }))]
      .map(e => JSON.stringify(e)).join('\n'));
    return fs.readFileSync(buildReport(data, runId), 'utf8');
  }
  return { data, run, image, report };
}

test('steps and findings with both local images render their own comparison controls and portable URLs', (t) => {
  const { image, report, run } = fixture(t);
  const refName = process.platform === 'win32' ? "Figma # & '.png" : 'Figma # & ".png';
  const expectedRefUrl = encodeURIComponent(refName).replace(/'/g, '&#39;').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const reference = image(refName);
  const live = image('live.png');
  const html = report(
    { event: 'step', step_idx: 0, screenshot_path: live, screenshot_taken: true, figma_screenshot: path.basename(reference) },
    { event: 'finding', finding_id: 'F01', screenshot: 'live.png', figma_screenshot: reference, figma_spec_diff_count: 3, title: '<title>' }
  );
  assert.equal((html.match(/class="comparison"/g) || []).length, 2);
  assert.equal((html.match(/<option value="swipe">/g) || []).length, 2);
  assert.equal((html.match(/<option value="onion">/g) || []).length, 2);
  assert.equal((html.match(new RegExp(`src="${expectedRefUrl}"`, 'g')) || []).length, 2);
  assert.equal((html.match(/src="live\.png"/g) || []).length, 2);
  assert.match(html, /3 design differences/);
  assert.match(html, /&lt;title&gt;/);
  assert.ok(!html.includes(path.join(run, 'Figma')));
});

test('missing reference or live image falls back to original screenshot markup', (t) => {
  const { image, report } = fixture(t);
  const live = image('live.png');
  const ref = image('figma.png');
  const html = report(
    { event: 'step', step_idx: 0, screenshot_path: live },
    { event: 'step', step_idx: 1, screenshot_path: live, figma_screenshot: 'missing.png' },
    { event: 'finding', finding_id: 'F01', screenshot: live, figma_screenshot: 'missing.png' },
    { event: 'finding', finding_id: 'F02', screenshot: 'missing-live.png', figma_screenshot: ref }
  );
  assert.ok(!html.includes('class="comparison"'));
  assert.equal((html.match(/class="thumb"/g) || []).length, 3);
  assert.ok(!html.includes('src="figma.png"'));
});

test('comparison ignores references outside the active run, remote URLs, and dom_only', (t) => {
  const { data, image, report } = fixture(t);
  const live = image('live.png');
  const outside = path.join(data, 'outside.png');
  fs.writeFileSync(outside, png);
  const symlink = path.join(path.dirname(live), 'outside-link.png');
  if (process.platform !== 'win32') fs.symlinkSync(outside, symlink);
  const html = report(
    { event: 'step', step_idx: 0, screenshot_path: live, figma_screenshot: outside },
    { event: 'step', step_idx: 1, screenshot_path: live, figma_screenshot: '../../outside.png' },
    { event: 'finding', finding_id: 'F01', screenshot: live, figma_screenshot: 'https://example.invalid/figma.png' },
    { event: 'finding', finding_id: 'F02', screenshot: live, figma_screenshot: 'outside-link.png' },
  );
  assert.ok(!html.includes('class="comparison"'));
  assert.ok(!html.includes('src="outside-link.png"'));
  if (process.platform !== 'win32') {
    const localLink = path.join(path.dirname(live), 'local-link.png');
    fs.symlinkSync(live, localLink);
    const localHtml = report({ event: 'step', step_idx: 0, screenshot_path: live, figma_screenshot: 'local-link.png' });
    assert.match(localHtml, /class="comparison"/);
    assert.ok(!localHtml.includes('src="local-link.png"'));
    assert.equal((localHtml.match(/src="live\.png"/g) || []).length, 2);
  }
  const dom = fixture(t, 'dom_only');
  const domLive = dom.image('live.png');
  const domFig = dom.image('figma.png');
  const domReport = dom.report({ event: 'step', step_idx: 0, screenshot_path: domLive, figma_screenshot: domFig });
  assert.ok(!domReport.includes('class="comparison"'));
  assert.ok(!domReport.includes('src="figma.png"'));
});

test('toRelImg resolves run-relative screenshots from another cwd, preserves ..names, encodes URLs, and blocks escapes', (t) => {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-rel-'));
  const otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-cwd-'));
  const prevCwd = process.cwd();
  t.after(() => {
    process.chdir(prevCwd);
    fs.rmSync(data, { recursive: true, force: true });
    fs.rmSync(otherCwd, { recursive: true, force: true });
  });

  const runId = 'rel-encode';
  const runDir = path.join(data, 'runs', runId);
  const subDir = path.join(runDir, 'shots');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, 'card #1.png'), png);
  fs.writeFileSync(path.join(runDir, '..notes.png'), png);
  fs.writeFileSync(path.join(data, 'outside.png'), png);

  const events = [
    { event: 'run_start', run_id: runId, arm: 'hybrid' },
    { event: 'finding', run_id: runId, finding_id: 'F01', severity: 'low', category: 'ui', source: 'vlm_visual', title: 'Encoded rel', screenshot: 'shots/card #1.png' },
    { event: 'finding', run_id: runId, finding_id: 'F02', severity: 'low', category: 'ui', source: 'vlm_visual', title: 'Leading dots', screenshot: '..notes.png' },
    { event: 'finding', run_id: runId, finding_id: 'F03', severity: 'low', category: 'ui', source: 'vlm_visual', title: 'Escape', screenshot: '../../outside.png' },
  ];
  fs.writeFileSync(path.join(data, 'telemetry.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');

  process.chdir(otherCwd);
  const html = fs.readFileSync(buildReport(data, runId), 'utf8');
  assert.ok(html.includes('<div class="thumb"><a href="shots/card%20%231.png" target="_blank"><img src="shots/card%20%231.png" alt="F01"></a></div>'));
  assert.ok(html.includes('<div class="thumb"><a href="..notes.png" target="_blank"><img src="..notes.png" alt="F02"></a></div>'));
  assert.equal(html.includes('outside.png'), false);
});