import json
import tempfile
import unittest
from pathlib import Path
from fractions import Fraction
from paired import PROTOCOL
from select_training import select, summarize, training_cell


class SelectionTest(unittest.TestCase):
    def test_front_and_tie_break_are_exact_above_js_integer_range(self):
        default, fast, cheap, dominated, tied = (
            (60000, 7500),
            (15000, 7500),
            (300000, 7500),
            (60000, 9000),
            (60000, 10000),
        )

        def observation(delay, cost):
            return {
                "eligible": True,
                "metrics": {
                    "coverage": 1,
                    "missRatio": Fraction(1, 7),
                    "p95Ms": delay,
                    "paidWei": 2**90 + cost,
                },
            }

        values = {
            default: observation(50, 10),
            fast: observation(30, 11),
            cheap: observation(55, 1),
            dominated: observation(66, 11),
            tied: observation(50, 10),
        }
        winner, front, _ = select(values, default)
        self.assertEqual(winner, default)
        self.assertEqual(set(front), {default, fast, cheap, tied})
        values[fast] = observation(30, 10)
        self.assertEqual(select(values, default)[0], fast)
        values[fast]["eligible"] = False
        self.assertEqual(select(values, default)[0], default)

    def test_incomplete_seed_and_undefined_metrics_cannot_qualify(self):
        row = {
            "steady": {
                "uniqueFinalized": 4,
                "offered": 4,
                "misses": 0,
                "due": 4,
                "conditionalAcceptedToRpcP95Ms": 10,
            },
            "completeness": "COMPLETE",
            "financialStatus": "SETTLED",
            "finalizedWei": "1000000000000000001",
        }
        self.assertTrue(summarize([row] * 5)["eligible"])
        provisional = {
            **row,
            "completeness": "UNRESOLVED",
            "financialStatus": "UNRESOLVED",
        }
        candidate = summarize([row] * 4 + [provisional])
        self.assertFalse(candidate["eligible"])
        self.assertIsNone(candidate["metrics"]["paidWei"])
        self.assertEqual(candidate["incompleteSeeds"], 1)
        self.assertEqual(
            select({(60000, None): candidate}, (60000, None))[2],
            "NO_ELIGIBLE_CONFIGURATION",
        )
        empty = {
            **row,
            "steady": {
                **row["steady"],
                "offered": 0,
                "due": 0,
                "uniqueFinalized": 0,
                "conditionalAcceptedToRpcP95Ms": None,
            },
        }
        self.assertFalse(summarize([empty] * 5)["eligible"])

    def test_selection_rejects_holdout_missing_and_mixed_cells_before_replay(self):
        with tempfile.TemporaryDirectory() as temp:

            resources = json.loads((PROTOCOL / "design.json").read_bytes())["resources"]

            def manifest(seed, fee, limits=resources):
                d = Path(temp) / str(seed)
                d.mkdir()
                (d / "manifest.json").write_text(
                    json.dumps({"mode": "training-grid", "seed": seed, "fee": fee, "resources": limits})
                )
                return d

            with self.assertRaisesRegex(ValueError, "frozen study resources"):
                training_cell([manifest(1003, "low", {**resources, "totalBudgetWei": "0"})])
            first = manifest(1001, "low")
            with self.assertRaisesRegex(ValueError, "all five"):
                training_cell([first])
            with self.assertRaisesRegex(ValueError, "distinct training"):
                training_cell([first, first])
            with self.assertRaisesRegex(ValueError, "differ"):
                training_cell([first, manifest(1002, "high")])
            with self.assertRaisesRegex(ValueError, "distinct training"):
                training_cell([manifest(2001, "low")])
