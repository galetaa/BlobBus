import gzip
import hashlib
import json
from pathlib import Path
import random
from tempfile import TemporaryDirectory
import unittest

from fairness_windows import Demand, Series, WINDOW, gap
from report_fairness import journal_rows, replay, report


class FairnessTest(unittest.TestCase):
    def test_prefix_eligibility_against_integer_clock(self):
        rng = random.Random(93)
        weights = {"A": 1, "B": 4}
        demand = Demand(weights, guard=3)
        queues = {(actor, lane): [] for actor in weights for lane in range(2)}
        ticks = {k: {p: [] for p in weights} for k in demand.active}
        for at in range(200):
            demand.advance(at)
            for i in range(2):
                key = rng.choice(list(queues))
                actor, lane = key
                if rng.random() < 0.45:
                    e = {
                        "producer": actor,
                        "id": (at, i),
                        "lane": key,
                        "deadline": at + rng.randrange(2, 30),
                    }
                    queues[key].append(e)
                    demand.admit(e, at)
                elif queues[key]:
                    demand.reserve(queues[key].pop(0), at)
            for actor in weights:
                ready = [q for (p, _), q in queues.items() if p == actor and q]
                expected = {
                    "all": len(ready),
                    "normal": sum(
                        min(e["deadline"] for e in q) > at + 3 for q in ready
                    ),
                }
                for name, n in expected.items():
                    self.assertEqual(demand.active[name][actor], n)
                    if n:
                        ticks[name][actor].append(at)
        demand.finish(200)
        for name in ticks:
            for actor, expected in ticks[name].items():
                expanded = [
                    t
                    for left, right in demand.spans[name][actor]
                    for t in range(left, right)
                ]
                self.assertEqual(expanded, expected)

    def test_windows_shares_and_censoring(self):
        weights = {"A": 1, "B": 2, "C": 4}
        series = Series(weights, 2 * WINDOW)
        spans = {"A": [(0, 2 * WINDOW)], "B": [(0, 2 * WINDOW)], "C": [(30, 31)]}
        for p, n, at in [("A", 10, 30), ("B", 20, 40)]:
            e = {"producer": p, "accepted": 10, "marginalBytes": n}
            active = weights if at == 30 else ["A", "B"]
            series.charge(at, e, active)
            series.observe("finalized", WINDOW if p == "A" else 2 * WINDOW, e)
        out = series.report(spans, series.horizon, spans)
        first, last = out["windows"]
        self.assertEqual(first["qualified"], 2)
        self.assertEqual(
            first["prepared"]["jain"], {"numerator": "1", "denominator": "1"}
        )
        self.assertEqual(
            first["producers"]["A"]["idealBytes"],
            {"numerator": "170", "denominator": "21"},
        )
        self.assertIsNone(first["finalized"]["jain"])
        self.assertIsNone(last["prepared"]["jain"])
        self.assertEqual(last["finalized"]["qualifiedBytes"], 30)
        self.assertEqual(
            out["producers"]["A"]["stages"]["prepared"]["longestEligibleNoServiceMs"],
            2 * WINDOW - 30,
        )
        self.assertEqual(
            out["producers"]["B"]["stages"]["finalized"]["p95WaitMs"], 2 * WINDOW - 10
        )
        self.assertEqual(
            out["producers"]["A"]["stages"]["prepared"]["starvedWindows"], 1
        )
        self.assertEqual(first["exclusions"], {"NO_CONTINUOUS_BACKLOG": 1})
        self.assertIsNone(
            out["producers"]["C"]["stages"]["prepared"]["zeroServiceFraction"]
        )
        self.assertEqual(gap([(1, 12), (55, 65)], [0, 5, 12, 60], 0, 65), (21, 7))

    def test_allocation_after_urgent_ancestor_and_stop(self):
        def run(legacy=False, stop=True):
            ids = ["x", "y", "z"]
            manifest = {
                "horizonMs": 2 * WINDOW,
                "resources": {"guardMs": 2000, "deadlineMs": [10, WINDOW * 4]},
            }
            events = {}
            rows = []
            for i, event_id in enumerate(ids):
                p = "A" if i < 2 else "B"
                cls = 1 if i == 0 else 2
                e = {
                    "id": event_id,
                    "sequence": str(1 + (i == 1)),
                    "producer": p,
                    "serviceClass": cls,
                    "accepted": None,
                    "finalized": None,
                    "marginalBytes": 544,
                }
                events[event_id] = e
                rows.append(
                    {
                        "kind": "OFFER",
                        "eventId": event_id,
                        "at": 0,
                        "lane": p,
                        **{k: e[k] for k in ("sequence", "producer", "marginalBytes")},
                    }
                )
                rows.append(
                    {
                        "kind": "ACCEPTED",
                        "eventId": event_id,
                        "at": 0,
                        "deadline": manifest["resources"]["deadlineMs"][cls - 1],
                    }
                )
            selected = ["z", "x", "y"]
            service = []
            for event_id, mode in zip(
                selected, ["DRR_RESERVED", "EDF", "DRR_REMAINDER"]
            ):
                service.append(
                    {
                        "eventId": event_id,
                        "producer": events[event_id]["producer"],
                        "bytes": 544,
                        "source": "EDF" if mode == "EDF" else "DRR",
                        **({} if legacy else {"selectionMode": mode}),
                    }
                )
            batch = {"eventIds": selected, "at": WINDOW, "batchHash": "batch"}
            rows.extend(
                [
                    {
                        "kind": "DECISION",
                        "action": "PUBLISH",
                        "bytes": 1856,
                        "service": service,
                        **batch,
                    },
                    {"kind": "PREPARED", "nonce": 0, **batch},
                ]
            )
            if stop:
                rows.append({"kind": "STOPPING", "at": WINDOW})
            rows.append({"kind": "FINALIZED", "nonce": 0, "at": WINDOW + 10})
            for i, e in events.items():
                rows.append(
                    {
                        "kind": "EVENT",
                        **e,
                        "lane": e["producer"],
                        "accepted": 0,
                        "finalized": WINDOW + 10,
                    }
                )
            return replay(rows, manifest, "blobbus_v1", {"A": 1, "B": 2}, events)

        out = run()
        self.assertEqual(
            out["series"]["reserved"]["windows"][0]["exclusions"],
            {"NO_CONTINUOUS_NORMAL_PREFIX": 1},
        )
        self.assertEqual(
            out["series"]["reserved"]["totals"]["prepared"]["observedBytes"], 544
        )
        self.assertEqual(
            out["series"]["drr"]["totals"]["finalized"]["observedBytes"], 1088
        )
        self.assertEqual(
            out["series"]["all"]["windows"][1]["exclusions"], {"STOPPED": 2}
        )
        self.assertEqual(
            out["series"]["all"]["windows"][0]["prepared"]["observedBytes"], 0
        )
        self.assertEqual(
            run(True, False)["series"]["reserved"]["status"], "UNAVAILABLE"
        )

    def test_global_budget_keeps_backlog_and_zero_service(self):
        event = {
            "id": "e",
            "producer": "p",
            "sequence": "1",
            "serviceClass": 1,
            "marginalBytes": 544,
            "accepted": None,
            "finalized": None,
        }
        manifest = {
            "horizonMs": WINDOW,
            "resources": {"guardMs": 2000, "deadlineMs": [10000]},
        }
        reason = {"feasible": False, "reason": "BUDGET_EXHAUSTED"}
        rows = [
            {
                "kind": "OFFER",
                "at": 0,
                "eventId": "e",
                "lane": "L",
                **{k: event[k] for k in ("producer", "sequence", "marginalBytes")},
            },
            {"kind": "ACCEPTED", "at": 0, "eventId": "e", "deadline": 10000},
            {
                "kind": "DECISION",
                "at": 1000,
                "action": "BLOCKED",
                "reason": "BOTH_TRANSPORTS_INFEASIBLE",
                "costs": {"calldata": reason, "blob": reason},
            },
            {"kind": "EVENT", **event, "accepted": 0, "lane": "L"},
        ]
        out = replay(rows, manifest, "blobbus_v1", {"p": 1}, {"e": event})
        (only,) = out["series"]["all"]["windows"]
        self.assertEqual(only["qualified"], 1)
        self.assertEqual(
            out["series"]["all"]["producers"]["p"]["stages"]["prepared"][
                "starvedWindows"
            ],
            1,
        )
        self.assertIsNone(only["prepared"]["jain"])
        self.assertEqual(
            out["infeasibleQuotesOnBlockedDecisionsByWindow"][0]["blob"],
            {"BUDGET_EXHAUSTED": 1},
        )

    def test_cli_input_binding(self):
        root = Path(__file__).resolve().parents[3]
        run = root / "infra/evidence/benchmark-core/W1-01/medium/1"
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            report(run, "0" * 64, "blobbus_v1")
        with self.assertRaisesRegex(ValueError, "invalid journal name"):
            report(run, "0" * 64, "../cohort")

    def test_detect_altered_journal(self):
        with TemporaryDirectory() as d:
            path = Path(d) / "sample.gz"
            row = b'{"kind":"test"}\n'
            stored = gzip.compress(row)
            path.write_bytes(stored)
            entry = {
                "file": path.name,
                "sha256": hashlib.sha256(stored).hexdigest(),
                "rawSha256": hashlib.sha256(row).hexdigest(),
                "lines": 1,
            }
            self.assertEqual(list(journal_rows(path.parent, entry)), [json.loads(row)])
            for key in ("sha256", "rawSha256", "lines"):
                with self.assertRaises(ValueError):
                    list(journal_rows(path.parent, {**entry, key: 0}))


if __name__ == "__main__":
    unittest.main()
