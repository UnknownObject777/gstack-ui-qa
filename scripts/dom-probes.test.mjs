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
