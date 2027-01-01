import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { esc } from './report-builder.mjs';

const NA = '—';
const amount = value => Number.isFinite(value) && value >= 0 ? value : null;
const percent = (n, total) => total > 0 ? (100 * n / total).toFixed(1) + '%' : NA;
const norm = value => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

function runIds(value) {
  const ids = typeof value === 'string' ? value.split(',').map(s => s.trim()) : [];
  if (ids.length < 2 || ids.length > 3 || new Set(ids).size !== ids.length)
    throw new Error('--runs requires two or three distinct run IDs');
  for (const id of ids) {
    if (!/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(id) || id.endsWith('.') ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id))
      throw new Error('Invalid run ID: ' + id);
  }
  return ids;
}

function observe(r, e) {
  switch (e.event) {
    case 'run_start': r.start = e; break;
    case 'run_end': r.wall = amount(e.wall_ms); break;
    case 'llm_usage': r.usage = e; break; // Cumulative snapshots, not deltas.
    case 'step':
      r.steps++;
      if (e.action_ok !== false) r.ok++;
      r.ax += amount(e.axtree_pruned_chars) ?? 0;
      r.shots += amount(e.screenshot_tiles) || (e.screenshot_taken ? 1 : 0);
      r.bytes += amount(e.screenshot_bytes) ?? 0;
      break;
    case 'feedback':
      if (e.verdict === 'fn') r.fn++;
      else if (e.finding_id && ['tp', 'fp'].includes(e.verdict)) r.verdicts.set(e.finding_id, e.verdict);
      break;
    case 'finding': {
      const selector = String(e.selector ?? '').trim(), title = String(e.title ?? '').trim();
      if (!selector && !title) break;
      const key = JSON.stringify([norm(e.category), selector ? 'selector' : 'title', selector || norm(title)]);
      if (!r.findings.has(key)) r.findings.set(key, [e.category, title, selector].filter(Boolean).join(' · '));
      break;
    }
  }
}

function metrics(r) {
  const llm = r.usage ?? {};
  const input = amount(llm.input_tokens), cache = amount(llm.cache_read_tokens), output = amount(llm.output_tokens);
  const verdicts = [...r.verdicts.values()], tp = verdicts.filter(v => v === 'tp').length, fp = verdicts.length - tp;
  return {
    Arm: r.start.arm, Resolution: r.start.media_resolution, 'Git commit': r.start.git_commit,
    'Steps (OK)': r.steps + ' (' + percent(r.ok, r.steps) + ')', 'Wall time (ms)': r.wall,
    'AXTree chars (pruned)': r.ax,
    'Screenshots (count / KiB)': r.start.arm === 'dom_only' ? '0 / 0' : r.shots + ' / ' + Number((r.bytes / 1024).toFixed(1)),
    'Uncached input': input, 'Cache hit': input !== null && cache !== null ? percent(cache, input + cache) : NA,
    'Output tokens': output, 'TP / FP / FN': [tp, fp, r.fn].join(' / '), Precision: percent(tp, tp + fp),
    'Tokens/TP': tp && input !== null && output !== null ? Math.round((input + output) / tp) : NA,
  };
}

function reportLink(data, out, id) {
  const report = path.join(data, 'runs', id, 'report.html');
  const relative = path.relative(path.dirname(out), report);
  // Only link an existing, regular report inside this run. Never open it or any screenshot.
  if (path.isAbsolute(relative) ||
      !fs.lstatSync(path.join(data, 'runs'), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(path.dirname(report), { throwIfNoEntry: false })?.isDirectory() ||
      !fs.lstatSync(report, { throwIfNoEntry: false })?.isFile()) return esc(id);
  const url = './' + relative.split(path.sep).map(encodeURIComponent).join('/');
  return '<a href="' + esc(url) + '">' + esc(id) + '</a>';
}

function overlap(runs) {
  const entries = new Map();
  for (const r of runs) for (const [key, label] of r.findings) {
    if (!entries.has(key)) entries.set(key, { label, ids: [] });
    entries.get(key).ids.push(r.id);
  }
  const groups = new Map();
  for (const { label, ids } of entries.values()) {
    const group = (ids.length === 1 ? 'Only: ' : 'Shared: ') + ids.join(', ');
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push('<li>' + esc(label) + '</li>');
  }
  return [...groups].map(([group, items]) => '<h3>' + esc(group) + '</h3><ul>' + items.join('') + '</ul>').join('\n') ||
    '<p>No findings recorded.</p>';
}

export async function buildComparison(data, value, output) {
  const ids = runIds(value);
  if (output !== undefined && (typeof output !== 'string' || path.extname(output).toLowerCase() !== '.html'))
    throw new Error('--out must name a new .html file');
  const out = output === undefined ? path.join(data, 'compare.html') : path.resolve(output);
  const byId = new Map(ids.map(id => [id, { id, steps: 0, ok: 0, ax: 0, shots: 0, bytes: 0,
    fn: 0, verdicts: new Map(), findings: new Map() }]));
  const file = path.join(data, 'telemetry.jsonl');
  if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('No run telemetry found');
  const lines = createInterface({ input: fs.createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; } // Same tolerance for partial records as stats.
    const r = byId.get(e?.run_id);
    if (r) observe(r, e);
  }
  const runs = [...byId.values()];
  for (const r of runs) if (!r.start) throw new Error('Unknown run ID: ' + r.id);
  const values = runs.map(metrics);
  const header = runs.map(r => '<th scope="col">' + reportLink(data, out, r.id) + '</th>').join('');
  const rows = Object.keys(values[0]).map(k => '<tr><th scope="row">' + esc(k) + '</th>' +
    values.map(v => '<td>' + esc(v[k] ?? NA) + '</td>').join('') + '</tr>').join('\n');
  const differs = key => new Set(runs.map(r => r.start[key])).size > 1;
  const warnings = [differs('git_commit') && 'Different git commits', differs('target_url') && 'Different target URLs']
    .filter(Boolean).map(s => '<strong class="warn">' + s + '</strong>').join(' ');
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
    '<title>QA run comparison</title><style>body{font:1rem system-ui;margin:2rem auto;max-width:64rem;padding:0 1rem}' +
    'table{border-collapse:collapse}th,td{padding:.4rem .8rem;text-align:left;border:1px solid #bbb}th{background:#eee}' +
    'section{overflow-x:auto}.warn{display:inline-block;background:#ffe8b7;color:#573a00;padding:.3rem .6rem;border-radius:.4rem}</style>' +
    '<main><h1>QA run comparison</h1>' + warnings + '<section><table><thead><tr><th scope="col">Metric</th>' + header +
    '</tr></thead><tbody>' + rows + '</tbody></table></section><p>— means unavailable or not applicable.</p>' +
    '<h2>Finding overlap</h2><p>Findings match by category and exact trimmed selector, or by category and title if no selector is recorded. ' +
    'Categories and fallback titles ignore case and repeated whitespace. Repeated keys in one run count once.</p>' +
    overlap(runs) + '</main></html>\n';
  fs.writeFileSync(out, html, { flag: 'wx' }); // Never replace a source report, telemetry, or existing comparison.
  return out;
}
