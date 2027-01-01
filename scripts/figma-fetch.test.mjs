import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ingest, parseFigmaUrl } from './figma-fetch.mjs';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const link = 'https://www.figma.com/design/Key1/Frame?node-id=12-34';
const remote = ['--run', 'demo', '--figma-url', link];

function fixture(t, arm = 'hybrid') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-figma-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'runs', 'demo');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ run_id: 'demo', arm }));
  const source = path.join(root, 'sample.png');
  fs.writeFileSync(source, png);
  const local = ['--run', 'demo', '--figma-png', source];
  const env = { QA_DATA_DIR: root };
  const read = () => JSON.parse(fs.readFileSync(path.join(dir, 'figma', 'design-spec.json'), 'utf8'));
  return { dir, local, env, read };
}

test('design and file links normalize node ids and reject lookalike domains', () => {
  assert.deepEqual(parseFigmaUrl(link), { fileKey: 'Key1', nodeId: '12:34' });
  assert.equal(parseFigmaUrl('https://figma.com/file/K/x?node-id=1%3A2').nodeId, '1:2');
  assert.throws(() => parseFigmaUrl(link.replace('.com', '.com.example')));
  assert.throws(() => parseFigmaUrl(link.split('?')[0]));
});

test('offline PNG reads the viewport from IHDR and refuses to replace a reference', async t => {
  const { dir, local, env, read } = fixture(t);
  await ingest(local, env, () => assert.fail('unexpected fetch'));
  assert.deepEqual(read(), { viewport: { width: 1, height: 1 }, nodes: [] });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'figma', 'reference.png')), png);
  await assert.rejects(ingest(local, env), /already exists/);
});

test('CLI accepts an offline spec and rejects duplicate IDs without partial output', t => {
  const { dir, local, env, read } = fixture(t, 'vision_only');
  const spec = { viewport: { width: 360, height: 720 }, nodes: [{ id: 'a', selector: 'button' }] };
  const source = path.join(env.QA_DATA_DIR, 'spec.json');
  const cli = fileURLToPath(new URL('./figma-fetch.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [cli, ...local, '--figma-spec', source], { env, encoding: 'utf8' });
  fs.writeFileSync(source, JSON.stringify({ ...spec, nodes: [{ id: 'a' }, { id: 'a' }] }));
  assert.match(run().stderr, /duplicate/);
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
  fs.writeFileSync(source, JSON.stringify(spec));
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(read(), spec);
});

test('invalid run and dom_only are rejected before accessing images', async t => {
  const { local, env } = fixture(t, 'dom_only');
  await assert.rejects(ingest(['--run', '../demo', '--figma-png', 'missing'], env), /Usage/);
  fs.unlinkSync(local.at(-1));
  await assert.rejects(ingest(local, env), /hybrid/);
});

test('missing tokens, rate limits and transport failures leave no artifacts or secrets', async t => {
  const { env, dir } = fixture(t);
  await assert.rejects(ingest(remote, env, () => assert.fail()), /FIGMA_TOKEN/);
  env.FIGMA_TOKEN = 'secret-value';
  await assert.rejects(ingest(remote, env, async () => new Response(env.FIGMA_TOKEN, { status: 429 })),
    e => /429/.test(e.message) && !e.message.includes(env.FIGMA_TOKEN));
  await assert.rejects(ingest(remote, env, async () => { throw new Error(env.FIGMA_TOKEN); }),
    e => /request failed/.test(e.message) && !e.message.includes(env.FIGMA_TOKEN));
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);
});

test('REST normalizes frame and visible text and keeps authentication on the API host', async t => {
  const { env, dir, read } = fixture(t);
  env.FIGMA_TOKEN = 'secret-value';
  const frame = {
    id: '12:34', type: 'FRAME', absoluteBoundingBox: { x: 100, y: -30, width: 320, height: 240 },
    itemSpacing: 0, layoutMode: 'VERTICAL', paddingLeft: 16, cornerRadius: 4,
    children: [
      { id: 'hidden', visible: false },
      { id: 'label', type: 'TEXT', style: { fontFamily: 'Inter', fontSize: 14, lineHeightPx: 20 },
        absoluteBoundingBox: { x: 116, y: -22, width: 32, height: 20 },
        fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 }, opacity: 0.5 }] },
    ],
  };
  const calls = [];
  const replies = [
    Response.json({ nodes: { '12:34': { document: frame } } }),
    Response.json({ images: { '12:34': 'https://images.example/frame.png' } }),
    new Response(png),
  ];
  await ingest(remote, env, async (url, opts) => {
    calls.push([url, opts.headers, opts.redirect]);
    return replies.shift();
  });
  const auth = { 'X-Figma-Token': env.FIGMA_TOKEN };
  assert.deepEqual(calls, [
    ['https://api.figma.com/v1/files/Key1/nodes?ids=12%3A34', auth, 'error'],
    ['https://api.figma.com/v1/images/Key1?ids=12%3A34&format=png&scale=2', auth, 'error'],
    ['https://images.example/frame.png', {}, 'error'],
  ]);
  const spec = read();
  assert.deepEqual(spec.viewport, { width: 320, height: 240 });
  assert.equal(spec.nodes.length, 2);
  assert.deepEqual(spec.nodes[0].style, { layoutMode: 'VERTICAL', gap: 0, paddingLeft: 16, borderRadius: 4 });
  assert.deepEqual(spec.nodes[1].box, { x: 16, y: 8, width: 32, height: 20 });
  assert.deepEqual(spec.nodes[1].style, { fontFamily: 'Inter', fontSize: 14, lineHeight: 20, color: '#ff000080' });
  assert.ok(!JSON.stringify(spec).includes(env.FIGMA_TOKEN));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'figma')).sort(), ['design-spec.json', 'reference.png']);
});
