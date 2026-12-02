import copy
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "analysis"))
from network_comparison import analyze_network


class NetworkPairTests(unittest.TestCase):
    def fixture(self, seeds):
        plan = {"source": "LOCAL_EL_CL", "scope": "DECLARED_NETWORK_SLICE", "rows": [
            {"series": "CONTROLLED_COMPARISON", "preset": "calldata_immediate_v1", "scenario": "W1-1", "fork": "electra", "seed": seed}
            for seed in seeds]}
        report = {"source": "LOCAL_EL_CL", "planSha256": "a" * 64, "pairs": [
            {"baseline": "calldata_immediate_v1", "scenario": "W1-1", "fork": "electra", "seed": seed,
             "costDifferenceWeiAtEqualCoverage": str(-900719925474099300000 - seed),
             "conditionalP95DifferenceMs": seed - 2000, "missFractionDifference": {"numerator": "-1", "denominator": "10000"}}
            for seed in seeds]}
        return report, plan

    def test_missing_or_one_seed_does_not_produce_an_interval(self):
        report, plan = self.fixture([2001])
        cell = analyze_network(report, plan)["cells"][0]
        self.assertFalse(cell["statisticalQualification"])
        self.assertEqual(cell["intervals"], {})
        report, plan = self.fixture(range(2001, 2006))
        report["pairs"].pop()
        self.assertEqual(analyze_network(report, plan)["cells"][0]["intervals"], {})

    def test_exact_money_and_undefined_pairs_are_retained(self):
        report, plan = self.fixture(range(2001, 2006))
        cell = analyze_network(report, plan)["cells"][0]
        self.assertTrue(cell["statisticalQualification"])
        self.assertEqual(len(cell["pairs"]), 5)
        report["pairs"][2]["costDifferenceWeiAtEqualCoverage"] = None
        incomplete_cost = analyze_network(report, plan)["cells"][0]["intervals"]["costDifferenceWeiAtEqualCoverage"]
        self.assertIsNone(incomplete_cost["percentile95"])
        self.assertIsNone(incomplete_cost["medianPairedDifference"])
        self.assertEqual(incomplete_cost["pairs"] - incomplete_cost["definedPairs"], 1)
        tampered = copy.deepcopy(report)
        tampered["pairs"].append(tampered["pairs"][0])
        with self.assertRaisesRegex(ValueError, "duplicate or undeclared"):
            analyze_network(tampered, plan)


if __name__ == "__main__":
    unittest.main()
