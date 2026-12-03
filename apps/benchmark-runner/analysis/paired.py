"""Describe one cell of paired core runs using the preregistered seed as the unit."""

import argparse
import hashlib
import json
import random
from fractions import Fraction
from pathlib import Path
from statistics import median


PROTOCOL = Path(__file__).resolve().parents[1] / "protocol"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256_file(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def ratio(numerator, denominator):
    return Fraction(numerator, denominator) if denominator else None


def exact(value):
    if value is None:
        return None
    value = Fraction(value)
    return {"numerator": str(value.numerator), "denominator": str(value.denominator)}


def observed(policy):
    steady = policy["steady"]
    return {
        "steadyOffered": steady["offered"],
        "steadyAccepted": steady["accepted"],
        "steadyDispatched": steady["dispatched"],
        "steadyFinalized": steady["uniqueFinalized"],
        "steadyDue": steady["due"],
        "steadyMisses": steady["misses"],
        "steadyConditionalP95Ms": steady["conditionalAcceptedToRpcP95Ms"],
        "wholeRunFinalizedWei": policy["finalizedWei"],
        "wholeRunProvisionalWei": policy["provisionalWei"],
        "wholeRunUpperReservedWei": policy["upperReservedWei"],
        "completeness": policy["completeness"],
    }


def difference(left, right):
    return left - right if left is not None and right is not None else None


def contrast(variant, baseline):
    left, right = variant["steady"], baseline["steady"]
    same_completed = all(
        variant[g]["finalizedEventIdsSha256"] == baseline[g]["finalizedEventIdsSha256"]
        for g in ("warmup", "steady")
    )
    # Equal empty hashes can also describe two failed delivery runs that only
    # paid for reverted attempts. Keep their absolute costs/coverage visible,
    # but do not turn the lower failed-attempt spend into economic savings.
    nonempty = all(
        p["warmup"]["uniqueFinalized"] + p["steady"]["uniqueFinalized"] > 0
        for p in (variant, baseline)
    )
    settled = all(p["financialStatus"] == "SETTLED" for p in (variant, baseline))
    miss_delta = difference(
        ratio(left["misses"], left["due"]), ratio(right["misses"], right["due"])
    )
    p95_delta = difference(
        left["conditionalAcceptedToRpcP95Ms"], right["conditionalAcceptedToRpcP95Ms"]
    )
    cost_delta = int(variant["finalizedWei"]) - int(baseline["finalizedWei"])
    return {
        "identicalFinalizedIds": same_completed,
        "settled": settled,
        "comparableSlo": same_completed
        and nonempty
        and miss_delta is not None
        and miss_delta <= 0
        and p95_delta is not None
        and p95_delta <= 0,
        "savingFraction": (
            exact(ratio(-cost_delta, int(baseline["finalizedWei"])))
            if same_completed and nonempty and settled
            else None
        ),
    }, {
        "steadyCoverageFraction": difference(
            ratio(left["uniqueFinalized"], left["offered"]),
            ratio(right["uniqueFinalized"], right["offered"]),
        ),
        "steadyMissFraction": miss_delta,
        "steadyConditionalP95Ms": p95_delta,
        "wholeRunFinalCostWeiAtEqualCoverage": (
            cost_delta if same_completed and nonempty and settled else None
        ),
    }


def interval(values, settings):
    valid = [Fraction(v) for v in values if v is not None]
    result = {
        "pairs": len(values),
        "definedPairs": len(valid),
        "medianPairedDifference": None,
        "percentile95": None,
    }
    if not valid or len(valid) != len(values):
        return result
    result["medianPairedDifference"] = exact(median(valid))
    if len(valid) == 1:
        return result
    rng = random.Random(settings["seed"])
    draws = sorted(
        median([valid[rng.randrange(len(valid))] for _ in valid])
        for _ in range(settings["resamples"])
    )
    # Nearest-rank endpoints at the two specified tail probabilities.
    tail = Fraction(100 - settings["confidencePercent"], 200)

    def endpoint(p):
        index = -(-(p.numerator * len(draws)) // p.denominator) - 1
        return exact(draws[index])

    result["percentile95"] = [endpoint(tail), endpoint(1 - tail)]
    return result


def describe(dirs):
    design = json.loads((PROTOCOL / "design.json").read_bytes())
    freeze = sha256_file(PROTOCOL / "SHA256SUMS")
    model = sha256_file(PROTOCOL / "core-replay.json")
    expected_names = sorted(p + ".jsonl.gz" for p in ["cohort", *design["presets"]])
    variant, primary = design["primaryContrast"]
    anchor = None
    runs = {}
    differences = {p: {} for p in design["presets"] if p != variant}
    for directory in dirs:
        manifest_path, result_path = (
            directory / "manifest.json",
            directory / "result.json",
        )
        m, result = [json.loads(f.read_bytes()) for f in (manifest_path, result_path)]
        require(
            result["manifestSha256"] == sha256_file(manifest_path),
            "manifest digest mismatch",
        )
        require(
            m["designSha256"] == freeze and m["modelSha256"] == model,
            "unexpected protocol",
        )
        require(
            result["status"] == "COMPLETED"
            and m["source"] == result["source"] == "SIMULATED_EXOGENOUS",
            "expected a completed modeled run",
        )
        require(
            m["presets"] == design["presets"]
            and sorted(f["file"] for f in result["files"]) == expected_names,
            "expected all eight policies and one offered cohort",
        )
        for f in result["files"]:
            require(
                sha256_file(directory / f["file"]) == f["sha256"],
                "journal digest mismatch",
            )
        seed = m["seed"]
        split = next((k for k, v in design["seeds"].items() if seed in v), None)
        require(split and seed not in runs, "duplicate or unknown seed")
        cell = {k: v for k, v in m.items() if k != "seed"}
        cell["split"] = split
        require(
            anchor is None or anchor == cell,
            "runs belong to different cells, builds or splits",
        )
        anchor = cell
        policies = {p["preset"]: p for p in result["results"]}
        require(
            len(result["results"]) == len(policies) and list(policies) == m["presets"],
            "policy mismatch",
        )
        for p in policies.values():
            require(
                p["warmup"]["offered"] + p["steady"]["offered"] == result["offered"],
                "cohort count mismatch",
            )
        rows = {}
        for name in differences:
            flags, deltas = contrast(policies[variant], policies[name])
            for metric, value in deltas.items():
                differences[name].setdefault(metric, {})[seed] = value
            rows[name] = {**flags, "delta": {k: exact(v) for k, v in deltas.items()}}
        runs[seed] = {
            "seed": seed,
            "resultSha256": sha256_file(result_path),
            "offeredRowsSha256": result["inputDigest"],
            "policies": {k: observed(v) for k, v in policies.items()},
            "contrasts": rows,
        }
    require(anchor is not None, "no runs")
    settings = design["analysis"]["bootstrap"]
    return {
        "cell": anchor,
        "variant": variant,
        "primaryBaseline": primary,
        "seedCount": len(runs),
        "bootstrap": settings,
        "estimator": "median of paired differences, variant minus baseline",
        "runs": [runs[s] for s in sorted(runs)],
        "intervals": {
            p: {
                k: interval([v[s] for s in sorted(v)], settings)
                for k, v in metrics.items()
            }
            for p, metrics in differences.items()
        },
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directories", type=Path, nargs="+")
    try:
        print(
            json.dumps(describe(parser.parse_args().directories), separators=(",", ":"))
        )
    except (OSError, KeyError, TypeError, ValueError) as exc:
        parser.exit(1, f"{exc}\n")
