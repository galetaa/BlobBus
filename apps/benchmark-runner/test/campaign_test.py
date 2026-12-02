"""Fast contract tests; the documented small-slice integration exercises real runs."""
import copy
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analysis"))
import campaign
from campaign_plan import digest, expected_offers, make_plan, validate_plan
from campaign_analysis import analyze


class CampaignTests(unittest.TestCase):
    def test_full_and_slice_coverage_cannot_be_silently_reduced(self):
        full = make_plan(research="none")
        self.assertEqual(len(full["cells"]), 150)
        self.assertEqual(sum(t["split"] == "training" for t in full["tasks"]), 750)
        self.assertEqual(sum(t["split"] == "held-out" for t in full["tasks"]), 3000)
        self.assertGreater(full["resourceEstimate"]["retainedOutputBytes"], 267 * 10**9)
        small = make_plan(["W1-01"], ["pseudorandom"], ["medium"], research="none")
        self.assertEqual(len(small["tasks"]), 25)
        self.assertEqual(small["scope"], "DECLARED_SLICE")
        self.assertFalse(small["coverageTarget"]["fullG7Claim"])
        validate_plan(small, digest(small))
        changed = copy.deepcopy(small)
        changed["tasks"].pop()
        with self.assertRaisesRegex(ValueError, "exactly cover"):
            validate_plan(changed, digest(changed))
        with self.assertRaisesRegex(ValueError, "pin mismatch"):
            validate_plan(changed, digest(small))

    def test_all_variants_are_explicit_and_diagnostic_is_separate(self):
        normal = make_plan(core=False, research="smoke")
        diagnostic = make_plan(core=False, research="smoke", diagnostic_variants=True)
        self.assertEqual(len(normal["tasks"]), 49)
        self.assertEqual(len({t["experiment"] for t in normal["tasks"]}), 24)
        self.assertEqual(diagnostic["scope"], "DIAGNOSTIC_VARIANT_SMOKE")
        self.assertEqual(sum(t["series"] == "fault" for t in diagnostic["tasks"]), 3)
        self.assertTrue(all(t["scenario"] == "W1-01" for t in diagnostic["tasks"] if t["series"] != "fault"))
        self.assertNotEqual(normal["tasks"], diagnostic["tasks"])
        validate_plan(diagnostic, digest(diagnostic))

    def test_burst_at_horizon_is_not_an_arrival_interval(self):
        row = {"arrivalsPerSecond": 1, "burst": {"firstAtMs": 0, "everyMs": 1000, "durationMs": 1000, "arrivalsPerSecond": 2}}
        self.assertEqual(expected_offers(row, 2000), 4)

    def test_immutable_evidence_and_missing_pair_are_fail_closed(self):
        small = make_plan(["W1-01"], ["pseudorandom"], ["medium"], research="none")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            campaign.write_once(root / "value.json", {"v": 1})
            campaign.write_once(root / "value.json", {"v": 1})
            with self.assertRaisesRegex(ValueError, "immutable"):
                campaign.write_once(root / "value.json", {"v": 2})
            report = analyze(root, small, digest(small))
            self.assertEqual(report["status"], "INCOMPLETE")
            self.assertEqual(report["coverage"]["observed"], {"PENDING": 25})
            self.assertEqual(report["core"][0]["contrasts"], {})
            self.assertEqual(report["g7"], "NOT_CLOSED_BY_SIMULATION")
            with patch("campaign.shutil.disk_usage", return_value=type("Disk", (), {"free": 1})()):
                self.assertEqual(campaign.preflight(root, small, digest(small))["status"], "BLOCKED_RESOURCE")

    def test_interrupted_preseal_selection_is_recomputed_before_release(self):
        plan = make_plan(["W1-01"], ["pseudorandom"], ["medium"], research="none")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            execution = campaign.Execution.__new__(campaign.Execution)
            execution.root, execution.plan, execution.plan_sha = root, plan, digest(plan)
            expected = {"selection": "training-only-recomputed-settings"}
            execution.execute = lambda *_args: (expected, {})
            path = root / "selections" / (plan["cells"][0]["key"] + ".json")
            campaign.write_once(path, {"selection": "modified-after-crash"})
            with patch("campaign.checked_run", return_value={}):
                with self.assertRaisesRegex(ValueError, "immutable evidence differs"):
                    execution.seal_training()
            self.assertFalse((root / "training-release.json").exists())


if __name__ == "__main__":
    unittest.main()
