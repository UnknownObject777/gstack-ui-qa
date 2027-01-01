#!/usr/bin/env python3
"""Antigravity Stop hook & CLI backfill for gstack-ui-qa token/latency telemetry.

Reads Antigravity's transcript.jsonl (exact schema verified against token-tracker),
matches any run tagged with `QA_RUN_ID=<run_id>`, extracts exact uncached input,
cache read, output tokens, cache hit rate, per-turn durations, and pre/post-image
latency ratio, appends an `llm_usage` event to telemetry.jsonl, and refreshes report.html.
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

RUN_ID_RE = re.compile(r"QA_RUN_ID=([A-Za-z0-9_-]{6,80})")
IMAGE_PATH_RE = re.compile(r"\.(?:png|jpe?g|webp|gif)$", re.IGNORECASE)
TRANSCRIPT_GLOBS = (
    "~/.gemini/antigravity*/brain/*/.system_generated/logs/transcript.jsonl",
)


def default_data_dir() -> Path:
    if os.environ.get("QA_DATA_DIR"):
        return Path(os.environ["QA_DATA_DIR"]).expanduser()
    return Path(__file__).resolve().parent.parent / "data"


def parse_iso_ms(ts: str) -> float | None:
    if not ts:
        return None
    s = ts.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    try:
        parsed = dt.datetime.fromisoformat(s)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        return parsed.timestamp() * 1000.0
    except ValueError:
        return None


def reads_image(rec: dict[str, Any]) -> bool:
    """Inspect AGY calls, never the echoed read_file hints in tool output."""
    calls = rec.get("tool_calls")
    if not isinstance(calls, list):
        return False
    for call in calls:
        if not isinstance(call, dict) or call.get("name") != "read_file":
            continue
        args = call.get("args", call.get("arguments"))
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except json.JSONDecodeError:
                continue
        if not isinstance(args, dict):
            continue
        path = args.get("Path", args.get("path"))
        if isinstance(path, str) and IMAGE_PATH_RE.search(path):
            return True
        if isinstance(args.get("ImageOptions"), dict):
            return True
    return False


def analyze_transcript(transcript_path: Path, conv_id_override: str | None = None) -> list[dict[str, Any]]:
    if not transcript_path.is_file():
        return []

    raw_text = transcript_path.read_text(encoding="utf-8", errors="replace")
    run_ids = sorted(set(RUN_ID_RE.findall(raw_text)))
    if not run_ids:
        return []

    conv_id = conv_id_override
    if not conv_id:
        parts = transcript_path.parts
        for i, p in enumerate(parts):
            if p == "brain" and i + 1 < len(parts):
                conv_id = parts[i + 1]
                break
        conv_id = conv_id or transcript_path.parent.name

    step_tokens: dict[int, dict[str, Any]] = {}
    image_steps: set[int] = set()

    for line in raw_text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except json.JSONDecodeError:
            continue

        if not isinstance(rec, dict):
            continue
        step_idx = rec.get("step_index")
        if step_idx is None:
            continue
        step_idx = int(step_idx)

        if reads_image(rec):
            image_steps.add(step_idx)

        if (
            rec.get("input_tokens") is not None
            or rec.get("output_tokens") is not None
            or rec.get("cache_read_tokens") is not None
        ):
            step_tokens[step_idx] = {
                "step_index": step_idx,
                "ts_ms": parse_iso_ms(str(rec.get("created_at") or "")),
                "model": str(rec.get("model") or "unknown"),
                "input_tokens": int(rec.get("input_tokens") or 0),
                "cache_read_tokens": int(rec.get("cache_read_tokens") or 0),
                "output_tokens": int(rec.get("output_tokens") or 0),
            }

    ordered = [step_tokens[k] for k in sorted(step_tokens.keys())]
    total_input = sum(x["input_tokens"] for x in ordered)
    total_cache = sum(x["cache_read_tokens"] for x in ordered)
    total_output = sum(x["output_tokens"] for x in ordered)
    denom = total_input + total_cache
    cache_hit_rate = round(total_cache / denom, 4) if denom > 0 else 0.0

    models = sorted({x["model"] for x in ordered if x["model"] != "unknown"})
    primary_model = models[-1] if models else "unknown"

    # Estimate per-turn elapsed time from consecutive model step timestamps
    turn_deltas: list[tuple[int, float]] = []
    for i in range(1, len(ordered)):
        t0 = ordered[i - 1]["ts_ms"]
        t1 = ordered[i]["ts_ms"]
        if t0 is not None and t1 is not None and 0 < (t1 - t0) < 300_000:
            turn_deltas.append((ordered[i]["step_index"], t1 - t0))

    all_ms = sorted(d for _, d in turn_deltas)
    avg_turn_ms = round(sum(all_ms) / len(all_ms), 1) if all_ms else None
    p95_turn_ms = round(all_ms[min(len(all_ms) - 1, int(len(all_ms) * 0.95))], 1) if all_ms else None

    first_image_step = min(image_steps, default=None)
    pre_img_ms = [d for s, d in turn_deltas if first_image_step is not None and s <= first_image_step]
    post_img_ms = [d for s, d in turn_deltas if first_image_step is not None and s > first_image_step]
    pre_avg = round(sum(pre_img_ms) / len(pre_img_ms), 1) if pre_img_ms else None
    post_avg = round(sum(post_img_ms) / len(post_img_ms), 1) if post_img_ms else None
    ttft_image_ratio = (
        round(post_avg / pre_avg, 2)
        if pre_avg and post_avg and pre_avg > 0
        else None
    )

    now_iso = dt.datetime.now(dt.timezone.utc).isoformat()
    results = []
    for rid in run_ids:
        results.append(
            {
                "event": "llm_usage",
                "ts": now_iso,
                "run_id": rid,
                "conversation_id": conv_id,
                "transcript_path": str(transcript_path),
                "model": primary_model,
                "models": models,
                "turns": len(ordered),
                "shared_run_count": len(run_ids),
                "input_tokens": total_input,
                "cache_read_tokens": total_cache,
                "output_tokens": total_output,
                "total_tokens": total_input + total_cache + total_output,
                "cache_hit_rate": cache_hit_rate,
                "avg_turn_ms": avg_turn_ms,
                "p95_turn_ms": p95_turn_ms,
                "image_read_steps": len(image_steps),
                "first_image_step": first_image_step,
                "pre_image_avg_turn_ms": pre_avg,
                "post_image_avg_turn_ms": post_avg,
                "ttft_image_ratio": ttft_image_ratio,
            }
        )
    return results


def append_usage_events(data_dir: Path, events: list[dict[str, Any]]) -> list[str]:
    if not events:
        return []
    data_dir.mkdir(parents=True, exist_ok=True)
    telemetry_path = data_dir / "telemetry.jsonl"
    # Bound memory by this batch, not the full telemetry history.
    fields = ("run_id", "conversation_id", "turns", "total_tokens")
    pending = {}
    for ev in events:
        pending.setdefault(tuple(ev[field] for field in fields), ev)

    updated_runs: list[str] = []
    with telemetry_path.open("a+", encoding="utf-8", errors="replace") as fh:
        fh.seek(0)
        needs_newline = False
        for line in fh:
            needs_newline = not line.endswith("\n")
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(row, dict) and row.get("event") == "llm_usage":
                key = tuple(row.get(field) for field in fields)
                if all(isinstance(v, (str, int)) for v in key):
                    pending.pop(key, None)
                if not pending:
                    return []

        if needs_newline:
            fh.write("\n")
        for ev in pending.values():
            fh.write(json.dumps(ev, ensure_ascii=False) + "\n")
            updated_runs.append(ev["run_id"])
    return updated_runs


def refresh_reports(data_dir: Path, run_ids: list[str]) -> None:
    builder = Path(__file__).resolve().parent / "report-builder.mjs"
    if not builder.is_file():
        return
    for rid in sorted(set(run_ids)):
        run_dir = data_dir / "runs" / rid
        if run_dir.is_dir():
            try:
                subprocess.run(
                    ["node", str(builder), "--data-dir", str(data_dir), "--run", rid],
                    capture_output=True,
                    timeout=5,
                )
            except Exception:
                pass


def cmd_hook_stop(args: argparse.Namespace) -> int:
    raw = sys.stdin.read()
    try:
        payload = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        payload = {}

    data_dir = Path(args.data_dir).expanduser() if args.data_dir else default_data_dir()
    try:
        tpath = payload.get("transcriptPath")
        conv_id = payload.get("conversationId")
        if tpath:
            events = analyze_transcript(Path(tpath).expanduser(), conv_id_override=conv_id)
            if events:
                rids = append_usage_events(data_dir, events)
                refresh_reports(data_dir, rids)
    except Exception as exc:
        print(f"[gstack-ui-qa] telemetry hook warning: {exc}", file=sys.stderr)

    print("{}")
    return 0


def cmd_backfill(args: argparse.Namespace) -> int:
    data_dir = Path(args.data_dir).expanduser() if args.data_dir else default_data_dir()
    files: list[Path] = []
    if args.transcript:
        files = [Path(args.transcript).expanduser()]
    else:
        for pat in TRANSCRIPT_GLOBS:
            files.extend(Path(p) for p in glob.glob(os.path.expanduser(pat)))
    all_events: list[dict[str, Any]] = []
    for fp in sorted(files):
        all_events.extend(analyze_transcript(fp))
    rids = append_usage_events(data_dir, all_events)
    refresh_reports(data_dir, rids)
    matched = sorted({ev["run_id"] for ev in all_events})
    print(json.dumps({"scannedTranscripts": len(files), "matchedRuns": matched}, ensure_ascii=False))
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="gstack-ui-qa AGY token telemetry sync")
    parser.add_argument("--data-dir", help="Override telemetry data directory")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_hook = sub.add_parser("hook-stop", help="AGY Stop lifecycle hook handler")
    p_hook.set_defaults(func=cmd_hook_stop)

    p_back = sub.add_parser("backfill", help="Scan AGY transcripts and backfill llm_usage")
    p_back.add_argument("--transcript", help="Specific transcript.jsonl path")
    p_back.set_defaults(func=cmd_backfill)

    args = parser.parse_args()
    return args.func(args)


if __name__ == "__main__":
    raise SystemExit(main())
