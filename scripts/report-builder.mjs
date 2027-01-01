#!/usr/bin/env node
/**
 * Self-contained offline HTML report builder for gstack-ui-qa runs.
 * Renders Midscene-inspired timeline, screenshots, Layer-1 probe results,
 * Host-neutral token/cache/TTFT cost card, and interactive TP/FP dogfood labeling.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        out[key] = true;
      } else {
        out[key] = next;
        i++;
      }
    }
  }
  return out;
}

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtInt(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '-';
  return Number(n).toLocaleString('en-US');
}

function fmtPct(v) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '-';
  return `${(Number(v) * 100).toFixed(1)}%`;
}

function readTelemetry(dataDir) {
  const fp = path.join(dataDir, 'telemetry.jsonl');
  if (!fs.existsSync(fp)) return [];
  const lines = fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean);
  const events = [];
  for (const line of lines) {
    try {
      events.push(JSON.parse(line));
    } catch {
      // skip malformed line
    }
  }
  return events;
}

function toRelImg(runDir, imgPath) {
  if (!imgPath) return null;
  if (!fs.existsSync(imgPath)) return null;
  const rel = path.relative(runDir, imgPath);
  if (!rel.startsWith('..')) return rel.replace(/\\/g, '/');
  return 'file://' + imgPath;
}

// A comparison is portable only when both images live in the run directory.
export function runImagePath(runDir, imagePath) {
  if (typeof imagePath !== 'string' || !imagePath) return null;
  const inside = (parent, child) => {
    const rel = path.relative(parent, child);
    return rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  };
  const full = path.resolve(runDir, imagePath);
  if (!inside(runDir, full)) return null;
  try {
    const realRoot = fs.realpathSync(runDir);
    const realFile = fs.realpathSync(full);
    if (!inside(realRoot, realFile) || !fs.statSync(realFile).isFile()) return null;
    return path.relative(realRoot, realFile).split(path.sep).join('/');
  } catch {
    return null;
  }
}

function comparisonHtml(runDir, arm, event, liveImage) {
  if (arm === 'dom_only' || event.arm === 'dom_only') return '';
  const live = runImagePath(runDir, liveImage);
  const reference = runImagePath(runDir, event.figma_screenshot);
  if (!live || !reference) return '';
  const url = (relative) => esc(relative.split('/').map(encodeURIComponent).join('/'));
  const count = event.figma_spec_diff_count;
  const summary = Number.isSafeInteger(count) && count >= 0
    ? `<span class="submeta">${fmtInt(count)} design differences</span>` : '';
  return `<div class="comparison" data-mode="side">
    <div class="comparison-controls">
      <label>Comparison
        <select class="comparison-mode">
          <option value="side">Side by side</option>
          <option value="swipe">Swipe slider</option>
          <option value="onion">Onion skin</option>
        </select>
      </label>
      <label class="comparison-adjust" hidden>
        <span class="comparison-adjust-label">Reveal Figma reference</span>
        <input type="range" min="0" max="100" value="50">
      </label>
      ${summary}
    </div>
    <div class="comparison-images">
      <figure class="comparison-live">
        <figcaption>Live screenshot</figcaption><img src="${url(live)}" alt="Live screenshot">
      </figure>
      <figure class="comparison-reference">
        <figcaption>Figma reference</figcaption><img src="${url(reference)}" alt="Figma reference">
      </figure>
    </div>
  </div>`;
}

const RUN_ID_RE = /^[\w-][\w.-]*$/;

export function assertValidRunId(runId) {
  if (typeof runId !== 'string' || !runId || runId === '.' || runId === '..' || !RUN_ID_RE.test(runId)) {
    throw new Error(`Invalid run_id "${String(runId ?? '')}": expected letters, digits, "_", "-", or "." (no path separators or dot-only names).`);
  }
  return runId;
}

export function resolveRunDir(dataDir, runId) {
  assertValidRunId(runId);
  const runsRoot = path.resolve(dataDir, 'runs');
  const runDir = path.resolve(runsRoot, runId);
  if (path.relative(runsRoot, runDir).startsWith('..') || path.isAbsolute(path.relative(runsRoot, runDir)) || runDir === runsRoot) {
    throw new Error(`Invalid run_id "${runId}": resolved path escapes runs directory.`);
  }
  return runDir;
}

export function buildReport(dataDir, runId) {
  const runDir = resolveRunDir(dataDir, runId);
  fs.mkdirSync(runDir, { recursive: true });

  const allEvents = readTelemetry(dataDir).filter((e) => e.run_id === runId);
  const startEv = allEvents.find((e) => e.event === 'run_start') || {};
  const endEv = [...allEvents].reverse().find((e) => e.event === 'run_end') || {};
  const steps = allEvents.filter((e) => e.event === 'step');
  const findings = allEvents.filter((e) => e.event === 'finding');
  const llmEvents = allEvents.filter((e) => e.event === 'llm_usage');
  const latestLlm = llmEvents.length ? llmEvents[llmEvents.length - 1] : null;
  const feedbacks = allEvents.filter((e) => e.event === 'feedback');

  const feedbackByFinding = new Map();
  const missedFns = [];
  for (const fb of feedbacks) {
    if (fb.verdict === 'fn') {
      missedFns.push(fb);
    } else if (fb.finding_id) {
      feedbackByFinding.set(fb.finding_id, fb);
    }
  }

  const totalAxChars = steps.reduce((a, s) => a + (s.axtree_pruned_chars || 0), 0);
  const totalRawAxChars = steps.reduce((a, s) => a + (s.axtree_raw_chars || 0), 0);
  const totalShots = steps.reduce((a, s) => a + (s.screenshot_tiles || (s.screenshot_taken ? 1 : 0)), 0);
  const totalShotBytes = steps.reduce((a, s) => a + (s.screenshot_bytes || 0), 0);
  const okSteps = steps.filter((s) => s.action_ok !== false).length;
  const driverPath = path.join(__dirname, 'qa-driver.mjs');

  const tpCount = [...feedbackByFinding.values()].filter((v) => v.verdict === 'tp').length;
  const fpCount = [...feedbackByFinding.values()].filter((v) => v.verdict === 'fp').length;

  const llmCardHtml = latestLlm
    ? `
      <div class="grid4">
        <div class="metric"><div class="label">Model</div><div class="val small">${esc(latestLlm.model)}</div></div>
        <div class="metric"><div class="label">Uncached Input</div><div class="val">${fmtInt(latestLlm.input_tokens)}</div></div>
        <div class="metric"><div class="label">Cache Read (${fmtPct(latestLlm.cache_hit_rate)})</div><div class="val">${fmtInt(latestLlm.cache_read_tokens)}</div></div>
        <div class="metric"><div class="label">Output Tokens</div><div class="val">${fmtInt(latestLlm.output_tokens)}</div></div>
      </div>
      <div class="submeta">
        Source: <b>${esc(latestLlm.host || latestLlm.source || "Unspecified")}</b> ·
        Turns: <b>${fmtInt(latestLlm.turns)}</b> ·
        Avg Turn: <b>${latestLlm.avg_turn_ms ?? '-'} ms</b> ·
        P95 Turn: <b>${latestLlm.p95_turn_ms ?? '-'} ms</b> ·
        Image Reads: <b>${fmtInt(latestLlm.image_read_steps)}</b> ·
        Post/Pre Image Turn Ratio: <b>${latestLlm.ttft_image_ratio ? latestLlm.ttft_image_ratio + 'x' : '-'}</b> ·
        Conv: <code>${esc(latestLlm.conversation_id)}</code>
      </div>`
    : `<div class="muted">Token usage has not been reported by a host parser yet. For supported hosts, optionally backfill with: <code>python3 ${esc(path.join(__dirname, 'sync-tokens-hook.py'))} backfill</code></div>`;

  const findingsHtml = findings.length
    ? findings
        .map((f) => {
          const fb = feedbackByFinding.get(f.finding_id);
          const relImg = toRelImg(runDir, f.screenshot);
          const tpCmd = `node ${driverPath} label --run ${runId} --finding ${f.finding_id} --verdict tp`;
          const fpCmd = `node ${driverPath} label --run ${runId} --finding ${f.finding_id} --verdict fp`;
          return `
            <div class="card finding sev-${esc(f.severity)}" data-fid="${esc(f.finding_id)}">
              <div class="row">
                <div>
                  <span class="badge id">${esc(f.finding_id)}</span>
                  <span class="badge sev-${esc(f.severity)}">${esc(f.severity)}</span>
                  <span class="badge cat">${esc(f.category)}</span>
                  <span class="badge src">${esc(f.source)}</span>
                  ${fb ? `<span class="badge verdict-${esc(fb.verdict)}">LABELED: ${esc(fb.verdict.toUpperCase())}</span>` : ''}
                </div>
                <div class="actions">
                  <button onclick="copyCmd('${esc(tpCmd)}', this)">Copy TP</button>
                  <button onclick="copyCmd('${esc(fpCmd)}', this)">Copy FP</button>
                </div>
              </div>
              <h4>${esc(f.title)}</h4>
              ${f.detail ? `<p>${esc(f.detail)}</p>` : ''}
              ${f.selector ? `<div class="submeta">Selector: <code>${esc(f.selector)}</code></div>` : ''}
              ${comparisonHtml(runDir, startEv.arm, f, f.screenshot) || (relImg ? `<div class="thumb"><a href="${esc(relImg)}" target="_blank"><img src="${esc(relImg)}" alt="${esc(f.finding_id)}"></a></div>` : '')}
            </div>`;
        })
        .join('\n')
    : `<div class="card muted">No defects recorded in this run.</div>`;

  const stepsHtml = steps
    .map((s) => {
      const relImg = toRelImg(runDir, s.screenshot_path);
      const probe = s.probe_summary || null;
      return `
        <div class="card step ${s.action_ok === false ? 'step-fail' : ''}">
          <div class="row">
            <div>
              <span class="badge id">#${s.step_idx}</span>
              <b>${esc(s.action)}</b>
              <code>${esc((s.args || []).join(' '))}</code>
              ${s.action_ok === false ? '<span class="badge sev-high">FAILED</span>' : '<span class="badge ok">OK</span>'}
            </div>
            <div class="submeta">
              ${s.browser_ms ?? 0}ms ·
              AXTree: ${fmtInt(s.axtree_pruned_chars)} chars${s.axtree_raw_chars ? ` (raw ${fmtInt(s.axtree_raw_chars)})` : ''} ·
              Shot: ${s.screenshot_taken ? `${Math.round((s.screenshot_bytes || 0) / 1024)} KB` : 'none'}
            </div>
          </div>
          ${s.error ? `<pre class="err">${esc(s.error)}</pre>` : ''}
          ${
            probe
              ? `<div class="probe-line">
                  Probes: overflow=${probe.horizontalOverflowCount ?? 0} (page=${probe.horizontalPageOverflowPx ?? 0}px),
                  clip=${probe.textClippingCount ?? 0},
                  overlap=${probe.overlapCount ?? 0},
                  rawKeys=${probe.rawI18nKeyCount ?? 0},
                  uninterp=${probe.uninterpolatedCount ?? 0},
                  brokenImg=${probe.brokenImageCount ?? 0},
                  lowContrast=${probe.lowContrastCount ?? 0},
                  consoleErr=${s.console_error_count ?? 0},
                  httpErr=${s.http_error_count ?? 0}
                </div>`
              : ''
          }
          ${comparisonHtml(runDir, startEv.arm, s, s.screenshot_path) || (relImg ? `<div class="thumb"><a href="${esc(relImg)}" target="_blank"><img src="${esc(relImg)}" alt="step-${s.step_idx}"></a></div>` : '')}
        </div>`;
    })
    .join('\n');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>GStack UI QA Report — ${esc(runId)}</title>
<style>
  :root { --bg:#0f1115; --card:#171a21; --border:#272c38; --text:#e6e9ef; --muted:#9aa3b2; --accent:#5b9cf6; --ok:#3fb950; --warn:#d29922; --err:#f85149; }
  * { box-sizing: border-box; }
  body { margin:0; padding:24px; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; background:var(--bg); color:var(--text); line-height:1.5; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  h1,h2,h3,h4 { margin: 0 0 8px; }
  h2 { margin-top: 28px; font-size: 18px; border-bottom: 1px solid var(--border); padding-bottom: 6px; }
  code { background:#101319; padding:2px 6px; border-radius:4px; font-size:12px; color:#c9d1d9; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:10px; padding:14px 16px; margin-bottom:12px; }
  .grid4 { display:grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap:10px; margin:10px 0; }
  .metric { background:#101319; border:1px solid var(--border); border-radius:8px; padding:10px 12px; }
  .metric .label { font-size:12px; color:var(--muted); }
  .metric .val { font-size:20px; font-weight:700; margin-top:2px; }
  .metric .val.small { font-size:14px; word-break:break-all; }
  .row { display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap; }
  .badge { display:inline-block; padding:2px 8px; border-radius:99px; font-size:11px; font-weight:600; margin-right:4px; background:#232836; color:var(--text); }
  .badge.id { background:#20304d; color:#8ec2ff; }
  .badge.sev-high { background:#451a1d; color:#ff8080; }
  .badge.sev-medium { background:#3d2f12; color:#f2c96b; }
  .badge.sev-low { background:#1d2e24; color:#7ee787; }
  .badge.ok { background:#183322; color:#7ee787; }
  .badge.verdict-tp { background:#17472a; color:#7ee787; }
  .badge.verdict-fp { background:#4c1d1f; color:#ff9393; }
  .submeta, .muted { font-size:12px; color:var(--muted); margin-top:4px; }
  .probe-line { font-size:12px; color:#b6c2d9; margin-top:6px; font-family: ui-monospace, monospace; }
  .thumb { margin-top:10px; }
  .thumb img { max-width:100%; max-height:420px; border-radius:6px; border:1px solid var(--border); background:#000; }
  .comparison { margin-top:10px; --comparison-position:50%; --comparison-opacity:.5; }
  .comparison-controls { display:flex; flex-wrap:wrap; align-items:center; gap:10px; margin-bottom:8px; }
  .comparison-controls label { display:flex; align-items:center; gap:6px; flex-wrap:wrap; font-size:12px; }
  .comparison-controls [hidden] { display:none; }
  .comparison-controls select { max-width:100%; color:var(--text); background:var(--card); padding:4px; }
  .comparison-adjust input { max-width:100%; accent-color:var(--accent); }
  .comparison-images { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
  .comparison-images figure { margin:0; min-width:0; }
  .comparison-images figcaption { color:var(--muted); font-size:12px; }
  .comparison-images img { display:block; width:100%; max-height:420px; object-fit:contain; background:#101319; }
  .comparison:not([data-mode="side"]) .comparison-images { position:relative; grid-template-columns:minmax(0,1fr); aspect-ratio:16/9; max-height:420px; }
  .comparison:not([data-mode="side"]) figure { position:absolute; inset:0; }
  .comparison:not([data-mode="side"]) figcaption { display:none; }
  .comparison:not([data-mode="side"]) img { height:100%; }
  .comparison[data-mode="swipe"] .comparison-images { cursor:ew-resize; touch-action:pan-y; user-select:none; }
  .comparison[data-mode="swipe"] .comparison-reference { clip-path:inset(0 calc(100% - var(--comparison-position)) 0 0); }
  .comparison[data-mode="swipe"] .comparison-images::after { content:''; position:absolute; inset:0 auto 0 var(--comparison-position); width:2px; background:var(--accent); pointer-events:none; }
  .comparison[data-mode="onion"] .comparison-reference { opacity:var(--comparison-opacity); }
  .err { background:#2a1215; color:#ff9b9b; padding:8px; border-radius:6px; overflow:auto; font-size:12px; }
  button { background:#242b3a; color:var(--text); border:1px solid var(--border); border-radius:6px; padding:4px 10px; font-size:12px; cursor:pointer; }
  button:hover { border-color:var(--accent); }
  .step-fail { border-color: var(--err); }
</style>
</head>
<body>
<div class="wrap">
  <h1>GStack UI QA Report</h1>
  <div class="submeta">
    Run: <code>${esc(runId)}</code> ·
    Target: <code>${esc(startEv.target_url || '-')}</code> ·
    Commit: <code>${esc(startEv.git_commit || '-')}</code> ·
    Arm: <span class="badge id">${esc(startEv.arm || '-')}</span> ·
    Resolution: <span class="badge">${esc(startEv.media_resolution || '-')}</span> ·
    Status: <span class="badge ok">${esc(endEv.status || 'in_progress')}</span>
  </div>

  <h2>Browser & Payload Telemetry</h2>
  <div class="grid4">
    <div class="metric"><div class="label">Steps (OK / Total)</div><div class="val">${okSteps} / ${steps.length}</div></div>
    <div class="metric"><div class="label">Wall Time</div><div class="val">${endEv.wall_ms ? (endEv.wall_ms / 1000).toFixed(1) + 's' : '-'}</div></div>
    <div class="metric"><div class="label">Pruned AXTree Chars</div><div class="val">${fmtInt(totalAxChars)}</div></div>
    <div class="metric"><div class="label">Screenshots (${Math.round(totalShotBytes / 1024)} KB)</div><div class="val">${totalShots}</div></div>
  </div>
  ${totalRawAxChars ? `<div class="submeta">Raw AXTree Chars measured: <b>${fmtInt(totalRawAxChars)}</b></div>` : ''}

  <h2>Model Token & Latency Ledger</h2>
  <div class="card">${llmCardHtml}</div>

  <h2>Findings (${findings.length} reported · TP: ${tpCount} · FP: ${fpCount} · Missed FN: ${missedFns.length})</h2>
  ${findingsHtml}
  ${
    missedFns.length
      ? `<div class="card"><h4>Missed Bugs Recorded (FN)</h4><ul>${missedFns.map((m) => `<li><code>${esc(m.category || '-')}</code> ${esc(m.title || m.note || '')}</li>`).join('')}</ul></div>`
      : ''
  }

  <h2>Step Timeline (${steps.length})</h2>
  ${stepsHtml || '<div class="card muted">No steps logged.</div>'}
</div>
<script>
for (const comparison of document.querySelectorAll('.comparison')) {
  const mode = comparison.querySelector('.comparison-mode');
  const adjustment = comparison.querySelector('.comparison-adjust');
  const label = comparison.querySelector('.comparison-adjust-label');
  const range = adjustment.querySelector('input');
  const updatePosition = () => {
    comparison.style.setProperty('--comparison-position', range.value + '%');
    comparison.style.setProperty('--comparison-opacity', Number(range.value) / 100);
  };
  mode.addEventListener('change', () => {
    comparison.dataset.mode = mode.value;
    adjustment.hidden = mode.value === 'side';
    label.textContent = mode.value === 'onion' ? 'Figma reference opacity' : 'Reveal Figma reference';
  });
  range.addEventListener('input', updatePosition);
  const images = comparison.querySelector('.comparison-images');
  const moveDivider = (event) => {
    const rect = images.getBoundingClientRect();
    range.value = Math.max(0, Math.min(100, Math.round(100 * (event.clientX - rect.left) / rect.width)));
    updatePosition();
  };
  images.addEventListener('pointerdown', (event) => {
    if (mode.value !== 'swipe' || event.button !== 0) return;
    event.preventDefault();
    images.setPointerCapture(event.pointerId);
    moveDivider(event);
  });
  images.addEventListener('pointermove', (event) => {
    if (mode.value === 'swipe' && images.hasPointerCapture(event.pointerId)) moveDivider(event);
  });
  updatePosition();
}
function copyCmd(cmd, btn) {
  navigator.clipboard.writeText(cmd).then(() => {
    const old = btn.textContent;
    btn.textContent = 'Copied!';
    setTimeout(() => (btn.textContent = old), 1200);
  });
}
</script>
</body>
</html>`;

  const outPath = path.join(runDir, 'report.html');
  fs.writeFileSync(outPath, html, 'utf8');
  return outPath;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = args['data-dir'] || process.env.QA_DATA_DIR || path.join(__dirname, '..', 'data');
  if (!args.run) {
    console.error('Usage: report-builder.mjs --run <run_id> [--data-dir <dir>]');
    process.exit(1);
  }
  const out = buildReport(dataDir, args.run);
  console.log(out);
}
