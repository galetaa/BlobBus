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

    def test_paid_reverts_without_delivered_events_do_not_produce_savings(self):
        # Both policies can pay for reverted attempts while delivering nothing.
        # Equal empty identities are not a completed cohort on which to claim
        # economic improvement, even when both financial ledgers are settled.
        empty = {
            "finalizedEventIdsSha256": "empty-cohort",
            "due": 10,
            "misses": 10,
            "conditionalAcceptedToRpcP95Ms": 25,
            "uniqueFinalized": 0,
            "offered": 10,
        }
        baseline = {
            "steady": empty,
            "warmup": empty,
            "finalizedWei": "100",
            "financialStatus": "SETTLED",
        }
        variant = {**baseline, "finalizedWei": "10"}
        flags, delta = contrast(variant, baseline)
        self.assertTrue(flags["identicalFinalizedIds"])
        self.assertTrue(flags["settled"])
        self.assertFalse(flags["comparableSlo"])
        self.assertIsNone(flags["savingFraction"])
        self.assertIsNone(delta["wholeRunFinalCostWeiAtEqualCoverage"])
        self.assertEqual(delta["steadyCoverageFraction"], 0)
        self.assertEqual(delta["steadyMissFraction"], 0)


if __name__ == "__main__":
    unittest.main()
