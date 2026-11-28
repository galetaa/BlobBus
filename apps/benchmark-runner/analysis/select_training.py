"""Freeze per-preset settings for one workload cell, using five replay-verified training seeds."""

import argparse
import hashlib
import json
import subprocess
from pathlib import Path
from fractions import Fraction
from statistics import median

from paired import PROTOCOL, exact, ratio, require, sha256_file


def summarize(rows):
    samples = {
        "coverage": [
            ratio(s["steady"]["uniqueFinalized"], s["steady"]["offered"]) for s in rows
        ],
        "missRatio": [ratio(s["steady"]["misses"], s["steady"]["due"]) for s in rows],
        "p95Ms": [s["steady"]["conditionalAcceptedToRpcP95Ms"] for s in rows],
        "paidWei": [
            int(s["finalizedWei"]) if s["financialStatus"] == "SETTLED" else None
            for s in rows
        ],
    }
    metrics = {
        k: median([Fraction(x) for x in v]) if None not in v else None
        for k, v in samples.items()
    }
    incomplete = sum(r["completeness"] != "COMPLETE" for r in rows)
    return {
        "metrics": metrics,
        "incompleteSeeds": incomplete,
        "eligible": not incomplete and all(v is not None for v in metrics.values()),
    }


def select(candidates, default):
    def objective(c):
        m = candidates[c]["metrics"]
        return (-m["coverage"], m["missRatio"], m["p95Ms"], m["paidWei"])

    eligible = [c for c in candidates if candidates[c]["eligible"]]
    if not eligible:
        return default, [], "NO_ELIGIBLE_CONFIGURATION"
    front = []
    for c in eligible:
        point = objective(c)
        if not any(
            objective(other) != point
            and all(a <= b for a, b in zip(objective(other), point))
            for other in eligible
        ):
            front.append(c)
    base = candidates[default]["metrics"]

    def preferred(c):
        m = candidates[c]["metrics"]
        return (
            base["coverage"] is not None
            and m["coverage"] >= base["coverage"]
            and base["missRatio"] is not None
            and m["missRatio"] <= base["missRatio"]
            and base["p95Ms"] is not None
            and m["p95Ms"] <= base["p95Ms"]
        )

    def rank(c):
        coverage, misses, delay, cost = objective(c)
        return (
            not preferred(c),
            cost,
            coverage,
            misses,
            delay,
            c != default,
            c[0] or 0,
            c[1] or 0,
        )

    winner = min(front, key=rank)
    return (
        winner,
        front,
        ("DEFAULT_ON_FRONT" if winner == default else "PARETO_SELECTION"),
    )


def training_cell(directories):
    design = json.loads((PROTOCOL / "design.json").read_bytes())
    expected = design["seeds"]["training"]
    budget = design["tuningBudget"]
    configs = {}
    defaults = {}
    for p in design["presets"]:
        axes = budget["applicable"][p]
        configs[p] = [
            (t, f)
            for t in (budget["timeoutsMs"] if "timeout" in axes else [None])
            for f in (budget["fillBasisPoints"] if "fill" in axes else [None])
        ]
        defaults[p] = (
            60000 if "timeout" in axes else None,
            7500 if "fill" in axes else None,
        )
    observed = {p: {c: [] for c in configs[p]} for p in configs}
    runs = {}
    identity = None
    for path in directories:
        manifest = (path / "manifest.json").read_bytes()
        m = json.loads(manifest)
        seed = m["seed"]
        require(
            m.get("mode") == "training-grid" and seed in expected and seed not in runs,
            "expected distinct training grid seeds",
        )
        require(
            m["resources"] == design["resources"],
            "training selection requires the frozen study resources",
        )
        cell = {k: v for k, v in m.items() if k != "seed"}
        require(identity is None or identity == cell, "training cells or builds differ")
        identity = cell
        runs[seed] = (path, hashlib.sha256(manifest).hexdigest())
    require(sorted(runs) == sorted(expected), "all five training seeds are required")
    inputs = []
    for seed in sorted(runs):
        path, manifest_sha = runs[seed]
        # The independent process checks raw journals and settlement, and reconstructs result.json.
        # Tie the metrics actually consumed below to that verified digest.
        replay = subprocess.run(
            ["node", str(PROTOCOL.parent / "dist/cli.js"), "verify", "core", str(path)],
            text=True,
            stdout=subprocess.PIPE,
            check=True,
        )
        verification = json.loads(replay.stdout)
        encoded = (path / "result.json").read_bytes()
        result = json.loads(encoded)
        require(
            result["status"] == "COMPLETED"
            and verification["verified"]
            and verification["resultSha256"] == hashlib.sha256(encoded).hexdigest()
            and result["manifestSha256"] == manifest_sha,
            "result digest mismatch",
        )
        inputs.append(
            {
                "seed": seed,
                "manifestSha256": result["manifestSha256"],
                "resultSha256": verification["resultSha256"],
                "offeredRowsSha256": result["inputDigest"],
            }
        )
        seen = set()
        for row in result["results"]:
            p = row["preset"]
            c = row["configuration"]
            key = (c["timeoutMs"], c["fillBasisPoints"])
            require(
                p in configs and key in configs[p] and (p, key) not in seen,
                "unexpected training configuration",
            )
            observed[p][key].append(row)
            seen.add((p, key))
        require(
            len(seen) == sum(map(len, configs.values())),
            "missing training configuration",
        )
    policies = {}

    def settings(key):
        return {"timeoutMs": key[0], "fillBasisPoints": key[1]}

    for p in configs:
        candidates = {key: summarize(rows) for key, rows in observed[p].items()}
        chosen, front, reason = select(candidates, defaults[p])
        policies[p] = {
            "default": settings(defaults[p]),
            "selected": settings(chosen),
            "reason": reason,
            "front": [settings(c) for c in front],
            "candidates": [
                {
                    **settings(key),
                    "eligible": v["eligible"],
                    "incompleteSeeds": v["incompleteSeeds"],
                    "medians": {k: exact(x) for k, x in v["metrics"].items()},
                }
                for key, v in candidates.items()
            ],
        }
    identity = {
        k: v for k, v in identity.items() if k not in ("configurations", "mode")
    }
    return {
        "kind": "TRAINING_SELECTION",
        "cell": identity,
        "inputs": inputs,
        "selectionCodeSha256": sha256_file(Path(__file__)),
        "policies": policies,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directories", nargs="+", type=Path)
    try:
        print(
            json.dumps(
                training_cell(parser.parse_args().directories), separators=(",", ":")
            )
        )
    except (
        ValueError,
        OSError,
        KeyError,
        TypeError,
        subprocess.CalledProcessError,
    ) as exc:
        parser.exit(1, f"{exc}\n")
