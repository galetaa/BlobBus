import os
from pathlib import Path
import tempfile
import time
import unittest

from campaign_service import ANALYSIS, Campaign, atomic_json, digest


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
        atomic_json(plan, {"tasks": [{"id": "core/first"}, {"id": "core/second"}]})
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
