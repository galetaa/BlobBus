"""A saved replay receipt must refer to the exact result consumed by analysis."""

import copy
import json
import tempfile
import unittest
from pathlib import Path

from campaign_analysis import artifact_hashes, checked_run
from paired import sha256_file


class ReplayReceiptTest(unittest.TestCase):
    def test_replay_result_digest_cannot_disagree_with_current_artifacts(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            task = {
                "id": "core/W1-01/pseudorandom/medium/training/1001",
                "kind": "core", "split": "training", "scenario": "W1-01",
                "content": "pseudorandom", "fee": "medium", "seed": 1001,
            }
            plan = {"runtime": {"modelSha256": "test-model"}, "analysis": {}}
            directory = root / "runs" / task["id"]
            directory.mkdir(parents=True)
            manifest = {
                "modelSha256": "test-model", "mode": "training-grid",
                **{key: task[key] for key in ("scenario", "content", "fee", "seed")},
            }
            (directory / "manifest.json").write_text(json.dumps(manifest))
            result = {
                "status": "COMPLETED", "source": "SIMULATED_EXOGENOUS",
                "manifestSha256": sha256_file(directory / "manifest.json"),
                "files": [], "results": [], "offered": 0,
            }
            (directory / "result.json").write_text(json.dumps(result))
            receipt = {
                "task": task, "planSha256": "test-plan",
                **plan, "artifacts": artifact_hashes(directory),
                "verification": {
                    "verified": True,
                    "resultSha256": sha256_file(directory / "result.json"),
                },
            }
            target = root / "receipts" / (task["id"] + ".json")
            target.parent.mkdir(parents=True)
            target.write_text(json.dumps(receipt))
            self.assertEqual(checked_run(root, task, plan, "test-plan")["result"], result)

            stale = copy.deepcopy(receipt)
            stale["verification"]["resultSha256"] = "0" * 64
            target.write_text(json.dumps(stale))
            with self.assertRaisesRegex(ValueError, "replay result checksum mismatch"):
                checked_run(root, task, plan, "test-plan")

            stale["verification"].pop("resultSha256")
            target.write_text(json.dumps(stale))
            with self.assertRaisesRegex(ValueError, "replay result checksum mismatch"):
                checked_run(root, task, plan, "test-plan")


if __name__ == "__main__":
    unittest.main()
