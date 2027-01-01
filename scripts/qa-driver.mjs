#!/usr/bin/env node
/**
 * gstack-ui-qa driver — thin A/B-instrumented wrapper around garrytan/gstack's
 * compiled headless Playwright Chromium daemon (`browse`).
 *
 * Keeps upstream ~/src/gstack untouched (`git pull && bun run build` works
 * conflict-free) while adding:
 *   - Switchable A/B arms: dom_only | vision_only | hybrid
 *   - Media resolution tracking: low | medium | high
 *   - Layer-1 deterministic DOM/i18n/layout/console/network probes
 *   - Append-only telemetry.jsonl joined with AGY transcript.jsonl token usage
 *   - Offline report.html + 3-second TP/FP/FN dogfood labeling + A/B stats
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { showCallouts } from './callouts.mjs';
import { buildReport, runImagePath } from './report-builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.resolve(process.env.QA_DATA_DIR || path.join(PLUGIN_ROOT, 'data'));
const TELEMETRY_FILE = path.join(DATA_DIR, 'telemetry.jsonl');
const TMP_ROOT = path.join(os.tmpdir(), 'gstack-ui-qa');

const VALID_ARMS = new Set(['dom_only', 'vision_only', 'hybrid']);
const VALID_RES = new Set(['low', 'medium', 'high']);

function resolveBrowseBin() {
  const candidates = [
    process.env.GSTACK_BROWSE_BIN,
    path.join(os.homedir(), 'src', 'gstack', 'browse', 'dist', 'browse'),
    path.join(os.homedir(), '.gemini', 'antigravity-cli', 'skills', 'gstack', 'browse', 'dist', 'browse'),
    path.join(os.homedir(), '.claude', 'skills', 'gstack', 'browse', 'dist', 'browse'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`gstack browse binary not found. Checked: ${candidates.join(', ')}`);
}

function ensureDirs(runId = null) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  if (runId) {
    fs.mkdirSync(path.join(DATA_DIR, 'runs', runId), { recursive: true });
    fs.mkdirSync(path.join(TMP_ROOT, runId), { recursive: true });
  }
}

function appendTelemetry(eventObj) {
  ensureDirs();
  const rec = { ts: new Date().toISOString(), ...eventObj };
  fs.appendFileSync(TELEMETRY_FILE, JSON.stringify(rec) + '\n', 'utf8');
  return rec;
}

function runStatePath(runId) {
  return path.join(DATA_DIR, 'runs', runId, 'state.json');
}

function loadRunState(runId) {
  const fp = runStatePath(runId);
  if (!fs.existsSync(fp)) throw new Error(`Unknown run_id: ${runId}`);
  return JSON.parse(fs.readFileSync(fp, 'utf8'));
}

function saveRunState(state) {
  ensureDirs(state.run_id);
  fs.writeFileSync(runStatePath(state.run_id), JSON.stringify(state, null, 2), 'utf8');
}

function getGitCommit(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: dir || process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return 'none';
  }
}

function runBrowse(browseBin, args, timeoutMs = 30000) {
  const t0 = Date.now();
  try {
    const stdout = execFileSync(browseBin, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: stdout.trim(), stderr: '', ms: Date.now() - t0 };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').toString().trim(),
      stderr: (err.stderr || err.message || '').toString().trim(),
      ms: Date.now() - t0,
    };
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

function stabilizePage(browseBin) {
  // Wait for fonts and pause animations/transitions to prevent flaky screenshots
  runBrowse(browseBin, [
    'js',
    `(async () => {
      try { if (document.fonts && document.fonts.ready) await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 1500))]); } catch {}
      if (!document.getElementById('__qa_freeze_css')) {
        const s = document.createElement('style');
        s.id = '__qa_freeze_css';
        s.textContent = '*, *::before, *::after { animation-duration: 0s !important; transition-duration: 0s !important; caret-color: transparent !important; }';
        (document.head || document.documentElement).appendChild(s);
      }
      return 'settled';
    })()`,
  ]);
}

// Network lines look like: GET http://host/fonts/puhuiti-400.woff2 → 200 (152ms, 12B)
// The status is the token after '→' / '->', never digits inside the URL/filename
// (font weights such as 400/500 previously matched the whole-line regex).
export function httpStatusFromNetworkLine(line) {
  const text = String(line);
  const arrow = text.match(/(?:->|→)\s*(\d{3})\b/);
  if (arrow) return Number(arrow[1]);
  // Fallback for lines without '-> <status>': strip URLs, paths and
  // filenames first so digits in them cannot be read as a status.
  const stripped = text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\S*\/\S*/g, ' ')
    .replace(/\S+\.[a-z0-9]+(?:\?\S*)?/gi, ' ');
  const match = stripped.match(/\b([1-5]\d{2})\b/);
  return match ? Number(match[1]) : null;
}

export function filterHttpErrorLines(lines) {
  return lines.filter((line) => {
    const status = httpStatusFromNetworkLine(line);
    return status !== null && status >= 400 && status < 600;
  });
}

function runLayer1Probes(browseBin) {
  const t0 = Date.now();
  const srcProbe = path.join(__dirname, 'dom-probes.js');
  const tmpProbe = path.join(TMP_ROOT, 'dom-probes.js');
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  fs.copyFileSync(srcProbe, tmpProbe);

  const probeRes = runBrowse(browseBin, ['eval', tmpProbe]);
  let domProbe = null;
  if (probeRes.ok && probeRes.stdout) {
    try {
      const cleaned = stripUntrustedEnvelope(probeRes.stdout);
      const parsed = JSON.parse(cleaned);
      domProbe = typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
    } catch {
      domProbe = { parseError: probeRes.stdout.slice(0, 300) };
    }
  }

  const consoleRes = runBrowse(browseBin, ['console', '--errors']);
  const consoleText = consoleRes.ok ? stripUntrustedEnvelope(consoleRes.stdout) : '';
  const consoleLines = consoleText
    ? consoleText
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l && !/^no console/i.test(l) && !/^\(none\)$/i.test(l))
    : [];

  const netRes = runBrowse(browseBin, ['network']);
  const netText = netRes.ok ? stripUntrustedEnvelope(netRes.stdout) : '';
  const httpErrors = filterHttpErrorLines(
    netText ? netText
        .split('\n')
        .map((l) => l.trim())

    : []);

  return {
    probe_ms: Date.now() - t0,
    dom: domProbe,
    console_errors: consoleLines.slice(0, 20),
    console_error_count: consoleLines.length,
    http_errors: httpErrors.slice(0, 20),
    http_error_count: httpErrors.length,
  };
}

function captureSnapshot(browseBin, measureRaw = false, capturePruned = () => runBrowse(browseBin, ['snapshot', '-i', '-c'])) {
  // Every browse snapshot replaces its ref table. Measure raw size first,
  // then leave the exact refs exposed to the caller as the active map.
  let rawChars = null;
  if (measureRaw) {
    const rawRes = runBrowse(browseBin, ['snapshot']);
    if (rawRes.ok) {
      rawChars = stripUntrustedEnvelope(rawRes.stdout).length;
    }
  }
  const prunedRes = capturePruned();
  const prunedText = prunedRes.ok ? stripUntrustedEnvelope(prunedRes.stdout) : '';
  const nodeCount = (prunedText.match(/@[ec]\d+/g) || []).length;
  return {
    ok: prunedRes.ok,
    text: prunedText,
    pruned_chars: prunedText.length,
    raw_chars: rawChars,
    node_count: nodeCount,
    ms: prunedRes.ms,
  };
}

// Runs in the page. Browse uses viewport-relative bounding boxes but renders
// them as absolute body children for a full-page screenshot, then removes them.
// Retain the actual labels from that snapshot, without guessing a DOM/ref map.
export function collectViewportLabels(key) {
  const layer = document.createElement('div');
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText = 'position:fixed;inset:0;overflow:hidden;pointer-events:none;z-index:2147483647';
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const box of record.addedNodes) {
        if (!box.matches?.('div.__browse_annotation__') || !/^@[ec]\d+$/.test(box.textContent)) continue;
        layer.appendChild(box);
      }
    }
  });
  observer.observe(document.body, { childList: true });
  function clear() {
    observer.disconnect();
    layer.remove();
    clearTimeout(timer);
    delete window[key];
  }
  const timer = setTimeout(clear, 60000);
  window[key] = {
    clear,
    show() {
      observer.disconnect();
      if (!layer.childElementCount) return false;
      // Filter the detached layer first. A badge sits above its box and can
      // peek into view even when its control is entirely below the fold.
      for (const box of Array.from(layer.children)) {
        const { top, left, height, width } = box.style;
        const x = parseFloat(left), y = parseFloat(top);
        if (y >= innerHeight || y + parseFloat(height) <= 0 || x >= innerWidth || x + parseFloat(width) <= 0) {
          box.remove();
        } else {
          box.style.boxSizing = 'border-box';
          if (y < 14 && box.firstElementChild) box.firstElementChild.style.top = -y + 'px';
        }
      }
      document.body.appendChild(layer);
      return true;
    },
  };
}

function captureViewportAnnotation(browseBin, snapshotArgs, source, output) {
  const key = JSON.stringify('__qa_labels_' + crypto.randomUUID());
  try {
    const setup = runBrowse(browseBin, ['js', `(${collectViewportLabels})(${key})`]);
    if (!setup.ok) return setup;
    const snapshot = runBrowse(browseBin, [...snapshotArgs, '-o', source]);
    if (!snapshot.ok) return snapshot;
    const shown = runBrowse(browseBin, ['js', `window[${key}]?.show()`]);
    // Keep the compact text and ref map even if the image cannot be captured.
    // Never pass off the full-page intermediate or a failed write as a viewport.
    if (shown.ok && shown.stdout === 'true') {
      const shot = runBrowse(browseBin, ['screenshot', '--viewport', output]);
      if (!shot.ok) fs.rmSync(output, { force: true });
    }
    return snapshot;
  } finally {
    runBrowse(browseBin, ['js', `window[${key}]?.clear()`]);
    fs.rmSync(source, { force: true });
  }
}

function captureScreenshot(browseBin, runId, stepIdx, { annotated = false, fullPage = false, compact = false, viewportLabels = false } = {}) {
  const fileName = annotated ? `step-${String(stepIdx).padStart(2, '0')}-annotated.png` : `step-${String(stepIdx).padStart(2, '0')}.png`;
  const tmpOut = path.join(TMP_ROOT, runId, viewportLabels ? `${crypto.randomUUID()}.png` : fileName);
  const snapshotPath = viewportLabels ? tmpOut + '.source.png' : tmpOut;
  const finalOut = path.join(DATA_DIR, 'runs', runId, fileName);

  const start = Date.now();
  let res;
  if (annotated) {
    // Hybrid callers need one compact snapshot for both the text and labels.
    // Vision-only callers still use the existing annotated screenshot path.
    const args = ['snapshot', '-i', ...(compact ? ['-c'] : []), '-a'];
    res = viewportLabels
      ? captureViewportAnnotation(browseBin, args, snapshotPath, tmpOut)
      : runBrowse(browseBin, [...args, '-o', tmpOut]);
  } else {
    const shotArgs = fullPage ? ['screenshot', tmpOut] : ['screenshot', '--viewport', tmpOut];
    res = runBrowse(browseBin, shotArgs);
  }

  let bytes = 0;
  let savedPath = null;
  if (fs.existsSync(tmpOut)) {
    if (!compact || res.ok) {
      fs.copyFileSync(tmpOut, finalOut);
      bytes = fs.statSync(finalOut).size;
      savedPath = finalOut;
    }
    fs.unlinkSync(tmpOut);
  }

  // Browse appends an image-path line (and sometimes annotation diagnostics)
  // to its tree. Do not count those lines as AX nodes. Match only this
  // capture's exact path and terminal metadata, not arbitrary page text.
  let snapshotText = '';
  let annotationWarning = '';
  if (annotated && compact) {
    snapshotText = stripUntrustedEnvelope(res.stdout);
    const marker = '\n\n[annotated screenshot: ' + snapshotPath + ']';
    const index = snapshotText.lastIndexOf(marker);
    if (index >= 0) {
      const suffix = snapshotText.slice(index + marker.length).trim();
      if (!suffix || /^\[annotated: [^\n]*\]$/.test(suffix)) {
        snapshotText = snapshotText.slice(0, index);
        annotationWarning = suffix;
      }
    }
  }

  return {
    ok: Boolean(savedPath),
    command_ok: res.ok,
    snapshot_text: snapshotText,
    annotation_warning: annotationWarning,
    path: savedPath,
    bytes,
    annotated: annotated && Boolean(savedPath),
    ms: Date.now() - start,
    raw_stdout: res.stdout,
    error: res.ok ? null : res.stderr,
  };
}

function captureCombined(browseBin, runId, stepIdx, measureRaw, viewportLabels) {
  let shot;
  const snap = captureSnapshot(browseBin, measureRaw, () => {
    // One snapshot builds the text, annotation labels and active ref map.
    shot = captureScreenshot(browseBin, runId, stepIdx, { annotated: true, compact: true, viewportLabels });
    if (!shot.command_ok) {
      shot = null;
      return runBrowse(browseBin, ['snapshot', '-i', '-c']);
    }
    // The shared invocation's elapsed time is already counted in shot.ms.
    return { ok: true, stdout: shot.snapshot_text, ms: 0 };
  });
  return { snap, shot };
}

function parseCliArgs(argv) {
  const flags = {};
  const positional = [];
  const multiArgs = [];
  let passthrough = false;

  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (passthrough) {
      positional.push(tok);
      continue;
    }
    if (tok === '--') {
      passthrough = true;
      continue;
    }
    if (tok === '--arg' && i + 1 < argv.length) {
      multiArgs.push(argv[++i]);
      continue;
    }
    if (tok.startsWith('--')) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(tok);
    }
  }
  return { flags, positional, multiArgs };
}

function makeRunId() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rnd = crypto.randomBytes(2).toString('hex');
  return `qa-${stamp}-${rnd}`;
}

function cmdStart(flags) {
  const url = flags.url;
  if (!url) throw new Error('Missing required --url');
  const arm = flags.arm || 'hybrid';
  const resolution = flags.resolution || 'medium';
  if (!VALID_ARMS.has(arm)) throw new Error(`Invalid --arm: ${arm} (expected dom_only|vision_only|hybrid)`);
  if (!VALID_RES.has(resolution)) throw new Error(`Invalid --resolution: ${resolution} (expected low|medium|high)`);

  const viewport = flags.viewport || '1280x720';
  const locale = flags.locale || 'default';
  const projectDir = flags['project-dir'] || process.cwd();
  const gitCommit = getGitCommit(projectDir);
  const runId = flags['run-id'] || makeRunId();
  const browseBin = resolveBrowseBin();

  ensureDirs(runId);

  // Reset console & network buffers for a clean run boundary
  runBrowse(browseBin, ['console', '--clear']);
  runBrowse(browseBin, ['network', '--clear']);
  runBrowse(browseBin, ['viewport', viewport]);
  if (locale !== 'default') {
    runBrowse(browseBin, ['header', `Accept-Language:${locale}`]);
  }

  const startedAt = Date.now();
  const state = {
    run_id: runId,
    target_url: url,
    arm,
    media_resolution: resolution,
    viewport,
    locale,
    project_dir: projectDir,
    git_commit: gitCommit,
    label: flags.label || '',
    started_at_ms: startedAt,
    step_count: 0,
    finding_count: 0,
  };
  saveRunState(state);

  appendTelemetry({
    event: 'run_start',
    run_id: runId,
    target_url: url,
    arm,
    media_resolution: resolution,
    viewport,
    locale,
    git_commit: gitCommit,
    label: state.label,
    browse_bin: browseBin,
  });

  // Step 0: navigate & initial capture (always measure raw AXTree on step 0 for cost comparison!)
  const nav = runBrowse(browseBin, ['goto', url]);
  if (nav.ok) stabilizePage(browseBin);

  const probe = nav.ok ? runLayer1Probes(browseBin) : null;
  let snap = null;
  let shot = null;

  if (nav.ok) {
    if (arm === 'dom_only') {
      snap = captureSnapshot(browseBin, true);
    } else if (arm === 'vision_only') {
      // Measure hidden AXTree size for A/B comparison, but never expose AXTree text to vision_only agent!
      snap = captureSnapshot(browseBin, true);
      shot = captureScreenshot(browseBin, runId, 0, { annotated: true, viewportLabels: flags.annotate === 'viewport' });
    } else if (flags.annotate === 'viewport') {
      ({ snap, shot } = captureCombined(browseBin, runId, 0, true, true));
    } else {
      // hybrid: pruned AXTree + initial settled screenshot
      snap = captureSnapshot(browseBin, true);
      shot = captureScreenshot(browseBin, runId, 0, { annotated: false, fullPage: Boolean(flags['full-page']) });
    }
  }

  state.step_count = 1;
  saveRunState(state);

  appendTelemetry({
    event: 'step',
    run_id: runId,
    arm,
    media_resolution: resolution,
    step_idx: 0,
    action: 'goto',
    args: [url],
    locator_type: 'url',
    action_ok: nav.ok,
    error: nav.ok ? null : nav.stderr,
    browser_ms: nav.ms + (snap?.ms || 0) + (shot?.ms || 0),
    probe_ms: probe?.probe_ms || 0,
    axtree_raw_chars: snap?.raw_chars ?? null,
    axtree_pruned_chars: arm === 'vision_only' ? 0 : snap?.pruned_chars || 0,
    axtree_hidden_pruned_chars: snap?.pruned_chars || 0,
    axtree_node_count: snap?.node_count || 0,
    screenshot_taken: Boolean(shot?.ok),
    screenshot_annotated: Boolean(shot?.annotated),
    screenshot_tiles: shot?.ok ? 1 : 0,
    screenshot_bytes: shot?.bytes || 0,
    screenshot_path: shot?.path || null,
    probe_summary: probe?.dom?.summary || null,
    console_error_count: probe?.console_error_count || 0,
    http_error_count: probe?.http_error_count || 0,
  });

  // Critical anchor line for sync-tokens-hook.py to match transcript.jsonl -> run_id
  console.log(`QA_RUN_ID=${runId}`);

  const out = {
    run_id: runId,
    arm,
    media_resolution: resolution,
    target_url: url,
    git_commit: gitCommit,
    nav_ok: nav.ok,
    nav_error: nav.ok ? undefined : nav.stderr,
    probe_summary: probe?.dom?.summary || null,
    probe_details: probe
      ? {
          layout: probe.dom?.layout,
          i18n: probe.dom?.i18n,
          media: probe.dom?.media,
          contrast: probe.dom?.contrast,
          console_errors: probe.console_errors,
          http_errors: probe.http_errors,
        }
      : null,
  };

  if (arm !== 'vision_only' && snap) {
    out.snapshot = snap.text;
    out.axtree_stats = { pruned_chars: snap.pruned_chars, raw_chars: snap.raw_chars, interactive_nodes: snap.node_count };
  }
  if (arm !== 'dom_only' && shot?.ok) {
    out.screenshot_path = shot.path;
    out.screenshot_bytes = shot.bytes;
    out.screenshot_annotated = shot.annotated;
    if (shot.annotation_warning) out.screenshot_warning = shot.annotation_warning;
    out.read_file_hint = `Use read_file with Path="${shot.path}" and ImageOptions={"MediaResolution":"${resolution}"}`;
  }

  console.log(JSON.stringify(out, null, 2));
}

function inferLocatorType(action, actionArgs) {
  if (action === 'goto') return 'url';
  if (!actionArgs.length) return 'none';
  const target = actionArgs[0];
  if (/^@[ec]\d+$/.test(target)) return 'ax_ref';
  if (/^\d+\s+\d+$/.test(target)) return 'coord';
  return 'css';
}

function comparisonFields(flags, state) {
  if (flags['figma-screenshot'] === undefined) {
    if (flags['figma-spec-diff-count'] !== undefined) throw new Error('Use --figma-spec-diff-count with --figma-screenshot');
    return {};
  }
  if (state.arm === 'dom_only') throw new Error('Figma screenshots are not permitted in dom_only');
  const runDir = path.join(DATA_DIR, 'runs', state.run_id);
  const reference = runImagePath(runDir, flags['figma-screenshot']);
  if (!reference) throw new Error('--figma-screenshot must name an existing file inside the run directory');
  const fields = { figma_screenshot: reference };
  if (flags['figma-spec-diff-count'] !== undefined) {
    const raw = flags['figma-spec-diff-count'];
    const count = Number(raw);
    if (typeof raw !== 'string' || !/^\d+$/.test(raw) || !Number.isSafeInteger(count)) {
      throw new Error('--figma-spec-diff-count must be a non-negative integer');
    }
    fields.figma_spec_diff_count = count;
  }
  return fields;
}

function cmdStep(flags, multiArgs, positional) {
  const runId = flags.run;
  const action = flags.action;
  if (!runId || !action) throw new Error('Usage: step --run <run_id> --action <cmd> [--arg <v> ...] [--args-json "[...]"]');

  const state = loadRunState(runId);
  const comparison = comparisonFields(flags, state);
  const browseBin = resolveBrowseBin();
  const arm = state.arm;
  const resolution = state.media_resolution;
  const stepIdx = state.step_count;

  let actionArgs = [];
  if (flags['args-json']) {
    actionArgs = JSON.parse(flags['args-json']).map(String);
  } else if (multiArgs.length) {
    actionArgs = multiArgs;
  } else if (positional.length) {
    actionArgs = positional;
  }

  let actRes = { ok: true, stdout: '', stderr: '', ms: 0 };
  let responsivePaths = [];

  if (action === 'responsive') {
    const prefixTmp = path.join(TMP_ROOT, runId, `step-${String(stepIdx).padStart(2, '0')}-resp`);
    actRes = runBrowse(browseBin, ['responsive', prefixTmp]);
    for (const suffix of ['mobile', 'tablet', 'desktop']) {
      const src = `${prefixTmp}-${suffix}.png`;
      if (fs.existsSync(src)) {
        const dst = path.join(DATA_DIR, 'runs', runId, `step-${String(stepIdx).padStart(2, '0')}-${suffix}.png`);
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
        responsivePaths.push(dst);
      }
    }
  } else if (action !== 'noop') {
    actRes = runBrowse(browseBin, [action, ...actionArgs]);
  }

  if (actRes.ok && !['console', 'network', 'url', 'text'].includes(action)) {
    stabilizePage(browseBin);
  }

  const captureMode = flags.capture || 'auto';
  let wantSnap = false;
  let wantShot = false;
  let annotated = false;

  if (arm === 'dom_only') {
    wantSnap = captureMode !== 'none';
    wantShot = false; // Enforce strict A/B arm separation
  } else if (arm === 'vision_only') {
    wantSnap = false; // Enforce strict A/B arm separation
    wantShot = captureMode !== 'none' && action !== 'responsive';
    annotated = true;
  } else {
    // hybrid
    wantSnap = captureMode !== 'none';
    if (captureMode === 'screenshot' || captureMode === 'both') {
      wantShot = true;
    } else if (captureMode === 'auto') {
      wantShot = ['goto', 'viewport', 'device'].includes(action);
    }
    annotated = Boolean(flags.annotate);
  }

  const probe = flags['no-probe'] ? null : runLayer1Probes(browseBin);
  const fullPage = Boolean(flags['full-page']);
  const viewportLabels = flags.annotate === 'viewport';
  let shot = null;
  let snap = null;
  if (wantSnap && wantShot && annotated) {
    ({ snap, shot } = captureCombined(browseBin, runId, stepIdx, Boolean(flags['measure-raw']), viewportLabels));
  } else {
    if (wantSnap) snap = captureSnapshot(browseBin, Boolean(flags['measure-raw']));
    if (wantShot) shot = captureScreenshot(browseBin, runId, stepIdx, { annotated, fullPage, viewportLabels });
  }

  state.step_count = stepIdx + 1;
  saveRunState(state);

  const shotBytes = responsivePaths.length
    ? responsivePaths.reduce((a, p) => a + fs.statSync(p).size, 0)
    : shot?.bytes || 0;
  const shotTiles = responsivePaths.length || (shot?.ok ? 1 : 0);

  appendTelemetry({
    event: 'step',
    run_id: runId,
    arm,
    media_resolution: resolution,
    step_idx: stepIdx,
    action,
    args: actionArgs,
    locator_type: inferLocatorType(action, actionArgs),
    action_ok: actRes.ok,
    error: actRes.ok ? null : actRes.stderr,
    browser_ms: actRes.ms + (snap?.ms || 0) + (shot?.ms || 0),
    probe_ms: probe?.probe_ms || 0,
    axtree_raw_chars: snap?.raw_chars ?? null,
    axtree_pruned_chars: snap?.pruned_chars || 0,
    axtree_node_count: snap?.node_count || 0,
    screenshot_taken: shotTiles > 0,
    screenshot_annotated: Boolean(shot?.annotated),
    screenshot_tiles: shotTiles,
    screenshot_bytes: shotBytes,
    screenshot_path: responsivePaths[0] || shot?.path || null,
    ...comparison,
    probe_summary: probe?.dom?.summary || null,
    console_error_count: probe?.console_error_count || 0,
    http_error_count: probe?.http_error_count || 0,
  });

  const out = {
    run_id: runId,
    step_idx: stepIdx,
    arm,
    action,
    action_ok: actRes.ok,
    action_output: actRes.stdout ? actRes.stdout.slice(0, 1200) : '',
    error: actRes.ok ? undefined : actRes.stderr,
    probe_summary: probe?.dom?.summary || null,
    probe_issues: probe
      ? {
          layout: probe.dom?.layout,
          i18n: probe.dom?.i18n,
          media: probe.dom?.media,
          contrast: probe.dom?.contrast,
          console_errors: probe.console_errors,
          http_errors: probe.http_errors,
        }
      : null,
  };

  if (snap) {
    out.snapshot = snap.text;
    out.axtree_stats = { pruned_chars: snap.pruned_chars, raw_chars: snap.raw_chars, interactive_nodes: snap.node_count };
  }
  if (responsivePaths.length && arm !== 'dom_only') {
    out.screenshot_paths = responsivePaths;
    out.read_file_hint = `Inspect each path with read_file and ImageOptions={"MediaResolution":"${resolution}"}`;
  } else if (shot?.ok && arm !== 'dom_only') {
    out.screenshot_path = shot.path;
    out.screenshot_bytes = shot.bytes;
    out.screenshot_annotated = shot.annotated;
    if (shot.annotation_warning) out.screenshot_warning = shot.annotation_warning;
    out.read_file_hint = `Use read_file with Path="${shot.path}" and ImageOptions={"MediaResolution":"${resolution}"}`;
  }

  console.log(JSON.stringify(out, null, 2));
}

function cmdProbe(flags) {
  const runId = flags.run;
  if (!runId) throw new Error('Usage: probe --run <run_id>');
  const state = loadRunState(runId);
  const browseBin = resolveBrowseBin();
  const probe = runLayer1Probes(browseBin);
  console.log(JSON.stringify({ run_id: runId, arm: state.arm, ...probe }, null, 2));
}

function cmdAnnotate(flags) {
  const run = flags.run;
  if (typeof run !== 'string' || !/^[\w-][\w.-]*$/.test(run) || typeof flags.boxes !== 'string') {
    throw new Error('Usage: annotate --run <run_id> --boxes <json> [--color <hex>] [--pause-raf] [--out <name.png>]');
  }
  const dir = path.dirname(runStatePath(run));
  if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Expected a local run directory');
  const state = loadRunState(run);
  if (!['hybrid', 'vision_only'].includes(state.arm)) throw new Error('Screenshots disabled for this arm');
  const boxes = JSON.parse(flags.boxes);
  const color = flags.color ?? '#ff3b30';
  const validColor = c => typeof c === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(c);
  if (!validColor(color) || !Array.isArray(boxes) || !boxes.length || !boxes.every(b =>
    typeof b?.selector === 'string' && b.selector.trim() && typeof b.label === 'string' &&
    b.label.trim() && (b.color === undefined || validColor(b.color)))) {
    throw new Error('Expected boxes with selector, label and optional hex color');
  }
  const name = flags.out ?? 'callouts-' + crypto.randomUUID() + '.png';
  if (typeof name !== 'string' || !/^[\w-][\w.-]*\.png$/i.test(name)) throw new Error('Expected a PNG filename');
  const output = path.join(dir, name);
  const bin = resolveBrowseBin();
  const key = '__qa_callouts_' + crypto.randomUUID();
  const args = [key, boxes, color, !!flags['pause-raf']].map(v => JSON.stringify(v)).join(',');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-callouts-'));
  const png = path.join(tmp, 'viewport.png');
  try {
    const setup = runBrowse(bin, ['js', `(${showCallouts})(${args})`]);
    if (!setup.ok) throw new Error(setup.stderr || 'Cannot draw callouts');
    const { matched, unmatched } = JSON.parse(stripUntrustedEnvelope(setup.stdout));
    const shot = runBrowse(bin, ['screenshot', '--viewport', png]);
    if (!shot.ok || !fs.existsSync(png) || !fs.statSync(png).size) {
      throw new Error(shot.stderr || 'Cannot capture callouts');
    }
    fs.copyFileSync(png, output, fs.constants.COPYFILE_EXCL);
    console.log(JSON.stringify({ screenshot_path: output, matched, unmatched }));
  } finally {
    runBrowse(bin, ['js', `window[${JSON.stringify(key)}]?.clear()`]);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function cmdFinding(flags) {
  const runId = flags.run;
  if (!runId || !flags.title) {
    throw new Error('Usage: finding --run <run_id> --source <dom_probe|vlm_visual|both> --category <func|i18n_hard|i18n_soft|layout_hard|aesthetic> --severity <high|medium|low> --title <text>');
  }
  const state = loadRunState(runId);
  const comparison = comparisonFields(flags, state);
  let screenshot = flags.screenshot || '';
  if (comparison.figma_screenshot) {
    screenshot = runImagePath(path.join(DATA_DIR, 'runs', runId), screenshot);
    if (!screenshot) throw new Error('--screenshot must name an existing file inside the run directory for a comparison');
  }
  state.finding_count = (state.finding_count || 0) + 1;
  const fid = `F${String(state.finding_count).padStart(2, '0')}`;
  saveRunState(state);

  const rec = appendTelemetry({
    event: 'finding',
    run_id: runId,
    arm: state.arm,
    media_resolution: state.media_resolution,
    finding_id: fid,
    source: flags.source || 'both',
    category: flags.category || 'func',
    severity: flags.severity || 'medium',
    title: flags.title,
    detail: flags.detail || '',
    selector: flags.selector || '',
    screenshot,
    ...comparison,
  });
  console.log(JSON.stringify({ finding_id: fid, recorded: true, category: rec.category, severity: rec.severity }));
}

const FINISH_USAGE = 'finish --run <run_id> [--status completed|timeout|error] [--summary <text>] [--fail-on <high|medium|low>] [--fail-on-console-errors] [--fail-on-http-errors]';

function evaluateFinishGate(runId, flags) {
  const findings = [];
  const verdicts = new Map();
  let consoleErrorSteps = 0;
  let httpErrorSteps = 0;
  for (const line of fs.readFileSync(TELEMETRY_FILE, 'utf8').split('\n')) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.run_id !== runId) continue;
    if (event.event === 'finding') findings.push(event);
    else if (event.event === 'feedback' && event.finding_id && event.verdict !== 'fn') {
      verdicts.set(event.finding_id, event.verdict);
    } else if (event.event === 'step') {
      if (event.console_error_count > 0) consoleErrorSteps++;
      if (event.http_error_count > 0) httpErrorSteps++;
    }
  }

  const threshold = flags['fail-on'];
  const blocking = findings.filter(f => verdicts.get(f.finding_id) !== 'fp' &&
    (threshold === 'low' || (threshold === 'medium' && ['high', 'medium'].includes(f.severity)) ||
      (threshold === 'high' && f.severity === 'high')));
  const reasons = [];
  if (blocking.length) reasons.push('blocking_findings');
  if (flags['fail-on-console-errors'] && consoleErrorSteps) reasons.push('console_errors');
  if (flags['fail-on-http-errors'] && httpErrorSteps) reasons.push('http_errors');
  return {
    passed: reasons.length === 0,
    reason: reasons.length ? reasons.join(',') : null,
    blocking_findings: blocking.map(f => f.finding_id),
    console_error_steps: consoleErrorSteps,
    http_error_steps: httpErrorSteps,
  };
}

function cmdFinish(flags) {
  const runId = flags.run;
  if (!runId) throw new Error('Usage: ' + FINISH_USAGE);
  if (flags['fail-on'] !== undefined && !['high', 'medium', 'low'].includes(flags['fail-on'])) {
    throw new Error('Invalid --fail-on: expected high, medium or low');
  }
  for (const flag of ['fail-on-console-errors', 'fail-on-http-errors']) {
    if (flags[flag] !== undefined && flags[flag] !== true) throw new Error(`--${flag} is a boolean flag`);
  }
  const gated = flags['fail-on'] !== undefined || flags['fail-on-console-errors'] || flags['fail-on-http-errors'];
  const state = loadRunState(runId);
  const wallMs = Date.now() - state.started_at_ms;
  const status = flags.status || 'completed';

  appendTelemetry({
    event: 'run_end',
    run_id: runId,
    arm: state.arm,
    media_resolution: state.media_resolution,
    status,
    wall_ms: wallMs,
    total_steps: state.step_count,
    total_findings: state.finding_count,
    summary: flags.summary || '',
  });

  const reportPath = buildReport(DATA_DIR, runId);
  const gate = gated ? evaluateFinishGate(runId, flags) : undefined;
  console.log(
    JSON.stringify(
      {
        run_id: runId,
        arm: state.arm,
        media_resolution: state.media_resolution,
        status,
        wall_ms: wallMs,
        total_steps: state.step_count,
        total_findings: state.finding_count,
        report_path: reportPath,
        ...(gated ? { gate } : {}),
      },
      null,
      2,
    ),
  );
  if (gate && !gate.passed) process.exitCode = 1;
}

function cmdLabel(flags) {
  const runId = flags.run;
  const verdict = (flags.verdict || '').toLowerCase();
  if (!runId || !['tp', 'fp', 'fn'].includes(verdict)) {
    throw new Error('Usage: label --run <run_id> --verdict <tp|fp|fn> [--finding F01] [--category ...] [--title ...] [--note ...]');
  }
  const state = loadRunState(runId);
  if ((verdict === 'tp' || verdict === 'fp') && !flags.finding) {
    throw new Error('--finding <F01> is required for tp/fp verdicts');
  }
  appendTelemetry({
    event: 'feedback',
    run_id: runId,
    arm: state.arm,
    media_resolution: state.media_resolution,
    finding_id: flags.finding || null,
    verdict,
    category: flags.category || null,
    title: flags.title || null,
    note: flags.note || '',
  });
  const reportPath = buildReport(DATA_DIR, runId);
  console.log(JSON.stringify({ labeled: true, run_id: runId, finding: flags.finding || null, verdict, report_path: reportPath }));
}

function cmdStats(flags) {
  if (!fs.existsSync(TELEMETRY_FILE)) {
    console.log('No telemetry recorded yet.');
    return;
  }
  const days = flags.days ? Number(flags.days) : 30;
  const cutoff = Date.now() - days * 86400 * 1000;
  const lines = fs.readFileSync(TELEMETRY_FILE, 'utf8').split('\n').filter(Boolean);

  const runs = new Map();
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    const rid = ev.run_id;
    if (!rid) continue;
    if (!runs.has(rid)) {
      runs.set(rid, {
        run_id: rid,
        ts: ev.ts,
        arm: ev.arm || 'unknown',
        res: ev.media_resolution || 'medium',
        wall_ms: null,
        steps: 0,
        ok_steps: 0,
        ax_chars: 0,
        shots: 0,
        findings: 0,
        llm: null,
        verdicts: new Map(),
        fn_count: 0,
      });
    }
    const r = runs.get(rid);
    if (ev.event === 'run_start') {
      r.ts = ev.ts;
      r.arm = ev.arm || r.arm;
      r.res = ev.media_resolution || r.res;
    } else if (ev.event === 'step') {
      r.steps += 1;
      if (ev.action_ok !== false) r.ok_steps += 1;
      r.ax_chars += ev.axtree_pruned_chars || 0;
      r.shots += ev.screenshot_tiles || (ev.screenshot_taken ? 1 : 0);
    } else if (ev.event === 'finding') {
      r.findings += 1;
    } else if (ev.event === 'run_end') {
      r.wall_ms = ev.wall_ms ?? r.wall_ms;
    } else if (ev.event === 'llm_usage') {
      r.llm = ev;
    } else if (ev.event === 'feedback') {
      if (ev.verdict === 'fn') r.fn_count += 1;
      else if (ev.finding_id) r.verdicts.set(ev.finding_id, ev.verdict);
    }
  }

  const buckets = new Map();
  for (const r of runs.values()) {
    const t = Date.parse(r.ts || '') || Date.now();
    if (t < cutoff) continue;
    if (flags.arm && r.arm !== flags.arm) continue;
    const key = `${r.arm} (${r.res})`;
    if (!buckets.has(key)) {
      buckets.set(key, {
        key,
        arm: r.arm,
        res: r.res,
        runs: 0,
        llm_runs: 0,
        steps: 0,
        ok_steps: 0,
        wall_ms: 0,
        wall_runs: 0,
        ax_chars: 0,
        shots: 0,
        findings: 0,
        tp: 0,
        fp: 0,
        fn: 0,
        input_tokens: 0,
        cache_tokens: 0,
        output_tokens: 0,
        ttft_ratios: [],
      });
    }
    const b = buckets.get(key);
    b.runs += 1;
    b.steps += r.steps;
    b.ok_steps += r.ok_steps;
    b.ax_chars += r.ax_chars;
    b.shots += r.shots;
    b.findings += r.findings;
    b.fn += r.fn_count;
    for (const v of r.verdicts.values()) {
      if (v === 'tp') b.tp += 1;
      else if (v === 'fp') b.fp += 1;
    }
    if (r.wall_ms !== null) {
      b.wall_ms += r.wall_ms;
      b.wall_runs += 1;
    }
    if (r.llm) {
      b.llm_runs += 1;
      b.input_tokens += r.llm.input_tokens || 0;
      b.cache_tokens += r.llm.cache_read_tokens || 0;
      b.output_tokens += r.llm.output_tokens || 0;
      if (r.llm.ttft_image_ratio) b.ttft_ratios.push(r.llm.ttft_image_ratio);
    }
  }

  const rows = [...buckets.values()].map((b) => {
    const denom = b.input_tokens + b.cache_tokens;
    const avgUncached = b.llm_runs ? Math.round(b.input_tokens / b.llm_runs) : null;
    const avgOutput = b.llm_runs ? Math.round(b.output_tokens / b.llm_runs) : null;
    const cacheRate = denom > 0 ? Number(((b.cache_tokens / denom) * 100).toFixed(1)) : null;
    const precision = b.tp + b.fp > 0 ? Number(((b.tp / (b.tp + b.fp)) * 100).toFixed(1)) : null;
    const costPerTp = b.tp > 0 && b.llm_runs > 0 ? Math.round((b.input_tokens + b.output_tokens) / b.tp) : null;
    const avgTtftRatio = b.ttft_ratios.length
      ? Number((b.ttft_ratios.reduce((a, x) => a + x, 0) / b.ttft_ratios.length).toFixed(2))
      : null;
    return {
      arm_res: b.key,
      runs: b.runs,
      avg_steps: Number((b.steps / b.runs).toFixed(1)),
      action_ok_pct: b.steps ? Number(((b.ok_steps / b.steps) * 100).toFixed(1)) : 100,
      avg_wall_s: b.wall_runs ? Number((b.wall_ms / b.wall_runs / 1000).toFixed(1)) : null,
      avg_ax_chars: Math.round(b.ax_chars / b.runs),
      avg_shots: Number((b.shots / b.runs).toFixed(1)),
      avg_uncached_in: avgUncached,
      cache_hit_pct: cacheRate,
      avg_out: avgOutput,
      img_ttft_ratio: avgTtftRatio,
      findings: b.findings,
      tp: b.tp,
      fp: b.fp,
      fn: b.fn,
      precision_pct: precision,
      tokens_per_tp: costPerTp,
    };
  });

  if (flags.json) {
    console.log(JSON.stringify({ days, telemetry_file: TELEMETRY_FILE, rows }, null, 2));
    return;
  }

  console.log(`GStack UI QA A/B Stats (last ${days}d) — ${TELEMETRY_FILE}\n`);
  console.log('| Arm (Res) | Runs | Steps | OK% | Wall(s) | AX chars | Shots | Uncached In | Cache% | Out | Img TTFT | Findings (TP/FP/FN) | Tok/TP |');
  console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: |');
  for (const r of rows) {
    console.log(
      `| ${r.arm_res} | ${r.runs} | ${r.avg_steps} | ${r.action_ok_pct}% | ${r.avg_wall_s ?? '-'} | ${r.avg_ax_chars} | ${r.avg_shots} | ${r.avg_uncached_in ?? '-'} | ${r.cache_hit_pct !== null ? r.cache_hit_pct + '%' : '-'} | ${r.avg_out ?? '-'} | ${r.img_ttft_ratio ? r.img_ttft_ratio + 'x' : '-'} | ${r.findings} (${r.tp}/${r.fp}/${r.fn}) | ${r.tokens_per_tp ?? '-'} |`,
    );
  }
}

function main() {
  const [subcmd, ...rest] = process.argv.slice(2);
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    console.log(`Usage: qa-driver.mjs <start|step|probe|annotate|finding|finish|label|stats> [options]`);
    console.log('Use --annotate viewport on start or a screenshot step to label only the visible area.');
    console.log('  ' + FINISH_USAGE);
    process.exit(0);
  }
  const { flags, positional, multiArgs } = parseCliArgs(rest);
  if (flags.annotate === 'viewport' && flags['full-page']) {
    throw new Error('Choose either --annotate viewport or --full-page');
  }
  switch (subcmd) {
    case 'start':
      cmdStart(flags);
      break;
    case 'step':
      cmdStep(flags, multiArgs, positional);
      break;
    case 'probe':
      cmdProbe(flags);
      break;
    case 'annotate':
      cmdAnnotate(flags);
      break;
    case 'finding':
      cmdFinding(flags);
      break;
    case 'finish':
      cmdFinish(flags);
      break;
    case 'label':
      cmdLabel(flags);
      break;
    case 'stats':
      cmdStats(flags);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcmd}`);
  }
}

// Only run the CLI when executed directly, not when imported by tests.
const isMainModule =
  process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMainModule) try {
  main();
} catch (err) {
  console.error(`[gstack-ui-qa] ${err.message}`);
  process.exit(1);
}
