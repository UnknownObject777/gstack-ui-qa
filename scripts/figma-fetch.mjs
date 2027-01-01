#!/usr/bin/env node
// Optional design reference for an existing visual QA run. See docs/figma.md.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const usage = 'Usage: node scripts/figma-fetch.mjs --run ID (--figma-png PATH [--figma-spec PATH] | --figma-url URL)';
const defaultData = fileURLToPath(new URL('../data/', import.meta.url));

function readUrl(input) {
  try { return new URL(input); } catch { return null; }
}

export function parseFigmaUrl(input) {
  const url = readUrl(input);
  const key = url?.pathname.match(/^\/(?:file|design|proto)\/([a-zA-Z0-9_-]+)(?:\/|$)/)?.[1];
  const id = url?.searchParams.get('node-id');
  if (!key || url.protocol !== 'https:' || !['www.figma.com', 'figma.com'].includes(url.host)
      || !/^\d+[:-]\d+$/.test(id)) {
    throw new Error('Expected a Figma design link with a node-id such as 12-34');
  }
  return { fileKey: key, nodeId: id.replace('-', ':') };
}

function solid(paints) {
  const paint = paints?.find(p => p.visible !== false);
  if (paint?.type !== 'SOLID') return;
  const { r, g, b, a = 1 } = paint.color;
  const alpha = a * (paint.opacity ?? 1);
  const channels = alpha === 1 ? [r, g, b] : [r, g, b, alpha];
  return '#' + channels.map(n => Math.round(n * 255).toString(16).padStart(2, '0')).join('');
}

export function normalizeFrame(frame) {
  const origin = frame?.absoluteBoundingBox;
  if (!origin) throw new Error('Figma node has no frame bounds');
  const nodes = [];
  function visit(n) {
    if (n.visible === false) return;
    const b = n.absoluteBoundingBox;
    const t = n.style ?? {};
    const style = {
      fontFamily: t.fontFamily,
      fontWeight: t.fontWeight,
      fontSize: t.fontSize,
      lineHeight: t.lineHeightPx,
      letterSpacing: t.letterSpacing,
      [n.type === 'TEXT' ? 'color' : 'backgroundColor']: solid(n.fills),
      borderColor: solid(n.strokes),
      borderRadius: n.rectangleCornerRadii ?? n.cornerRadius,
      layoutMode: n.layoutMode,
      gap: n.itemSpacing,
      paddingTop: n.paddingTop, paddingRight: n.paddingRight,
      paddingBottom: n.paddingBottom, paddingLeft: n.paddingLeft,
    };
    const box = b && { x: b.x - origin.x, y: b.y - origin.y, width: b.width, height: b.height };
    nodes.push({ id: n.id, name: n.name, type: n.type, box, style });
    n.children?.forEach(visit);
  }
  visit(frame);
  return { viewport: { width: origin.width, height: origin.height }, nodes };
}

function validate(spec) {
  const positive = n => Number.isFinite(n) && n > 0;
  if (!positive(spec?.viewport?.width) || !positive(spec.viewport.height) || !Array.isArray(spec.nodes)) {
    throw new Error('Expected positive viewport.width and viewport.height and a nodes array');
  }
  const ids = new Set();
  for (const n of spec.nodes) {
    if (typeof n?.id !== 'string' || !n.id || ids.has(n.id)
        || (n.selector !== undefined && typeof n.selector !== 'string')
        || (n.box !== undefined && !['x', 'y', 'width', 'height'].every(k => Number.isFinite(n.box?.[k])))
        || (n.style !== undefined && (!n.style || typeof n.style !== 'object' || Array.isArray(n.style)))) {
      throw new Error('Invalid design node or duplicate node id');
    }
    ids.add(n.id);
  }
}

async function request(fetchFn, url, token) {
  const failure = new Error('Figma request failed. Check connectivity and retry.');
  // Never echo network exceptions, API response bodies or signed image URLs.
  const response = await fetchFn(url, {
    headers: token ? { 'X-Figma-Token': token } : {},
    redirect: 'error', signal: AbortSignal.timeout(30000),
  }).catch(() => { throw failure; });
  if (response.status === 429) throw new Error('Figma rate limit (429). Retry later.');
  if (!response.ok) throw new Error('Figma returned HTTP ' + response.status);
  try {
    return token ? await response.json() : Buffer.from(await response.arrayBuffer());
  } catch {
    throw failure;
  }
}

async function download(input, token, fetchFn) {
  const { fileKey, nodeId } = parseFigmaUrl(input);
  if (!token) throw new Error('Set FIGMA_TOKEN to fetch a design from Figma');
  const query = 'ids=' + encodeURIComponent(nodeId);
  const file = await request(fetchFn, `https://api.figma.com/v1/files/${fileKey}/nodes?${query}`, token);
  const spec = normalizeFrame(file?.nodes?.[nodeId]?.document);
  const render = await request(fetchFn, `https://api.figma.com/v1/images/${fileKey}?${query}&format=png&scale=2`, token);
  const image = readUrl(render?.images?.[nodeId]);
  if (image?.protocol !== 'https:') throw new Error('No HTTPS image export for the selected node');
  return { png: await request(fetchFn, image.href), spec };
}

export async function ingest(argv, env = process.env, fetchFn = fetch) {
  const { values: flags } = parseArgs({
    args: argv,
    options: Object.fromEntries(['run', 'figma-png', 'figma-spec', 'figma-url'].map(k => [k, { type: 'string' }])),
  });
  const { run, 'figma-png': local, 'figma-spec': json, 'figma-url': url } = flags;
  if (!run || !/^[\w-][\w.-]*$/.test(run) || !!local === !!url || (json && !local)) throw new Error(usage);
  const root = path.resolve(env.QA_DATA_DIR || defaultData);
  const dir = path.join(root, 'runs', run);
  const statePath = path.join(dir, 'state.json');
  if (fs.realpathSync(statePath) !== path.join(fs.realpathSync(root), 'runs', run, 'state.json')) {
    throw new Error('Run must be inside the data directory');
  }
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  if (state.run_id !== run || !['hybrid', 'vision_only'].includes(state.arm)) {
    throw new Error('Expected a matching hybrid or vision_only run');
  }
  const dest = path.join(dir, 'figma');
  if (fs.lstatSync(dest, { throwIfNoEntry: false })) throw new Error('Figma reference already exists');

  const { png, spec } = local
    ? { png: fs.readFileSync(local), spec: json ? JSON.parse(fs.readFileSync(json, 'utf8')) : undefined }
    : await download(url, env.FIGMA_TOKEN, fetchFn);
  if (png.length < 33 || png.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') {
    throw new Error('Expected a PNG reference with an IHDR header');
  }
  const design = local && !json
    ? { viewport: { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }, nodes: [] }
    : spec;
  validate(design);
  const temp = fs.mkdtempSync(path.join(dir, '.figma-'));
  try {
    fs.writeFileSync(path.join(temp, 'reference.png'), png);
    fs.writeFileSync(path.join(temp, 'design-spec.json'), JSON.stringify(design, null, 2) + '\n');
    fs.renameSync(temp, dest);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
  return { run_id: run, directory: dest, viewport: design.viewport, nodes: design.nodes.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes('--help')) console.log(usage);
    else console.log(JSON.stringify(await ingest(process.argv.slice(2))));
  } catch (error) {
    console.error(error.code?.startsWith('ERR_PARSE_ARGS') ? usage : error.message);
    process.exitCode = 1;
  }
}
