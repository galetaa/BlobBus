#!/usr/bin/env python3
"""Paired network intervals after source/membership/money and complete-cell audit.

This command cannot publish: the Node audit driver has no execute capability.
Five independent seeds, exact integer wei, undefined-pair retention and the
original 10000-draw paired bootstrap are used without pooling network sources.
"""
import argparse
import json
import subprocess
from fractions import Fraction
from pathlib import Path

from paired import PROTOCOL, interval, require


def analyze_network(report, plan):
    require(report["source"] == plan["source"] == "LOCAL_EL_CL", "network source mismatch")
    settings = json.loads((PROTOCOL / "design.json").read_text())["analysis"]["bootstrap"]
    groups = {}
    for row in plan["rows"]:
        if row["series"] == "CONTROLLED_COMPARISON" and row["preset"] != "blobbus_v1":
            key = (row["scenario"], row["fork"], row["preset"])
            groups.setdefault(key, set()).add(row["seed"])
    result = []
    for (scenario, fork, baseline), expected in sorted(groups.items()):
        rows = [p for p in report["pairs"] if p["scenario"] == scenario and p["fork"] == fork and p["baseline"] == baseline]
        seen = [r["seed"] for r in rows]
        require(len(seen) == len(set(seen)) and set(seen) <= expected, "duplicate or undeclared network seed")
        complete = set(seen) == expected
        item = {"scenario": scenario, "fork": fork, "baseline": baseline, "variant": "blobbus_v1",
                "expectedSeeds": sorted(expected), "observedSeeds": sorted(seen),
                "status": "COMPLETE_DECLARED_CELL" if complete else "INCOMPLETE", "intervals": {}, "pairs": rows}
        # A user-selected one-seed slice is useful for execution diagnostics,
        # but it is not the five independent repeats required by the protocol.
        enough_repeats = len(expected) >= 5
        item["minimumIndependentRepeats"] = 5
        item["statisticalQualification"] = complete and enough_repeats
        if complete and enough_repeats:
            for name in ("costDifferenceWeiAtEqualCoverage", "conditionalP95DifferenceMs", "missFractionDifference"):
                values = []
                for row in sorted(rows, key=lambda r: r["seed"]):
                    value = row[name]
                    values.append(None if value is None else Fraction(int(value["numerator"]), int(value["denominator"]))
                                  if isinstance(value, dict) else Fraction(value))
                item["intervals"][name] = interval(values, settings)
        result.append(item)
    return {"version": "bb1-network-paired-analysis-v1", "source": "LOCAL_EL_CL", "scope": plan["scope"],
            "planSha256": report["planSha256"], "bootstrap": settings, "unit": "paired independent seed within one cell",
            "cells": result, "causalFeeEffectClaim": False, "consumerApplication": "NOT_OBSERVED",
            "qualification": "Separate reviewer must assess fee/reset control, fault coverage, network availability and testnet evidence; no automatic G7 PASS."}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--plan-sha256", required=True)
    args = parser.parse_args()
    try:
        directory = args.directory.resolve()
        cli = PROTOCOL.parents[2] / "apps/dashboard/dist/benchmark-network-comparison-cli.js"
        report = json.loads(subprocess.check_output(["node", str(cli), "audit", str(directory), args.plan_sha256], text=True))
        plan = json.loads((directory / "plan.json").read_bytes())
        print(json.dumps(analyze_network(report, plan), ensure_ascii=False, sort_keys=True, indent=2))
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as exc:
        parser.exit(1, str(exc) + "\n")
