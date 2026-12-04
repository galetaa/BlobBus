import json
from pathlib import Path
import tempfile
import unittest

from campaign_eta import estimate_remaining


class CampaignEtaTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.receipts = Path(temporary.name)
        self.tasks = [
            {
                "id": key,
                "kind": "core",
                "preset": "grid",
                "scenario": scenario,
                "estimatedOutputBytes": size,
            }
            for key, scenario, size in (("a", "A", 10), ("b", "A", 10), ("c", "B", 20))
        ]
        (self.receipts / "a.json").write_text(
            json.dumps(
                {
                    "invocation": {"elapsedSeconds": 60},
                    "verificationExecution": {"elapsedSeconds": 100},
                }
            )
        )

    def test_running_group_and_unseen_profile(self):
        result = estimate_remaining(self.tasks, {"a": 1}, self.receipts, "RUN", 20)
        self.assertEqual((result["groupSeconds"], result["campaignSeconds"]), (140, 460))
        self.assertEqual(result["extrapolatedGroups"], 1)
        resumed = estimate_remaining(self.tasks, {"a": 1}, self.receipts, "RUN", 0, 0.5)
        self.assertEqual(resumed["groupSeconds"], 130)

    def test_verification_and_overrun(self):
        result = estimate_remaining(self.tasks, {"a": 1}, self.receipts, "VERIFY", 70)
        self.assertEqual((result["groupSeconds"], result["campaignSeconds"]), (30, 350))
        result = estimate_remaining(self.tasks[:2], {"a": 1}, self.receipts, "VERIFY", 101)
        self.assertTrue(result["phaseOverEstimate"])
        self.assertIsNone(result["groupSeconds"])
        self.assertIsNone(result["campaignSeconds"])

    def test_missing_and_complete(self):
        self.assertIsNone(estimate_remaining(self.tasks, {}, self.receipts)["campaignSeconds"])
        (self.receipts / "a.json").write_text('{"invocation":null}')
        self.assertIsNone(estimate_remaining(self.tasks, {"a": 1}, self.receipts)["groupSeconds"])
        self.assertEqual(
            estimate_remaining(self.tasks, dict.fromkeys("abc"), self.receipts)["campaignSeconds"],
            0,
        )
