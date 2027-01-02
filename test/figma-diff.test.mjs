import test from 'node:test';
import assert from 'node:assert/strict';
import { compare } from '../scripts/figma-diff.mjs';

const viewport = { width: 800, height: 600 };
const node = { selector: 'h1', type: 'TEXT', text: 'Design', box: { width: 200 },
  style: { color: '#d8d9d9', fontFamily: 'Open Sans', fontWeight: 700, paddingTop: 12 } };
const spec = { viewport, nodes: [node] };
const heading = { width: 202, text: 'Dynamic', background: 'rgb(255, 255, 255)',
  style: { color: 'rgb(217, 217, 217)', fontFamily: '"Open Sans", sans-serif', fontWeight: '700', paddingTop: '10px' } };
const live = { viewport, nodes: [heading] };

test('hex channel delta and low contrast are independent of pixel tolerances', () => {
  const [color, contrast] = compare(spec, live);
  assert.equal(color.delta, 1);
  assert.equal(contrast.property, 'contrast');
  assert.equal(contrast.severity, 'high');
  assert.ok(Math.abs(contrast.actual - 1.412) < 0.01);
  assert.deepEqual(compare(spec, live, { color: 1, contrast: 1.4 }), []);
});

test('strict text is opt-in and pixel tolerance includes the boundary', () => {
  const diffs = compare(spec, live, { color: 1, contrast: 1, px: 1, strict: true });
  assert.deepEqual(diffs.map(d => d.property), ['width', 'paddingTop', 'text']);
  assert.equal(diffs[0].delta, 2);
});

test('viewport and missing selector are separate findings', () => {
  const [size, missing] = compare(spec, { viewport: { ...viewport, width: 790 }, nodes: [null] });
  assert.equal(size.delta, 10);
  assert.equal(missing.selector, 'h1');
  assert.equal(missing.severity, 'high');
});

test('translucent backgrounds do not invent contrast values', () => {
  const transparent = { ...heading, background: 'rgba(255, 255, 255, 0.5)' };
  assert.deepEqual(compare(spec, { viewport, nodes: [transparent] }, { color: 1 }), []);
});
