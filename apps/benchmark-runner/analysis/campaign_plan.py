"""Freeze an executable R1 matrix and resource estimate without running its outcomes."""

import hashlib
import json
import math
import subprocess
from pathlib import Path

from paired import PROTOCOL, require, sha256_file

ROOT = PROTOCOL.parents[2]
RUNNER = PROTOCOL.parent / "dist/cli.js"
VERSION = "bb1-r1-campaign-v1"
SCRIPTS = ["campaign.py", "campaign_plan.py", "campaign_analysis.py", "paired.py", "select_training.py"]


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n").encode()


def digest(value):
    return hashlib.sha256(encoded(value)).hexdigest()


def command(*args):
    return json.loads(subprocess.check_output(["node", str(RUNNER), *map(str, args)], cwd=ROOT, text=True))


def identity():
    return command("campaign", "identity")


def analysis_identity():
    return {name: sha256_file(PROTOCOL.parent / "analysis" / name) for name in SCRIPTS}


def expected_offers(row, duration_ms=1920000):
    """Analytic Poisson mean; never presented as an exact generated cohort count."""
    base = float(row["arrivalsPerSecond"])
    total = base * duration_ms / 1000
    if "burst" in row:
        burst = row["burst"]
        for start in range(burst["firstAtMs"], duration_ms, burst["everyMs"]):
            total += (float(burst["arrivalsPerSecond"]) - base) * min(
                burst["durationMs"], duration_ms - start
            ) / 1000
    return total


def expected_payload(row):
    payload = row["payloadBytes"]
    return payload if isinstance(payload, int) else sum(
        size * fraction / 100 for size, fraction in zip(payload["bytes"], payload["percent"])
    )


def row_storage_estimate(row, policies):
    # Retained input bytes plus generously budgeted policy metadata. This is an
    # estimate, not a promise about compression or a bound on Poisson arrivals.
    return math.ceil(expected_offers(row) * (2 * expected_payload(row) + 4096 + 2048 * policies) + 2**20)


def make_plan(scenarios=None, contents=None, fees=None, core=True, research="all", diagnostic_variants=False):
    design = json.loads((PROTOCOL / "design.json").read_text())
    workloads = json.loads((PROTOCOL / "workloads.json").read_text())
    all_scenarios = [r["id"] for r in workloads["core"]]
    scenarios = list(dict.fromkeys(scenarios or all_scenarios)) if core else []
    contents = list(dict.fromkeys(contents or workloads["defaults"]["content"]))
    fees = list(dict.fromkeys(fees or design["feeProfiles"]))
    require(set(scenarios) <= set(all_scenarios), "unknown scenario")
    require(set(contents) <= set(workloads["defaults"]["content"]), "unknown content")
    require(set(fees) <= set(design["feeProfiles"]), "unknown fee")
    require(research in {"none", "smoke", "training", "held-out", "all"}, "unknown research split")
    require(not diagnostic_variants or (not core and research == "smoke"), "diagnostic variants require --no-core --research smoke")
    source_rows = {r["id"]: r for r in workloads["core"]}
    cells, tasks = [], []
    configuration_count = sum(
        (3 if "timeout" in axes else 1) * (3 if "fill" in axes else 1)
        for axes in design["tuningBudget"]["applicable"].values()
    )
    for scenario in scenarios:
        for content in contents:
            for fee in fees:
                key = f"{scenario}/{content}/{fee}"
                cells.append({"key": key, "scenario": scenario, "content": content, "fee": fee})
                for split, preset, count in [("training", "training-grid", configuration_count), ("held-out", "selected", 16)]:
                    for seed in design["seeds"][split]:
                        tasks.append({
                            "id": f"core/{key}/{split}/{seed}", "kind": "core", "cell": key,
                            "split": split, "scenario": scenario, "content": content, "fee": fee,
                            "seed": seed, "preset": preset,
                            "estimatedOutputBytes": row_storage_estimate(source_rows[scenario], count),
                        })
    matrices = []
    splits = ["smoke", "training", "held-out"] if research == "all" else [] if research == "none" else [research]
    for split in splits:
        matrix = command("experiment", "matrix", split)
        matrices.append({"split": split, "matrixSha256": matrix["matrixSha256"], "catalogSha256": matrix["catalogSha256"]})
        for ordinal, source in enumerate(matrix["rows"]):
            row = dict(source)
            if diagnostic_variants and row["series"] != "fault":
                row["scenario"] = "W1-01"
            underlying = source_rows.get(row["scenario"], source_rows["W1-1"])
            tasks.append({
                **row, "id": f"research/{split}/{ordinal:05d}", "kind": "research", "split": split,
                "estimatedOutputBytes": row_storage_estimate(underlying, 8 if row["preset"] == "paired" else 1),
            })
    require(tasks, "empty campaign")
    # Keep all training before any core held-out task. Selection is sealed only
    # after every declared training cell has been independently replayed.
    tasks.sort(key=lambda r: (0 if r["kind"] == "core" and r["split"] == "training" else 1 if r["kind"] == "core" else 2, r["id"]))
    full_core = set(scenarios) == set(all_scenarios) and set(contents) == set(workloads["defaults"]["content"]) and set(fees) == set(design["feeProfiles"])
    estimates = [r["estimatedOutputBytes"] for r in tasks]
    return {
        "version": VERSION, "source": "SIMULATED_EXOGENOUS", "protocolSha256": sha256_file(PROTOCOL / "r1-campaign-v1.json"),
        "runtime": identity(), "analysis": analysis_identity(), "cells": cells, "tasks": tasks,
        "generation": {"scenarios": scenarios, "contents": contents, "fees": fees, "core": core,
                       "research": research, "diagnosticVariants": diagnostic_variants},
        "studyIndexSha256": sha256_file(PROTOCOL / "SHA256SUMS"), "experimentMatrices": matrices,
        "scope": "DIAGNOSTIC_VARIANT_SMOKE" if diagnostic_variants else "FULL_SIMULATION" if full_core and research == "all" else "DECLARED_SLICE",
        "coverageTarget": {"coreCells": len(cells), "fullCoreCells": 150, "trainingSeeds": design["seeds"]["training"], "heldOutSeeds": design["seeds"]["held-out"], "tasks": len(tasks), "fullG7Claim": False},
        "resourceEstimate": {"retainedOutputBytes": sum(estimates), "largestTaskBytes": max(estimates), "withOneReplayAndSafetyBytes": sum(estimates) + max(estimates) + 512 * 2**20, "method": "Analytic arrival mean, uncompressed payload/envelope and conservative policy metadata allowance; actual compressed sizes and time are measured during execution. This is not an exact size or probabilistic upper bound."},
        "externalQualification": {"localElCl": "NOT_EXECUTED_BY_SIMULATION", "testnet": "NOT_EXECUTED_BY_SIMULATION", "nfr": "SEPARATE_GATE", "g7": "REQUIRES_SEPARATE_REVIEW"},
    }


def validate_plan(plan, expected_hash, regenerate=True):
    require(digest(plan) == expected_hash, "campaign plan pin mismatch")
    require(plan["version"] == VERSION and plan["source"] == "SIMULATED_EXOGENOUS", "unknown campaign protocol")
    require(plan["protocolSha256"] == sha256_file(PROTOCOL / "r1-campaign-v1.json"), "campaign protocol changed")
    require(plan["studyIndexSha256"] == sha256_file(PROTOCOL / "SHA256SUMS"), "frozen study changed")
    require(plan["analysis"] == analysis_identity(), "campaign analysis code changed")
    require(plan["runtime"] == identity(), "campaign runtime changed")
    ids = [r["id"] for r in plan["tasks"]]
    require(len(ids) == len(set(ids)), "duplicate campaign task")
    require(all(not Path(i).is_absolute() and ".." not in Path(i).parts for i in ids), "invalid campaign task path")
    if regenerate:
        generation = plan["generation"]
        expected = make_plan(generation["scenarios"], generation["contents"], generation["fees"],
                             generation["core"], generation["research"], generation["diagnosticVariants"])
        require(plan == expected, "campaign does not exactly cover its declared frozen matrix")
    return plan
