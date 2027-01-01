import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';

// Keep the name and count checks runnable on hosts without Chrome.
function probeElements(elements) {
  const probe = readFileSync(new URL('./dom-probes.js', import.meta.url), 'utf8');
  const document = {
    documentElement: element('html'),
    querySelectorAll: selector => selector === 'body *' ? elements : [],
    getElementById: id => elements.find(el => el.id === id),
    createTreeWalker: () => ({ nextNode: () => null }),
  };
  const window = { innerWidth: 800, innerHeight: 600, getComputedStyle: el => el.style };
  return JSON.parse(runInNewContext(probe, { window, document, location: {}, NodeFilter: {} }));
}

function element(tag, attrs = {}, properties = {}) {
  return {
    tagName: tag.toUpperCase(), nodeType: 1, childNodes: [], style: {},
    id: attrs.id, type: attrs.type,
    getAttribute: key => attrs[key] ?? null,
    hasAttribute: key => Object.hasOwn(attrs, key),
    matches: selector => selector.split(', ').includes(tag) || selector.includes(`[role="${attrs.role}"]`),
    closest: () => attrs.class === 'sr-only',
    contains: () => false,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ width: 20, height: 20, left: 0, right: 20, top: 0, bottom: 20 }),
    ...properties,
  };
}

test('accessibility smoke checks distinguish missing names from labels and decorative images', () => {
  const label = element('label', { id: 'name', class: 'sr-only' }, { textContent: 'Name' });
  const { a11y, summary } = probeElements([
    label, element('button'), element('a'), element('div', { role: 'tab' }),
    element('span', { role: 'button', 'aria-labelledby': 'missing' }),
    element('button', { 'aria-label': 'Close' }), element('a', {}, { innerText: 'Read' }),
    element('button', {}, { querySelectorAll: () => [{ alt: 'Save' }] }),
    element('input'), element('select'), element('textarea'),
    element('input', {}, { labels: [label] }), element('textarea', { title: 'Notes' }),
    element('select', { 'aria-labelledby': 'missing name' }),
    ...['button', 'hidden', 'submit', 'reset'].map(type => element('input', { type })),
    element('img'), element('img', { alt: '' }), element('button', { class: 'sr-only' }),
    element('input', {}, { style: { display: 'none' } }),
    ...Array.from({ length: 3 }, () => element('div', { id: 'repeat' })),
  ]);
  assert.equal(summary.unlabeledControlCount, 4);
  assert.equal(summary.unlabeledFieldCount, 3);
  assert.equal(summary.missingAltCount, 1);
  assert.deepEqual(a11y.duplicateIds.map(item => item.id), ['repeat']);
  assert.equal(summary.duplicateIdCount, 1);
  assert.equal(summary.a11yCount, 9);
});

test('accessibility samples stop at 25 per category', () => {
  const { a11y, summary } = probeElements(Array.from({ length: 30 }, () => element('img')));
  assert.equal(a11y.missingAlt.length, 25);
  assert.equal(summary.a11yCount, 25);
});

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
