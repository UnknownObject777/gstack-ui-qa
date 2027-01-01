import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

test('clipping probes ignore screen reader labels but keep visible controls', (t) => {
  const probe = readFileSync(new URL('./dom-probes.js', import.meta.url), 'utf8');
  const html = `<!doctype html><style>
    .sr-only { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
    button { width:30px; height:24px; overflow:hidden; white-space:nowrap }
    </style><label class="sr-only">Search products</label>
    <button>Continue to checkout</button>
    <script>
      const { layout } = JSON.parse(${probe});
      document.body.textContent = JSON.stringify([layout.textClippings, layout.horizontalOverflows]
        .map(items => items.map(item => item.selector.split(' ')[0])));
    </script>`;
  const profile = mkdtempSync(join(tmpdir(), 'probe-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const result = spawnSync(process.env.CHROME_BIN || 'google-chrome',
    ['--headless', '--disable-gpu', '--no-first-run', '--user-data-dir=' + profile, '--disable-background-networking', '--dump-dom', 'data:text/html,' + encodeURIComponent(html)],
    { encoding: 'utf8', timeout: 20000 });
  if (result.error?.code === 'ENOENT') return t.skip('Set CHROME_BIN to run this browser test');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /<body>\[\["button"\],\["button"\]\]<\/body>/);
});

const contrastFixture = (t, body, setup = '') => {
  const probe = readFileSync(new URL('./dom-probes.js', import.meta.url), 'utf8');
  const html = `<!doctype html><style>
    body { background: #fff; font: 16px sans-serif; }
    p { margin: 4px; }
    </style>${body}
    <script>
      ${setup}
      const { contrast } = JSON.parse(${probe});
      document.body.textContent = JSON.stringify(contrast.lowContrastSamples.map(
        item => ({ selector: item.selector.split(' ')[0], ratio: item.ratio, bg: item.bg })));
    </script>`;
  const profile = mkdtempSync(join(tmpdir(), 'probe-contrast-'));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const result = spawnSync(process.env.CHROME_BIN || 'google-chrome',
    ['--headless', '--disable-gpu', '--no-first-run', '--user-data-dir=' + profile, '--disable-background-networking', '--dump-dom', 'data:text/html,' + encodeURIComponent(html)],
    { encoding: 'utf8', timeout: 20000 });
  if (result.error?.code === 'ENOENT') {
    t.skip('Set CHROME_BIN to run this browser test');
    return null;
  }
  assert.equal(result.status, 0, result.stderr);
  const match = result.stdout.match(/<body>(\[.*\])<\/body>/);
  assert.ok(match, result.stdout);
  return new Map(JSON.parse(match[1]).map(item => [item.selector, item]));
};

test('contrast composites translucent background layers from the bottom up', (t) => {
  const findings = contrastFixture(t, `
    <div style="background: rgba(0,0,0,.85)">
      <p id="readable" style="color: white">Readable white text</p>
      <p id="unreadable" style="color: #111">Unreadable dark text</p>
    </div>
    <div style="background: rgba(0,0,255,.5)">
      <div style="background: rgba(255,0,0,.5)">
        <p id="nested" style="color: rgb(191,64,128)">Nested transparent cards</p>
      </div>
    </div>
    <p id="opaque-control" style="color: #eee; background: #fff">Opaque control</p>
  `);
  if (!findings) return;
  assert.equal(findings.has('p#readable'), false);
  assert.ok(findings.has('p#unreadable'));
  assert.equal(findings.get('p#unreadable').bg, 'rgb(38, 38, 38)');
  assert.equal(findings.get('p#nested').bg, 'rgb(191, 64, 128)');
  assert.ok(findings.get('p#nested').ratio < 1.1);
  assert.ok(findings.has('p#opaque-control'));
});

test('contrast normalizes modern CSS color syntaxes', (t) => {
  const findings = contrastFixture(t, `
    <p id="oklch" style="color: oklch(.96 0 0)">Pale OKLCH copy</p>
    <p id="hsl" style="color: hsl(0 0% 88%)">Pale HSL copy</p>
    <p id="srgb" style="color: color(srgb .9 .9 .9)">Pale sRGB copy</p>
    <div style="background: oklch(.15 0 0)">
      <p id="dark-bg" style="color: oklch(.16 0 0)">Dark modern color on dark background</p>
      <p id="light-readable" style="color: white">Readable white text</p>
    </div>
  `);
  if (!findings) return;
  for (const id of ['oklch', 'hsl', 'srgb', 'dark-bg']) assert.ok(findings.has('p#' + id), id);
  assert.equal(findings.has('p#light-readable'), false);
});

test('unsupported canvas conversion does not stop legacy contrast checks', (t) => {
  const findings = contrastFixture(t, `
    <p id="modern" style="color: color(srgb .95 .95 .95)">Modern copy</p>
    <p id="legacy" style="color: #eee">Legacy low contrast</p>
  `, `HTMLCanvasElement.prototype.getContext = () => { throw new Error('unavailable'); };`);
  if (!findings) return;
  assert.ok(findings.has('p#legacy'));
  assert.equal(findings.has('p#modern'), false);
});
