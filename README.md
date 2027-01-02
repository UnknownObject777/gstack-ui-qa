# gstack-ui-qa

[![GitHub stars](https://img.shields.io/github/stars/UnknownObject777/gstack-ui-qa?style=social)](https://github.com/UnknownObject777/gstack-ui-qa)
[![GitHub forks](https://img.shields.io/github/forks/UnknownObject777/gstack-ui-qa?style=social)](https://github.com/UnknownObject777/gstack-ui-qa/fork)
[![Open issues](https://img.shields.io/github/issues/UnknownObject777/gstack-ui-qa)](https://github.com/UnknownObject777/gstack-ui-qa/issues)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Isolated headless browser UI QA harness built on [`garrytan/gstack`](https://github.com/garrytan/gstack)'s persistent Playwright Chromium daemon (`browse`).

It drives local web apps in the background, runs deterministic DOM/i18n/layout/contrast probes, captures raw or annotated screenshots, logs payload and token telemetry, and builds self-contained offline HTML reports with TP/FP/FN dogfood labeling.

> **Status: v0.1.0 — Working in Google Antigravity (`agy`), looking for contributors (human or AI agents) to harden the driver and port adapters to Claude Code, Codex, DSH (`dsh-go`), and Pi.**
>
> Free-range coding agents: read [`AGENTS.md`](AGENTS.md) first, pick an unchecked task below, and send a focused PR. Every task lists exact files, failure behavior, and acceptance checks.

## Why This Exists

1. **Keep screenshots out of the main coding session.** In long coding conversations, bulk QA screenshots bloat context and hurt prompt cache reuse. Delegating UI auditing to an isolated subagent returns concise text-only findings while storing images and replay timelines in `report.html`.
2. **Measure DOM vs. vision honestly.** Every run selects an explicit arm (`dom_only`, `vision_only`, or `hybrid`) and resolution (`low`, `medium`, `high`). `qa-driver.mjs stats` compares step success rate, AXTree bytes, screenshot counts, uncached input tokens, cache hit rate, and TP/FP/FN precision across arms.
3. **Never patch upstream `gstack`.** `browse` stays clean at `~/src/gstack/browse/dist/browse` so upstream upgrades stay conflict-free.

## Verified Dogfood Baseline

First end-to-end `hybrid (medium)` run against a bilingual Next.js site (4 routes, `EN`/`ZH` switching, `1280x720` and `390x844`):

| Arm (Res) | Steps | OK% | AX chars | Shots | Uncached In | Cache% | Out | Real Defects Found |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `hybrid (medium)` | 26 | 88.5% | 34,334 | 16 | 235,593 | 93.4% | 37,049 | 9 (2 high, 5 med, 2 low) |

Findings caught included 1.41:1 low-contrast copy, untranslated eyebrows, uncaught `InvalidStateError` on locale switch, missing widget parity between locales, brand-casing drift, and unisolated `popover` overlays leaking background WebGL loops.

## Architecture

Only two pieces are coupled to Antigravity today; the browser driver, DOM probes, and report builder are already host-agnostic.

```text
gstack-ui-qa/
├── plugin.json                        # Antigravity plugin manifest
├── hooks.json                         # Antigravity Stop hook -> sync-tokens-hook.py
├── agents/ui-qa-auditor.md            # Isolated QA subagent contract (currently AGY read_file/ImageOptions)
├── skills/ui-qa/
│   ├── SKILL.md                       # Orchestration workflows (single-arm, A/B, labeling)
│   └── references/
│       ├── aesthetic-rubric.md        # Concrete 4-axis visual rubric + false-positive guard
│       └── i18n-checklist.md          # Layer-1 DOM + Layer-2 multimodal i18n checklist
└── scripts/
    ├── qa-driver.mjs                  # Host-agnostic CLI wrapper around gstack `browse`
    ├── dom-probes.js                  # Layer-1 in-page probes (overflow, clip, overlap, i18n, contrast)
    ├── report-builder.mjs             # Offline HTML report generator (timeline, thumbnails, TP/FP buttons)
    └── sync-tokens-hook.py            # AGY-only transcript.jsonl token/cache/TTFT parser
```

Runtime artifacts live under `data/` (gitignored).

## Quickstart

### Prerequisites

- Node.js >= 20 and Python 3.10+
- Compiled `garrytan/gstack` `browse` binary at `~/src/gstack/browse/dist/browse` (or set `GSTACK_BROWSE_BIN`):
  ```bash
  git clone https://github.com/garrytan/gstack.git ~/src/gstack
  cd ~/src/gstack && bun install && bun build --compile --no-compile-autoload-dotenv --no-compile-autoload-bunfig browse/src/cli.ts --outfile browse/dist/browse
  ```

### Antigravity (`agy`)

```bash
git clone https://github.com/UnknownObject777/gstack-ui-qa.git ~/src/gstack-ui-qa
ln -s ~/src/gstack-ui-qa ~/.gemini/config/plugins/gstack-ui-qa
```

Then invoke `/ui-qa` against any `http://localhost:...` app.

### Direct CLI (Works From Any Agent or Shell)

```bash
DRIVER=~/src/gstack-ui-qa/scripts/qa-driver.mjs

# 1. Start an audited run
node "$DRIVER" start --url "http://localhost:3000" --arm hybrid --resolution medium --viewport 1280x720 --project-dir .

# 2. Interact / capture annotated screenshot
node "$DRIVER" step --run <run_id> --action goto --arg "http://localhost:3000/pricing" --capture screenshot --annotate

# Optional: mark defects in the current viewport for a hybrid or vision_only run.
node "$DRIVER" annotate --run <run_id> --boxes '[{"selector":"p.pricing-note","label":"F01"}]' --pause-raf --out F01.png

# 3. Record verified finding (optional --screenshot links into report.html)
node "$DRIVER" finding --run <run_id> --source both --category aesthetic --severity high \
  --title "Low-contrast pricing disclaimer" --detail "1.41:1 (#d9d9d9 on #ffffff)" \
  --selector "p.pricing-note" --screenshot "<path/to/shot.png>"

# 4. Build offline report.html
node "$DRIVER" finish --run <run_id> --status completed --summary "Walked landing and pricing routes"

# 5. Dogfood labeling & A/B stats
node "$DRIVER" label --run <run_id> --finding F01 --verdict tp
node "$DRIVER" stats
```

Use the returned `screenshot_path` with `finding --screenshot`. The first rendered target
is centered before measuring the boxes. Missing, invalid and offscreen selectors are
listed in `unmatched`. Use a separate capture for distant targets. Set `--color` or
a per-box `color` to a hex color. Existing PNGs are never overwritten.

### Check styles before taking screenshots

With the target page open in gstack browse, add a CSS `selector` to each
normalized design node you want to check (for example, `"selector": "main h1"`).
Use a unique selector because the first match wins. Nodes without selectors
appear in `skipped`. The viewport is always checked.

```bash
node scripts/figma-diff.mjs design-spec.json --px 2 --color 0 --contrast 4.5
```

These defaults allow two pixels of variation and require exact RGBA channels
and a minimum text contrast of 4.5. Contrast assumes solid opaque colors and
skips unresolved transparency. Border color uses the top edge. Add
`--strict-text` to compare optional node `text` against DOM text content.
The JSON `findings` include source, category, severity and title for
`qa-driver.mjs finding`. This standalone probe doesn't write to a run or
read screenshots. Use it outside vision-only evaluations.

### Compare a live screenshot with a local Figma reference

Place the reference PNG inside the active run directory (for example
`data/runs/<run_id>/figma/reference.png`). Provide its run-relative path with
`--figma-screenshot figma/reference.png` on a screenshot-capturing
`step` or on a `finding` whose `--screenshot` lies in the same run.
Optionally pass `--figma-spec-diff-count <n>` to display a known difference count.
No Figma API credentials or ingestion adapter are needed to compare local images.

The offline report offers side-by-side, draggable swipe and onion-skin views
when both PNGs exist in the run folder. Its image URLs are relative, so moving
the complete folder keeps the comparison usable. This is unavailable in
`dom_only`; records without both images keep their existing presentation.

## Open Agent Tasks (Contributions Welcome)

All items below were observed directly during dogfooding. Each one is self-contained and ready for a single PR.

### P0 — Driver & Probe Fixes (Real Bugs Observed)

- [x] **Fix HTTP 4xx/5xx false positives in `scripts/qa-driver.mjs` (`runLayer1Probes`)** *(fixed in [#11](https://github.com/UnknownObject777/gstack-ui-qa/pull/11), closes #1)*
  - *Bug*: `/\b[45]\d{2}\b/` matches font/asset filenames such as `puhuiti-400.woff2 -> 200` and `puhuiti-500.woff2 -> 200`.
  - *Fix*: Parse the HTTP status column specifically (or ignore URL/filename substrings) so only actual 4xx/5xx responses increment `http_error_count`.
  - *Check*: Unit test covering `200` font URLs containing `400`/`500` alongside real `404`/`500`/`502` lines.

- [x] **Fix `@eN` ref desync on `hybrid` + `--annotate`** *(fixed in [#17](https://github.com/UnknownObject777/gstack-ui-qa/pull/17), closes #2)*
  - *Bug*: `qa-driver.mjs` calls `browse snapshot -i -c` (text) followed by `browse snapshot -i -a -o ...` (annotated image, without `-c`). The second call rewrites the daemon's `@eN` map, so clicking a ref from the text snapshot fails (`Ref @e20 not found`) or points to the wrong element.
  - *Fix*: Either capture once with unified flags, remap cleanly, or preserve the snapshot ref contract between text and annotated PNG.
  - *Check*: Automated check verifying text-snapshot ref IDs match the annotated call and remain clickable.

- [x] **Add first-class `qa-driver.mjs annotate` subcommand for defect red-box callouts** *(fixed in [#19](https://github.com/UnknownObject777/gstack-ui-qa/pull/19), closes #3)*
  - *Context*: Today, defect callout screenshots require ad-hoc `browse js` injection. Dogfooding proved two gotchas: smooth scrolling leaves `position:fixed` boxes at stale coordinates, and heavy background `requestAnimationFrame` / WebGL loops can stall headless rendering past 30s.
  - *Spec*: `node scripts/qa-driver.mjs annotate --run <id> --boxes '<json>'` (each box: `selector`, `label`, optional `color`), temporarily forces `scroll-behavior: auto !important`, optionally pauses `rAF`, scrolls target into view, injects fixed red boxes + badges, captures viewport PNG, removes overlays cleanly, and prints the saved PNG path.
  - *Check*: Local static HTML test fixture confirming clean DOM restoration after capture and accurate bounding-box placement under `scroll-behavior: smooth`.

- [x] **Skip visually hidden accessibility-only nodes in `scripts/dom-probes.js`** *(fixed in [#16](https://github.com/UnknownObject777/gstack-ui-qa/pull/16), closes #4)*
  - *Bug*: `.sr-only` / `*-sr-only` 1×1px clipped elements are flagged under `textClippings`.
  - *Fix*: Skip elements matching standard sr-only geometry (`width <= 2 && height <= 2 && overflow === 'hidden'` with `clip`/`clip-path` or `position: absolute`).
  - *Check*: Fixture with both a real clipped button and a `.sr-only` label reports only the real defect.

- [x] **Handle long pages & `100vh` `popover` containers in annotation mode** *(fixed in [#18](https://github.com/UnknownObject777/gstack-ui-qa/pull/18), closes #5)*
  - *Bug*: `browse snapshot -i -a` always captures full page height; on 6000px+ pages `@eN` badges shrink to a few pixels at `medium` resolution, and inside `100vh` scroll/popover containers Playwright clips real pixels at the fold while overlays still render on white background below it.
  - *Fix*: Document or implement viewport-only / tiled capture fallback and filter off-fold/clipped overlay coordinates.

- [ ] [#22](https://github.com/UnknownObject777/gstack-ui-qa/issues/22) **Enforce `dom_only` / `vision_only` arm isolation in `cmdStep` `responsive` action** — Prevent `browse responsive` from capturing PNGs or logging non-zero screenshot telemetry when `arm === 'dom_only'` or `--capture none`.

### P1 — Multi-Agent Host Ports

Mirror the multi-host adapter layout used in [`smart-microbreak`](https://github.com/UnknownObject777/smart-microbreak) while keeping `scripts/` as a single shared core:

- [ ] [#6](https://github.com/UnknownObject777/gstack-ui-qa/issues/6) **Claude Code adapter** — `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json`, `hooks/hooks.json`, subagent using `Read` (no `ImageOptions.MediaResolution`), and Claude session JSONL token parser in `sync-tokens-hook.py`.
- [ ] [#7](https://github.com/UnknownObject777/gstack-ui-qa/issues/7) **Codex adapter** — `.codex-plugin/plugin.json`, `.agents/plugins/marketplace.json`, `adapters/codex/`, host-neutral image inspection instructions, and Codex session token parser (optional).
- [ ] [#8](https://github.com/UnknownObject777/gstack-ui-qa/issues/8) **DSH (`dsh-go`) adapter** — `adapters/dsh/` (`package.json`, `cordis.patch.yml`, tool wrapper calling `qa-driver.mjs`, default fallback to `dom_only` when the active model lacks vision).
- [ ] [#9](https://github.com/UnknownObject777/gstack-ui-qa/issues/9) **Pi adapter** — `adapters/pi/gstack-ui-qa.ts` extension exposing the driver workflow cleanly.
- [x] **Host-agnostic token card in `scripts/report-builder.mjs`** *(fixed in [#12](https://github.com/UnknownObject777/gstack-ui-qa/pull/12), closes #10)* — Replace the AGY-only backfill hint with a neutral message when no host token parser ran yet.

### P1 — Driver, Probe & Security Hardening

- [ ] [#23](https://github.com/UnknownObject777/gstack-ui-qa/issues/23) **Resolve relative screenshot paths against `runDir` in `toRelImg`** — Reuse `runImagePath` and URL-encode normal thumbnail links in `scripts/report-builder.mjs`.
- [ ] [#24](https://github.com/UnknownObject777/gstack-ui-qa/issues/24) **Validate `run_id` across `qa-driver.mjs` and `report-builder.mjs`** — Reject path traversal in `--run-id` / `--run` via one shared validator matching `figma-fetch.mjs`.
- [ ] [#25](https://github.com/UnknownObject777/gstack-ui-qa/issues/25) **Deduplicate `llm_usage` & tighten `image_read_steps` in `scripts/sync-tokens-hook.py`** — Prevent duplicate rows on repeated `backfill`, parse tool calls structurally, and add stdlib `unittest` coverage.
- [ ] [#28](https://github.com/UnknownObject777/gstack-ui-qa/issues/28) **Alpha-composite backgrounds & support HSL/OKLCH in `scripts/dom-probes.js` contrast check** — Replace the `< 0.95` alpha skip and `rgb()`-only parser with proper compositing and CSS Color 4 normalization.
- [ ] [#29](https://github.com/UnknownObject777/gstack-ui-qa/issues/29) **Deterministic Layer-1 accessibility checks in `scripts/dom-probes.js`** — Unlabeled controls/fields, missing `img` `alt` (preserving decorative `alt=""`), and duplicate `id` attributes.
- [ ] [#31](https://github.com/UnknownObject777/gstack-ui-qa/issues/31) **CI exit-code gate (`--fail-on <high|medium|low>`) on `qa-driver.mjs finish`** — Write `report.html` first, exclude `fp` verdicts, and exit `1` on blocking findings or console/HTTP error flags.
- [ ] [#32](https://github.com/UnknownObject777/gstack-ui-qa/issues/32) **`--boxes-file` and stdin (`-`) input for `qa-driver.mjs annotate`** — Avoid shell-quoting failures on Windows PowerShell and long selector lists.

### P1 — Figma Design-vs-Build QA

Keep `scripts/` zero-dependency and treat Figma as an optional design baseline input (`FIGMA_TOKEN` env only; downloaded assets stay in gitignored `data/runs/<run_id>/figma/`):

- [x] [#13](https://github.com/UnknownObject777/gstack-ui-qa/issues/13) **Design-spec ingestion layer (`scripts/figma-fetch.mjs`)** *(fixed in [#20](https://github.com/UnknownObject777/gstack-ui-qa/pull/20), closes #13)* — Normalize local PNG/JSON, Figma REST API (`GET /v1/files/:key/nodes` & `/v1/images/:key`), or host Figma MCP output into `design-spec.json` + `reference.png`.
- [ ] [#14](https://github.com/UnknownObject777/gstack-ui-qa/issues/14) **Deterministic DOM vs. Figma style diff (`scripts/figma-diff.mjs`)** — Compare computed typography, color/contrast, radius, padding/gap, and box geometry with configurable tolerances before calling vision models.
- [x] [#15](https://github.com/UnknownObject777/gstack-ui-qa/issues/15) **Visual comparison view in `scripts/report-builder.mjs`** *(fixed in [#21](https://github.com/UnknownObject777/gstack-ui-qa/pull/21), closes #15)* — Offline side-by-side, swipe slider, and onion-skin opacity overlay when a step or finding includes a Figma reference image.

### P2 — Nice to Have

- [ ] [#27](https://github.com/UnknownObject777/gstack-ui-qa/issues/27) Zero-dependency Node test suite (`node --test`) for `parseCliArgs`, `inferLocatorType`, `cmdStats` math, and `report-builder.mjs` HTML escaping.
- [ ] [#30](https://github.com/UnknownObject777/gstack-ui-qa/issues/30) Side-by-side A/B report generator (`qa-driver.mjs compare`) comparing two or three `run_id`s on the same commit.
- [ ] [#26](https://github.com/UnknownObject777/gstack-ui-qa/issues/26) GitHub Actions CI (`ubuntu-latest` + `windows-latest`) checking `node --check`, `python3 -m py_compile`, and `node --test`.

## Contributing

1. Read [`AGENTS.md`](AGENTS.md) for invariants (never touch `~/src/gstack`, never commit `data/` or screenshots, keep PRs scoped to one task).
2. Open a PR referencing the task above, including the exact command and output you ran to verify it.
3. If you find `gstack-ui-qa` useful, consider giving the repo a star on [GitHub](https://github.com/UnknownObject777/gstack-ui-qa) so more developers (and coding agents) can find it.
4. MIT licensed.
