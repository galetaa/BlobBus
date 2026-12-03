"""Regression cases for rolling admission, process leases and restart boundaries."""
import fcntl
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analysis"))
import campaign


def execution(root):
    args = SimpleNamespace(rolling=True, memory_mib=256, min_free_bytes=1, max_seconds=None,
                           max_storage_bytes=None, retry_incomplete=False)
    return campaign.Execution(root, {"tasks": [], "cells": [], "runtime": {}, "analysis": {}}, "pin", args)


class RollingCampaignTests(unittest.TestCase):
    def test_preflight_needs_space_for_next_group_and_its_replay(self):
        plan = {"tasks": [{"id": "a", "estimatedOutputBytes": 10}, {"id": "b", "estimatedOutputBytes": 40}]}
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            with patch("campaign.shutil.disk_usage", return_value=SimpleNamespace(free=30)):
                rolled = campaign.preflight(root, plan, "pin", minimum_free=10, rolling=True)
                self.assertEqual((rolled["status"], rolled["estimatedRemainingBytes"]), ("READY", 50))
                self.assertEqual(rolled["estimatedRequiredFreeBytes"], 30)
                self.assertEqual(campaign.preflight(root, plan, "pin", 10)["status"], "BLOCKED_RESOURCE")
            with patch("campaign.shutil.disk_usage", return_value=SimpleNamespace(free=29)):
                self.assertEqual(campaign.preflight(root, plan, "pin", 10, rolling=True)["status"], "BLOCKED_RESOURCE")

    def test_child_publishes_checkpoint_before_paused_and_holds_worker_lease(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            directory = root / "group"
            directory.mkdir()
            with (root / "worker.lock").open("w") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                with patch.dict(os.environ, {"BB_CAMPAIGN_CONTROL_DIR": str(root), "BB_CAMPAIGN_LOCK_FD": str(lock.fileno())}):
                    worker = execution(root)
                code = """
import json, os, sys, time
from pathlib import Path
os.fstat(int(os.environ["BB_CAMPAIGN_LOCK_FD"]))
root, directory = Path(os.environ["BB_CAMPAIGN_CONTROL_DIR"]), Path(os.environ["BB_CAMPAIGN_RUN_DIR"])
(root / "started").touch()
while not (root / "pause.request").exists(): time.sleep(0.005)
end = time.monotonic() + 5
while time.monotonic() < end and not (root / "status.json").exists(): time.sleep(0.005)
assert json.loads((root / "status.json").read_text())["status"] == "PAUSING"
(directory / "checkpoint.json").write_text('{"offset":4}')
print(json.dumps({"status":"PAUSED_CHECKPOINTED"}))
"""
                def pause():
                    for _ in range(500):
                        if (root / "started").exists():
                            worker.marker.touch()
                            return
                        time.sleep(0.01)

                requester = threading.Thread(target=pause)
                requester.start()
                try:
                    with self.assertRaisesRegex(campaign.Paused, "CHECKPOINT_REQUESTED"):
                        worker.execute([sys.executable, "-c", code], "run", directory)
                finally:
                    requester.join()
                self.assertEqual(json.loads((directory / "checkpoint.json").read_bytes()), {"offset": 4})
                worker.marker.unlink()
                inspection = 'import os,json; os.fstat(int(os.environ["BB_CAMPAIGN_LOCK_FD"])); print(json.dumps("BB_CAMPAIGN_CONTROL_DIR" in os.environ))'
                exposed, _ = worker.execute([sys.executable, "-c", inspection], "verify")
                self.assertFalse(exposed)

    def test_checkpoint_resumes_in_place_and_interrupted_prefix_is_preserved(self):
        task = {"id": "research/1", "kind": "research", "split": "training", "scenario": "W1-01",
                "seed": 1, "content": "zero", "fee": "medium", "preset": "paired", "experiment": "variant"}
        for saved, failed in ((False, False), (True, False), (True, True)):
            with self.subTest(saved=saved, failed=failed), tempfile.TemporaryDirectory() as name:
                root = Path(name)
                worker = execution(root)
                directory = root / "runs" / task["id"]
                directory.mkdir(parents=True)
                (directory / "progress.json").write_text("source")
                if saved:
                    (directory / "checkpoint.json").write_text("{}")
                if failed:
                    (directory / "failure.json").write_text("{}")

                def run(_argv, _log, run_dir):
                    self.assertEqual(run_dir, directory)
                    if saved and not failed:
                        self.assertTrue((directory / "checkpoint.json").is_file())
                        self.assertFalse((root / "attempts").exists())
                    else:
                        self.assertFalse(directory.exists())
                        archived = list((root / "attempts").rglob("progress.json"))
                        self.assertEqual([p.read_text() for p in archived], ["source"])
                    raise campaign.Paused("TEST_CUT")

                worker.execute = run
                with self.assertRaisesRegex(campaign.Paused, "TEST_CUT"):
                    worker.run_task(task)
                self.assertFalse((root / "receipts").exists())

    def test_verified_receipt_is_checked_before_skip_and_corruption_fails(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            task = {"id": "core/group", "kind": "core", "split": "training"}
            campaign.write_once(root / "receipts/core/group.json", {})
            worker = execution(root)
            with patch("campaign.checked_run", side_effect=ValueError("receipt checksum mismatch")), \
                 patch.object(worker, "execute", side_effect=AssertionError("unexpected child")):
                with self.assertRaisesRegex(ValueError, "checksum"):
                    worker.run_task(task)
            self.assertFalse(worker.accepted)

    def test_rolling_inventory_includes_progress_database_and_recovered_tails(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            campaign.write_once(root / "manifest.json", {})
            campaign.write_once(root / "result.json", {"files": []})
            campaign.write_once(root / "journal-tails" / "tail.bin", {"cut": "before resume"})
            (root / "progress-history.sqlite").write_bytes(b"history")
            names = set(campaign.artifact_hashes(root, with_history=True))
            self.assertEqual(names, {"result.json", "manifest.json", "journal-tails/tail.bin", "progress-history.sqlite"})
            self.assertEqual(set(campaign.artifact_hashes(root)), {"result.json", "manifest.json"})

    def test_hardlinked_data_consumes_one_allocation(self):
        with tempfile.TemporaryDirectory() as name:
            root = Path(name)
            a = root / "a"
            a.write_bytes(bytes(16384))
            allocated = campaign.used_bytes(root)
            self.assertGreater(allocated, 0)
            os.link(a, root / "b")
            self.assertEqual(campaign.used_bytes(root), allocated)


if __name__ == "__main__":
    unittest.main()
