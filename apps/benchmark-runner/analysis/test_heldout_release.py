import copy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from heldout_release import TRAINING, checked_json, comparison_arms, publish, registry
from paired import PROTOCOL


class HeldoutReleaseTest(unittest.TestCase):
    def test_registry_contains_the_reviewed_cell_choices_and_disjoint_full_split(self):
        plan = registry()
        self.assertEqual(plan["heldOutSeeds"], list(range(2001, 2021)))
        self.assertTrue(set(plan["trainingSeeds"]).isdisjoint(plan["heldOutSeeds"]))
        self.assertEqual(
            len(plan["cells"]), len({c["selectionSha256"] for c in plan["cells"]})
        )
        design = json.loads((PROTOCOL / "design.json").read_bytes())
        for cell in plan["cells"]:
            selected = checked_json(
                TRAINING / cell["selection"], cell["selectionSha256"]
            )
            self.assertEqual(cell["arms"], comparison_arms(selected, design))
            self.assertEqual(list(cell["arms"]), design["presets"])
            self.assertEqual(len(set(a["journal"] for a in cell["arms"].values())), 8)

    def test_changed_tuning_cannot_be_labeled_as_the_stock_control(self):
        design = json.loads((PROTOCOL / "design.json").read_bytes())
        cell = registry()["cells"][0]
        selected = copy.deepcopy(
            checked_json(TRAINING / cell["selection"], cell["selectionSha256"])
        )
        selected["policies"]["calldata_batched_v1"]["selected"]["timeoutMs"] = 15000
        with self.assertRaisesRegex(ValueError, "cannot execute selected settings"):
            comparison_arms(selected, design)
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            checked_json(TRAINING / cell["selection"], "f" * 64)

    def test_freeze_and_published_results_survive_retries(self):
        with TemporaryDirectory() as temp:
            path = Path(temp) / "freeze.json"
            publish(path, {"seeds": [2001, 2002]})
            first = path.stat()
            publish(path, {"seeds": [2001, 2002]})
            self.assertEqual(first.st_ino, path.stat().st_ino)
            with self.assertRaisesRegex(ValueError, "different existing"):
                publish(path, {"seeds": [2001]})
            self.assertEqual(json.loads(path.read_bytes()), {"seeds": [2001, 2002]})


if __name__ == "__main__":
    unittest.main()
