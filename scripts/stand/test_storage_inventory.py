import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from storage_inventory import HARD_LIMITS, capacity_by_device, inventory, workspace_inventory


TEMPLATE = Path(__file__).resolve().parents[2] / "docs" / "LOCAL_STAND_PROFILE_150GB.json"


class StorageInventoryTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.study = self.root / "study"
        self.env = self.root / "environment"
        self.profile = json.loads(TEMPLATE.read_text())
        self.profile["paths"].update(studyRoot=str(self.study), environmentRoot=str(self.env))
        paths = self.profile["environment"]["ownedPaths"]
        self.profile["environment"]["ownedPaths"] = {key: str(self.env / key) for key in paths}

    def test_proposed_paths_share_one_real_filesystem_without_creating_anything(self):
        report = inventory(self.profile)
        self.assertEqual(list(self.root.iterdir()), [])
        self.assertEqual(report["roots"]["research"]["observedDirectory"], str(self.root))
        self.assertEqual(len(report["filesystemPools"]), 1)
        self.assertEqual(report["filesystemPools"][0]["requiredFreshCapacityBytes"], 200_000_000_000)
        self.assertIsNone(report["roots"]["research"]["effectiveQuotaLimitBytes"])
        self.assertEqual(report["status"], "BLOCKED_STORAGE_ISOLATION")

    def test_capacity_is_not_counted_twice_on_same_device_even_at_hard_boundary(self):
        r = {"device": "8:1", "physicalFreeBytes": 200_000_000_000, "freeInodes": 100}
        e = {**r, "physicalFreeBytes": 199_999_999_999, "freeInodes": 50}
        pool, = capacity_by_device({"research": r, "environment": e}, HARD_LIMITS)
        self.assertFalse(pool["freeSpaceMeetsFreshBudget"])
        self.assertEqual(pool["freeInodes"], 50)
        e["device"] = "8:2"
        distinct = capacity_by_device({"research": r, "environment": e}, HARD_LIMITS)
        self.assertTrue(all(p["freeSpaceMeetsFreshBudget"] for p in distinct))

    def test_symlink_escape_and_self_attested_limits_do_not_establish_isolation(self):
        self.env.mkdir()
        (self.env / "sqlite").symlink_to(self.root)
        for key in HARD_LIMITS:
            self.profile[key]["quotaEffectiveLimitVerified"] = True
        report = inventory(self.profile)
        self.assertIn("sqlite: canonical path escapes the environment root", report["blockers"])
        self.assertEqual(report["declaredEnvironmentPaths"]["sqlite"]["canonicalPath"], str(self.root))
        self.assertIsNone(report["roots"]["environment"]["effectiveQuotaLimitBytes"])

    def test_reserve_is_included_and_the_profile_rejects_gib_in_decimal_field(self):
        self.profile["research"]["hardLimitBytes"] = 150 * 1024**3
        with self.assertRaises(ValueError):
            inventory(self.profile)
        self.profile["research"]["hardLimitBytes"] = 150_000_000_000
        self.profile["research"]["envelopes"]["emergencyReserveBytes"] = 0
        with self.assertRaises(ValueError):
            inventory(self.profile)

    def test_engineering_roots_use_only_available_space_without_fixed_budgets(self):
        for path in (self.study, self.env):
            path.mkdir(mode=0o700)
        report = workspace_inventory(self.root)
        self.assertEqual(report["status"], "READY_ENGINEERING")
        self.assertFalse(report["quotaQualified"])
        self.assertEqual(report["blockers"], [])
        self.assertNotIn("requiredFreshCapacityBytes", report["filesystemPools"][0])
        self.assertEqual(list(self.study.iterdir()), [])

    def test_missing_or_shared_engineering_directory_blocks_readiness(self):
        self.env.mkdir(mode=0o700)
        os.chmod(self.env, 0o755)
        report = workspace_inventory(self.root)
        self.assertEqual(report["status"], "BLOCKED_ENGINEERING")
        self.assertTrue(any("study: directory does not exist" in issue for issue in report["blockers"]))
        self.assertTrue(any("environment: expected a private" in issue for issue in report["blockers"]))

    def test_engineering_workspace_rejects_linked_or_identical_roots(self):
        self.study.mkdir(mode=0o700)
        self.env.symlink_to(self.study, target_is_directory=True)
        self.assertEqual(workspace_inventory(self.root)["status"], "BLOCKED_ENGINEERING")


if __name__ == "__main__":
    unittest.main()
