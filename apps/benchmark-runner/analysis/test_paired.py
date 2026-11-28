import unittest
from fractions import Fraction

from paired import contrast, exact, interval


class ComparisonTest(unittest.TestCase):
    settings = {"seed": 73181, "resamples": 10000, "confidencePercent": 95}

    def test_uses_independent_pairs_and_suppresses_incomplete_interval(self):
        self.assertIsNone(interval([3], self.settings)["percentile95"])
        incomplete = interval([None, 5], self.settings)
        self.assertEqual(incomplete["definedPairs"], 1)
        self.assertIsNone(incomplete["medianPairedDifference"])
        value = Fraction(2**90 + 1, 13)
        equal = interval([value] * 5, self.settings)
        self.assertEqual(equal["percentile95"], [exact(value), exact(value)])

    def test_different_completed_ids_and_unresolved_fees_exclude_savings(self):
        def policy(cost, identity):
            group = {
                "finalizedEventIdsSha256": identity,
                "due": 10,
                "misses": 1,
                "conditionalAcceptedToRpcP95Ms": 27,
                "uniqueFinalized": 10,
                "offered": 10,
            }
            return {
                "steady": group,
                "warmup": group,
                "finalizedWei": str(cost),
                "financialStatus": "SETTLED",
            }

        b = policy(100, "A")
        flags, _ = contrast(policy(90, "B"), b)
        self.assertIsNone(flags["savingFraction"])
        a = policy(90, "A")
        flags, delta = contrast(a, b)
        self.assertEqual(flags["savingFraction"], exact(Fraction(1, 10)))
        self.assertEqual(delta["wholeRunFinalCostWeiAtEqualCoverage"], -10)
        a["financialStatus"] = "UNRESOLVED"
        flags, delta = contrast(a, b)
        self.assertIsNone(flags["savingFraction"])
        self.assertIsNone(delta["wholeRunFinalCostWeiAtEqualCoverage"])


if __name__ == "__main__":
    unittest.main()
