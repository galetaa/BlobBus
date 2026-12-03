import os
from pathlib import Path
import tempfile
import unittest

from plan_preflight import PLAN_PATH, plan_sizing


class PlanSizingTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.workspace = Path(temporary.name)
        self.addCleanup(temporary.cleanup)
        for directory in ("study", "environment"):
            (self.workspace / directory).mkdir(mode=0o700)

    def test_pinned_plan_and_free_space_are_separate_and_campaign_remains_unqualified(self):
        result = plan_sizing(PLAN_PATH, self.workspace)
        self.assertEqual(result["status"], "READY_ENGINEERING")
        self.assertEqual(result["groups"], 5024)
        counts = {(group["kind"], group["split"]): group["groups"] for group in result["groupsByKindAndSplit"]}
        self.assertEqual(counts["core", "training"], 750)
        self.assertEqual(counts["core", "held-out"], 3000)
        self.assertEqual(sum(v for (kind, _), v in counts.items() if kind == "research"), 1274)
        self.assertEqual(result["logicalOutputEstimateBytes"], 10_181_999_243_264)
        self.assertFalse(result["estimateIsBound"])
        self.assertIsNone(result["retainedCompactForecastBytes"])
        self.assertFalse(result["fullCampaignCapacityQualified"])
        self.assertGreater(result["filesystemPools"][0]["physicalFreeBytes"], 0)
        self.assertEqual(list((self.workspace / "study").iterdir()), [])

    def test_modified_plan_is_rejected_even_when_valid_json(self):
        other = self.workspace / "plan.json"
        other.write_bytes(PLAN_PATH.read_bytes() + b"\n")
        with self.assertRaisesRegex(ValueError, "Plan bytes"):
            plan_sizing(other, self.workspace)

    def test_blocked_workspace_cannot_pass_even_when_plan_pin_verifies(self):
        os.chmod(self.workspace / "environment", 0o755)
        result = plan_sizing(PLAN_PATH, self.workspace)
        self.assertEqual(result["status"], "BLOCKED_ENGINEERING")
        self.assertTrue(result["workspaceBlockers"])


if __name__ == "__main__":
    unittest.main()
