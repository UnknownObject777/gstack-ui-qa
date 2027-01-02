import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Serialized into the inspected page. Only send selectors, never the design baseline.
async function measure(selectors, strict) {
  await document.fonts.ready;
  return {
    viewport: { width: innerWidth, height: innerHeight },
    nodes: selectors.map(selector => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const css = getComputedStyle(el);
      const { width, height } = el.getBoundingClientRect();
      let background = css.backgroundColor;
      for (let p = el.parentElement; p && background === 'rgba(0, 0, 0, 0)'; p = p.parentElement) {
        background = getComputedStyle(p).backgroundColor;
      }
      return {
        width, height, background, text: strict ? el.textContent : undefined,
        style: Object.fromEntries([
          'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing',
          'color', 'backgroundColor', 'borderTopColor', 'rowGap', 'columnGap',
          ...['Top', 'Right', 'Bottom', 'Left'].map(side => 'padding' + side),
          ...['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].map(side => 'border' + side + 'Radius'),
        ].map(key => [key, css[key]])),
      };
    }),
  };
}

function rgba(value) {
  if (/^#([a-f0-9]{6}|[a-f0-9]{8})$/i.test(value)) {
    const bytes = value.slice(1).match(/../g).map(x => parseInt(x, 16));
    return bytes.length === 3 ? [...bytes, 255] : bytes;
  }
  const m = /^rgba?\((\d+), *(\d+), *(\d+)(?:, *([\d.]+))?\)$/.exec(value);
  return m && [+m[1], +m[2], +m[3], Math.round((m[4] ?? 1) * 255)];
}

function luminance(bytes) {
  const [r, g, b] = bytes.map(x => x / 255).map(x =>
    x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function compare(spec, live, { px = 2, color = 0, contrast = 4.5, strict = false } = {}) {
  const findings = [];
  let selector = ':root';
  function report(property, expected, actual, delta = null, severity = 'medium') {
    findings.push({ selector, property, expected, actual, delta, severity,
      source: 'dom_probe', category: 'layout_hard', title: selector + ': ' + property });
  }
  function check(key, expected, actual, tolerance = px) {
    if (expected == null) return;
    if (typeof expected === 'number' && typeof actual === 'string' && /^-?[\d.]+(px)?$/.test(actual)) {
      actual = parseFloat(actual);
    }
    const delta = Number.isFinite(actual) && Number.isFinite(expected) ? Math.abs(expected - actual) : null;
    if (delta === null ? expected !== actual : delta > tolerance) report(key, expected, actual, delta);
  }
  for (const key of ['width', 'height']) check('viewport.' + key, spec.viewport[key], live.viewport[key]);
  spec.nodes.forEach((node, i) => {
    selector = node.selector;
    const el = live.nodes[i];
    if (!el) return report('element', 'present', null, null, 'high');
    const design = node.style ?? {};
    const css = el.style;
    for (const key of ['width', 'height']) check(key, node.box?.[key], el[key]);
    for (const key of ['fontSize', 'lineHeight', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft']) {
      check(key, design[key], css[key]);
    }
    check('fontFamily', design.fontFamily, css.fontFamily.split(',')[0].trim().replace(/^["']|["']$/g, ''));
    check('fontWeight', design.fontWeight, css.fontWeight, 0);
    check('letterSpacing', design.letterSpacing, css.letterSpacing === 'normal' ? 0 : css.letterSpacing);
    const gap = design.layoutMode === 'VERTICAL' ? 'rowGap' : 'columnGap';
    check(gap, design.gap, css[gap]);
    ['TopLeft', 'TopRight', 'BottomRight', 'BottomLeft'].forEach((corner, j) => {
      const key = 'border' + corner + 'Radius';
      check(key, Array.isArray(design.borderRadius) ? design.borderRadius[j] : design.borderRadius, css[key]);
    });
    if (strict) check('text', node.text, el.text);
    for (const key of ['color', 'backgroundColor', 'borderColor']) {
      if (!design[key]) continue;
      const actual = key === 'borderColor' ? css.borderTopColor : css[key];
      const a = rgba(design[key]), b = rgba(actual);
      const delta = a && b ? Math.max(...a.map((v, j) => Math.abs(v - b[j]))) : null;
      if (delta === null || delta > color) report(key, design[key], actual, delta);
    }
    const fg = rgba(css.color), bg = rgba(el.background);
    if ((node.type === 'TEXT' || design.color) && fg?.[3] === 255 && bg?.[3] === 255) {
      const a = luminance(fg), b = luminance(bg);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < contrast) report('contrast', contrast, ratio, contrast - ratio, 'high');
    }
  });
  return findings;
}

function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    px: { type: 'string' }, color: { type: 'string' }, contrast: { type: 'string' },
    'strict-text': { type: 'boolean' },
  } });
  if (positionals.length !== 1) throw new Error('Usage: figma-diff.mjs design-spec.json [--px 2] [--color 0] [--contrast 4.5] [--strict-text]');
  const options = { strict: !!values['strict-text'] };
  for (const key of ['px', 'color', 'contrast']) {
    if (values[key] === undefined) continue;
    const n = Number(values[key]);
    if (!Number.isFinite(n) || n < 0) throw new Error('Invalid --' + key);
    options[key] = n;
  }
  const spec = JSON.parse(fs.readFileSync(positionals[0], 'utf8'));
  const skipped = spec.nodes.filter(n => !n.selector).map(n => n.id);
  spec.nodes = spec.nodes.filter(n => n.selector);
  const selectors = spec.nodes.map(n => n.selector);
  const bin = process.env.GSTACK_BROWSE_BIN || path.join(os.homedir(), 'src/gstack/browse/dist/browse');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-diff-'));
  try {
    const probe = path.join(dir, 'measure.js');
    fs.writeFileSync(probe, '(' + measure.toString() + ')(' + JSON.stringify(selectors) + ', ' + options.strict + ')');
    const raw = execFileSync(bin, ['eval', probe], { encoding: 'utf8', timeout: 30000, maxBuffer: 16 << 20 });
    const parsed = JSON.parse(stripUntrustedEnvelope(raw));
    const live = typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
    if (live.nodes.length !== selectors.length) throw new Error('Incomplete DOM measurement');
    console.log(JSON.stringify({ skipped, findings: compare(spec, live, options) }, null, 2));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function stripUntrustedEnvelope(text) {
  if (!text) return '';
  return text
    .replace(/^--- BEGIN UNTRUSTED EXTERNAL CONTENT[^\n]*---\n?/gm, '')
    .replace(/\n?--- END UNTRUSTED EXTERNAL CONTENT ---$/gm, '')
    .replace(/^═+ BEGIN UNTRUSTED WEB CONTENT[^\n]*═+\n?/gm, '')
    .replace(/\n?═+ END UNTRUSTED WEB CONTENT ═+$/gm, '')
    .trim();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
