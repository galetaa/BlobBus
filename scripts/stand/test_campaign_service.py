import gzip
import json
import os
import sqlite3
from pathlib import Path
import tempfile
import time
import unittest

from campaign_service import (
    ANALYSIS,
    Campaign,
    atomic_json,
    digest,
    generation_speed,
    model_phase_progress,
    replay_sample,
)


# Stand-in is scoped to the process/lock test. Real scientific replay is tested by the runner.
COOPERATIVE_CHILD = """
import json, os, sys, time
from pathlib import Path
directory = Path(sys.argv[2])
assert os.fstat(int(os.environ["BB_CAMPAIGN_LOCK_FD"]))
control = Path(os.environ["BB_CAMPAIGN_CONTROL_DIR"])
(control/"child-started").write_text("1")
while not (control/"pause.request").is_file(): time.sleep(0.02)
(directory/"status.json").write_text(json.dumps({"status":"PAUSED","reason":"CHECKPOINT_REQUESTED"}))
"""


class CampaignServiceTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.service = Campaign(Path(temporary.name) / "workspace")
        self.service.directories()
        script = self.service.runtime / ANALYSIS / "campaign.py"
        script.parent.mkdir(parents=True)
        script.write_text(COOPERATIVE_CHILD)
        plan = self.service.study / "plan.json"
        atomic_json(
            plan,
            {
                "tasks": [
                    {"id": "core/first", "kind": "core", "split": "training"},
                    {"id": "core/second", "kind": "core", "split": "training"},
                ]
            },
        )
        index = self.service.runtime / "runtime-index.json"
        atomic_json(index, {"files": {str(ANALYSIS / "campaign.py"): digest(script)}})
        atomic_json(
            self.service.installation,
            {"planSha256": digest(plan), "runtimeIndexSha256": digest(index)},
        )

    def test_detached_worker_idempotent_start_and_persistent_pause(self):
        service = self.service
        self.addCleanup(service.pause, 5)
        self.assertEqual(service.start()[0]["state"], "RUNNING")
        for _ in range(100):
            if (service.control / "child-started").exists():
                break
            time.sleep(0.02)
        self.assertTrue((service.control / "child-started").exists())
        first = (service.control / "service.json").read_bytes()
        self.assertEqual(service.start()[1], 0)
        self.assertEqual((service.control / "service.json").read_bytes(), first)
        result, code = Campaign(service.workspace).pause(5)
        self.assertEqual((code, result["workerActive"], result["state"]), (0, False, "PAUSED"))
        self.assertEqual(service.pause(1)[1], 0)
        self.assertEqual(Campaign(service.workspace).start()[0]["state"], "RUNNING")
        self.assertFalse(service.pause_request.exists())

    def test_pin_mismatch_prevents_launch(self):
        (self.service.runtime / ANALYSIS / "campaign.py").write_text("raise SystemExit(1)")
        with self.assertRaisesRegex(ValueError, "Frozen runtime file has changed"):
            self.service.start()
        self.assertFalse(self.service.busy())

    def test_receipt_percent_stage_and_recent_window(self):
        study = self.service.study
        rows = [
            {"id": str(i), "kind": "core", "split": "training" if i < 3 else "held-out"}
            for i in range(5)
        ]
        atomic_json(study / "plan.json", {"tasks": rows})
        receipts = study / "receipts"
        receipts.mkdir()
        for name in ("0", "1", "unknown"):
            atomic_json(receipts / (name + ".json"), {})
        old = time.time() - 3700
        os.utime(receipts / "0.json", (old, old))
        view = self.service.status()
        self.assertEqual(view["overallPercent"], 40)
        self.assertEqual(
            view["stage"],
            {"kind": "core", "split": "training", "verified": 2, "total": 3, "percent": 66.67},
        )
        self.assertEqual(view["speed"], {"verifiedGroupsLastHour": 1})
        atomic_json(receipts / "2.json", {})
        self.assertEqual(self.service.status()["stage"]["percent"], 0)
        for name in ("3", "4"):
            atomic_json(receipts / (name + ".json"), {})
        complete = self.service.status()
        self.assertEqual(complete["overallPercent"], 100)
        self.assertNotIn("stage", complete)

    def test_observed_speed_stays_in_current_generation(self):
        directory = self.service.study

        def sample(start, ms, offered):
            return {
                "startedAt": start,
                "elapsedMs": ms,
                "sampledAt": "now",
                "offered": offered,
                "phase": "GENERATING",
            }

        samples = [
            sample("before pause", 20000, 50),
            sample("resumed", 20, 50),
            sample("resumed", 40000, 200),
            sample("resumed", 42000, 240),
        ]
        with sqlite3.connect(directory / "progress-history.sqlite") as db:
            db.execute("CREATE TABLE samples (id INTEGER PRIMARY KEY, json_gzip BLOB)")
            for row in samples:
                db.execute(
                    "INSERT INTO samples(json_gzip) VALUES (?)",
                    (gzip.compress(json.dumps(row).encode()),),
                )
        self.assertEqual(generation_speed(directory, samples[-1])["offeredEventsPerSecond"], 20)
        self.assertEqual(generation_speed(directory, samples[1]), {})
        self.assertEqual(generation_speed(directory, dict(samples[-1], phase="DRAINING")), {})

    def test_model_clock_and_identity_of_verification_replay(self):
        design = {"timelineMs": {"warmup": 10, "steady": 20}, "analysis": {"censorAtMs": 50}}

        def percent(phase, t):
            return model_phase_progress({"phase": phase, "modelTimeMs": t}, design)[
                "modelTimePercent"
            ]

        self.assertEqual(percent("GENERATING", 15), 50)
        self.assertEqual(percent("DRAINING", 35), 25)
        self.assertEqual(percent("DRAINING", 29), 0)
        self.assertIsNone(model_phase_progress({"phase": "WRITING", "modelTimeMs": 50}, design))
        source = self.service.study / "source"
        replay = self.service.study / "replay-tmp/example/run"
        source.mkdir()
        replay.mkdir(parents=True)
        atomic_json(source / "manifest.json", {"seed": 1})
        atomic_json(replay / "manifest.json", {"seed": 2})
        atomic_json(replay / "progress.json", {"phase": "GENERATING"})
        self.assertEqual(replay_sample(self.service.study, source), {})
        atomic_json(replay / "manifest.json", {"seed": 1})
        self.assertEqual(replay_sample(self.service.study, source), {"phase": "GENERATING"})
