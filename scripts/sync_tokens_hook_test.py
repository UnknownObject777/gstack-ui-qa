"""Synthetic AGY transcripts only. Never scan the user's conversations."""

import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("sync-tokens-hook.py")
spec = importlib.util.spec_from_file_location("sync_tokens_hook", SCRIPT)
hook = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hook)


def turn(step, second, **fields):
    return {
        "step_index": step,
        "created_at": f"2026-01-01T00:00:{second:02d}Z",
        "input_tokens": 10,
        "output_tokens": 2,
        **fields,
    }


class SyncTokensTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = Path(tmp.name)
        self.transcript = self.data / "brain" / "example" / "logs" / "transcript.jsonl"
        self.transcript.parent.mkdir(parents=True)
        self.telemetry = self.data / "telemetry.jsonl"
        self.append({"content": "QA_RUN_ID=run_123"})

    def append(self, *rows):
        with self.transcript.open("a", encoding="utf-8") as stream:
            for row in rows:
                stream.write(json.dumps(row) + "\n")

    def sync(self, *args, payload=None):
        result = subprocess.run(
            [sys.executable, str(SCRIPT), "--data-dir", str(self.data), *args],
            input=json.dumps(payload), text=True, capture_output=True, check=True,
        )
        self.assertEqual(result.stderr, "")
        return json.loads(result.stdout)

    def test_stop_then_backfill_only_appends_when_transcript_grows(self):
        self.append(turn(1, 0))
        self.sync("hook-stop", payload={
            "conversationId": "example", "transcriptPath": str(self.transcript),
        })
        before = self.telemetry.read_bytes()
        stats = self.sync("backfill", "--transcript", str(self.transcript))
        self.assertEqual(stats, {"scannedTranscripts": 1, "matchedRuns": ["run_123"]})
        self.assertEqual(self.telemetry.read_bytes(), before)
        self.append(turn(2, 1))
        self.sync("backfill", "--transcript", str(self.transcript))
        self.sync("backfill", "--transcript", str(self.transcript))
        rows = [json.loads(line) for line in self.telemetry.read_text(encoding="utf-8").splitlines()]
        self.assertEqual([(r["run_id"], r["turns"], r["total_tokens"]) for r in rows],
                         [("run_123", 1, 12), ("run_123", 2, 24)])

    def test_identity_includes_conversation_run_turns_and_tokens(self):
        self.append(turn(1, 0))
        event, = hook.analyze_transcript(self.transcript)
        others = [dict(event, conversation_id="other"), dict(event, run_id="run_456"),
                  dict(event, turns=2), dict(event, total_tokens=13)]
        original = 'broken line\n' + json.dumps(dict(event, event="other")) + "\n"
        self.telemetry.write_text(original, encoding="utf-8")
        batch = [event, dict(event, ts="later"), *others]
        changed = hook.append_usage_events(self.data, batch)
        self.assertEqual(changed, [e["run_id"] for e in [event, *others]])
        self.assertEqual(hook.append_usage_events(self.data, batch), [])
        self.assertTrue(self.telemetry.read_text(encoding="utf-8").startswith(original))

    def test_appending_after_an_unterminated_line_preserves_it(self):
        original = '{"event":"other"}'
        self.telemetry.write_text(original, encoding="utf-8")
        event, = hook.analyze_transcript(self.transcript)
        hook.append_usage_events(self.data, [event])
        first, second = self.telemetry.read_text(encoding="utf-8").splitlines()
        self.assertEqual(first, original)
        self.assertEqual(json.loads(second), event)

    def test_only_image_tool_calls_split_turn_timings(self):
        self.append(
            turn(1, 0, content="Use read_file to inspect shot.png"),
            turn(2, 1, output="read_file ImageOptions sample.png"),
            turn(3, 2, tool_calls=[{"name": "read_file", "args": {"Path": "shot.png"}}]),
            turn(4, 5, tool_calls=[{"name": "read_file", "args": '{"Path":"other.JPG"}'}]),
            turn(5, 8),
        )
        event, = hook.analyze_transcript(self.transcript)
        self.assertEqual(event["image_read_steps"], 2)
        self.assertEqual(event["first_image_step"], 3)
        self.assertEqual(event["pre_image_avg_turn_ms"], 1000)
        self.assertEqual(event["post_image_avg_turn_ms"], 3000)
        self.assertEqual(event["ttft_image_ratio"], 3.0)

    def test_commands_and_hints_are_not_image_reads(self):
        self.append(
            turn(1, 0, tool_calls=[{"name": "run_command", "args": {"command": "echo read_file x.png"}}]),
            turn(2, 1, tool_calls=[{"name": "read_file", "args": {"Path": "notes.txt", "hint": "x.png"}}]),
            turn(3, 2, tool_calls=[{"name": "read_file", "args": "invalid.json for x.png"}]),
            turn(4, 3, content={"read_file_hint": "ImageOptions for screen.png"}),
        )
        event, = hook.analyze_transcript(self.transcript)
        self.assertEqual(event["image_read_steps"], 0)
        self.assertIsNone(event["first_image_step"])
        self.assertIsNone(event["ttft_image_ratio"])

    def test_repeated_rows_and_calls_count_one_step(self):
        call = {"name": "read_file", "arguments": {"Path": "frame", "ImageOptions": {}}}
        row = turn(1, 0, tool_calls=[call, call])
        self.append(row, row)
        event, = hook.analyze_transcript(self.transcript)
        self.assertEqual(event["image_read_steps"], 1)
        self.assertEqual(event["first_image_step"], 1)


if __name__ == "__main__":
    unittest.main()
