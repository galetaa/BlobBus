"""Cross-check a full window report against the existing TypeScript publication ledger."""

import argparse
from collections import Counter
from hashlib import sha256
import json
from fractions import Fraction
from pathlib import Path
from statistics import pvariance


def check(condition, description):
    if not condition:
        raise ValueError(description)


def fraction(value):
    return Fraction(int(value["numerator"]), int(value["denominator"]))


def check_report(report, ledger):
    check(ledger["resultSha256"] == report["resultSha256"], "different runs")
    (policy,) = [p for p in ledger["policies"] if p["journal"] == report["journal"]]
    reference = {p["producer"]: p for p in policy["publication"]["producers"]}
    for name, series in report["series"].items():
        if series["status"] != "AVAILABLE":
            continue
        key = {
            "all": "selectedBytes",
            "drr": "drrBytes",
            "reserved": "drrReservedBytes",
        }[name]
        for actor, detail in series["producers"].items():
            stats = detail["stages"]
            check(
                stats["prepared"]["bytes"] == reference.get(actor, {}).get(key, 0),
                f"{actor} {name} prepared",
            )
            if name == "all":
                check(
                    stats["finalized"]["bytes"]
                    == reference.get(actor, {}).get("finalizedBytes", 0),
                    f"{actor} finalized",
                )
        for window in series["windows"]:
            actors = window["producers"]
            check(
                window["qualified"] + sum(window["exclusions"].values())
                == len(report["weights"]),
                "qualification count",
            )
            check(
                sum(fraction(p["idealBytes"]) for p in actors.values())
                == window["prepared"]["observedBytes"],
                "capacity conservation",
            )
            for stage in ("prepared", "finalized"):
                selected = [
                    a[stage]["bytes"] for a in actors.values() if a["exclusion"] is None
                ]
                check(
                    sum(selected) == window[stage]["qualifiedBytes"],
                    "qualified service",
                )
                check(
                    (not sum(selected)) == (window[stage]["jain"] is None),
                    "undefined Jain",
                )
                if sum(selected):
                    normalized = [
                        Fraction(a[stage]["bytes"], report["weights"][actor])
                        for actor, a in actors.items()
                        if a["exclusion"] is None
                    ]
                    mean = sum(normalized) / len(normalized)
                    expected = 1 / (1 + pvariance(normalized) / mean**2)
                    check(fraction(window[stage]["jain"]) == expected, "weighted Jain")
                    check(
                        fraction(window[stage]["qualifiedNormalizedMin"])
                        == min(normalized),
                        "normalized minimum",
                    )
                    check(
                        fraction(window[stage]["qualifiedNormalizedMax"])
                        == max(normalized),
                        "normalized maximum",
                    )
    check(
        sum(x["bytes"] for x in report["preparedBySignedClassAndMode"])
        == sum(p["selectedBytes"] for p in reference.values()),
        "class/mode conservation",
    )


def summary(data, report_sha):
    cases = {}
    for k, series in data["series"].items():
        if series["status"] != "AVAILABLE":
            cases[k] = series
            continue
        windows = series["windows"]
        cases[k] = {
            "status": series["status"],
            "qualifiedProducerWindows": sum(w["qualified"] for w in windows),
            "definedPreparedJainWindows": sum(
                w["prepared"]["jain"] is not None for w in windows
            ),
            "definedFinalizedJainWindows": sum(
                w["finalized"]["jain"] is not None for w in windows
            ),
            "totals": series["totals"],
        }
    reasons = {t: Counter() for t in ("calldata", "blob")}
    for row in data["infeasibleQuotesOnBlockedDecisionsByWindow"]:
        for transport, counts in row.items():
            reasons[transport].update(counts)
    return {
        **{
            k: data[k]
            for k in ("scenario", "seed", "journal", "resultSha256", "journalSha256")
        },
        "reportSha256": report_sha,
        "verifiedAgainstPublicationLedger": True,
        "infeasibleQuotesOnBlockedDecisions": reasons,
        "series": cases,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("report", type=Path)
    parser.add_argument("ledger", type=Path)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    raw = args.report.read_bytes()
    report = json.loads(raw)
    check_report(report, json.loads(args.ledger.read_bytes()))
    if args.json:
        print(json.dumps(summary(report, sha256(raw).hexdigest()), indent=2))
    else:
        print(
            f'{report["scenario"]} {report["journal"]} verified against publication ledger'
        )
