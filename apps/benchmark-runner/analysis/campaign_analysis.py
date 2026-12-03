"""Integrity, complete coverage and paired inference for a pinned R1 campaign."""

import json
from collections import Counter, defaultdict
from pathlib import Path

from campaign_plan import digest
from paired import PROTOCOL, contrast, difference, exact, interval, observed, ratio, require, sha256_file


def read_json(path):
    return json.loads(path.read_bytes())


def safe_file(directory, relative):
    path = directory / relative
    require(not Path(relative).is_absolute() and ".." not in Path(relative).parts,
            "unsafe evidence path")
    require(path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(directory.resolve()),
            f"missing or escaped evidence: {relative}")
    return path


def artifact_hashes(directory, with_history=False):
    result = read_json(directory / "result.json")
    names = ["manifest.json", "result.json", *[row["file"] for row in result["files"]]]
    for optional in ["training-selection.json", "stop.json", "control.json", "progress.json"]:
        if (directory / optional).exists():
            names.append(optional)
    require(len(names) == len(set(names)), "duplicate evidence file")
    if with_history:
        # Capture the completed group's operational history in addition to the
        # replayed protocol files. A temporary dedup hardlink can survive a
        # power loss after the receipt was already published.
        for path in directory.rglob("*"):
            require(not path.is_symlink(), "unexpected symlink in group evidence")
            if path.is_file() and not (path.parent == directory and path.name.startswith(".link-")):
                names.append(path.relative_to(directory).as_posix())
    return {name: sha256_file(safe_file(directory, name)) for name in sorted(set(names))}


def checked_run(root, task, plan, plan_sha, release=None):
    directory = root / "runs" / task["id"]
    receipt = read_json(safe_file(root, f"receipts/{task['id']}.json"))
    require(receipt["task"] == task and receipt["planSha256"] == plan_sha,
            "receipt task/plan mismatch")
    require(receipt["runtime"] == plan["runtime"] and receipt["analysis"] == plan["analysis"],
            "receipt build/analysis mismatch")
    require(receipt["verification"]["verified"] is True, "receipt lacks independent replay")
    hashes = artifact_hashes(directory, with_history=receipt.get("artifactCoverage") == "GROUP_HISTORY")
    require(hashes == receipt["artifacts"], f"receipt checksum mismatch: {task['id']}")
    require(receipt["verification"].get("resultSha256") == hashes["result.json"],
            f"replay result checksum mismatch: {task['id']}")
    manifest, result = [read_json(directory / name) for name in ("manifest.json", "result.json")]
    require(result["status"] == "COMPLETED" and result["source"] == "SIMULATED_EXOGENOUS",
            "non-completed modeled run in receipt")
    require(result["manifestSha256"] == hashes["manifest.json"], "manifest checksum mismatch")
    require(all(hashes[row["file"]] == row["sha256"] for row in result["files"]),
            "journal checksum mismatch")
    require(all(manifest.get(key) == value for key, value in plan["runtime"].items()
                if key != "modelSha256"), "run runtime mismatch")
    require(all(manifest[key] == task[key] for key in ("scenario", "seed", "content", "fee")),
            "run belongs to a different cell")
    if task["kind"] == "core":
        require(manifest["modelSha256"] == plan["runtime"]["modelSha256"], "core model mismatch")
        require(manifest["mode"] == ("training-grid" if task["split"] == "training" else "held-out-selected"),
                "training/held-out mode mismatch")
        if task["split"] == "held-out":
            release = release or checked_training_release(root, plan, plan_sha)
            require(manifest["selectionSha256"] == release["cells"][task["cell"]]["selectionSha256"],
                    "held-out settings differ from sealed training release")
    else:
        require(manifest["research"]["experiment"]["id"] == task["experiment"],
                "experiment differs from matrix")
    for policy in result["results"]:
        require(policy["warmup"]["offered"] + policy["steady"]["offered"] ==
                (policy["uniqueOffered"] if task["kind"] == "research" else result["offered"]),
                "policy offered cohort mismatch")
        if task["kind"] == "research":
            require(policy["requests"] == result["offered"] and policy["uniqueOffered"] <= policy["requests"],
                    "research requests/unique cohort mismatch")
        for breakdown in ("paidSubtotalsWei", "transportWei"):
            if task["kind"] == "research":
                require(sum(int(v) for v in policy[breakdown].values()) == int(policy["finalizedWei"]),
                        f"{breakdown} does not reconcile")
    return {"manifest": manifest, "result": result, "receipt": receipt}


def checked_training_release(root, plan, plan_sha):
    release = read_json(safe_file(root, "training-release.json"))
    require(release["planSha256"] == plan_sha and release["runtime"] == plan["runtime"] and release["analysis"] == plan["analysis"],
            "training release identity mismatch")
    require(set(release["cells"]) == {c["key"] for c in plan["cells"]}, "training release coverage mismatch")
    for cell, row in release["cells"].items():
        selection = safe_file(root, row["file"])
        require(sha256_file(selection) == row["selectionSha256"], "training release selection checksum mismatch")
        data = read_json(selection)
        require(data["selectionCodeSha256"] == plan["analysis"]["select_training.py"], "training selector changed")
        require([r["seed"] for r in data["inputs"]] == plan["coverageTarget"]["trainingSeeds"],
                "training release seed coverage mismatch")
        for source in data["inputs"]:
            directory = root / "runs" / f"core/{cell}/training/{source['seed']}"
            require(sha256_file(safe_file(directory, "manifest.json")) == source["manifestSha256"] and
                    sha256_file(safe_file(directory, "result.json")) == source["resultSha256"],
                    "training release source changed")
    return release


def policy_map(run):
    rows = run["result"]["results"]
    policies = {row.get("configuration", {}).get("journal", row["preset"]): row for row in rows}
    require(len(policies) == len(rows), "duplicate policy configuration")
    return policies


def pair_statistics(rows, settings, eligible=True):
    metrics = defaultdict(list)
    samples = []
    for seed, variant, baseline in rows:
        flags, delta = contrast(variant, baseline)
        if not eligible:
            flags["savingFraction"] = None
            flags["comparableSlo"] = False
            delta["wholeRunFinalCostWeiAtEqualCoverage"] = None
        for name in ("conditionalOutboxToApplicationP95Ms", "conditionalFirstInclusionToVerificationP95Ms", "conditionalFinalityToApplicationP95Ms"):
            if name in variant["steady"] and name in baseline["steady"]:
                delta["steady" + name[0].upper() + name[1:]] = difference(variant["steady"][name], baseline["steady"][name])
        delta["steadyAppliedCoverageFraction"] = difference(
            ratio(variant["steady"]["applied"], variant["steady"]["offered"]),
            ratio(baseline["steady"]["applied"], baseline["steady"]["offered"]))
        for key, value in delta.items():
            metrics[key].append(value)
        samples.append({"seed": seed, **flags, "delta": {k: exact(v) for k, v in delta.items()},
                        "variant": outcome_summary(variant), "baseline": outcome_summary(baseline)})
    return {"pairs": len(rows), "economicComparisonEligible": eligible,
            "samples": samples, "intervals": {k: interval(values, settings) for k, values in metrics.items()}}


def outcome_summary(policy):
    return {**observed(policy), **{key: policy[key] for key in (
        "warmup", "steady", "financialStatus", "refusals", "faultsObserved", "paidSubtotalsWei",
        "transportWei", "backlog", "blockedLanes", "readerGuarantee", "unmined", "provisional",
        "requests", "uniqueOffered", "duplicateResponses", "unknown", "orphanedOccurrences"
    ) if key in policy}}


def analyze(root, plan, plan_sha, check=None):
    design = read_json(PROTOCOL / "design.json")
    settings = design["analysis"]["bootstrap"]
    statuses, completed, failures = [], {}, []
    release = None
    for task in plan["tasks"]:
        if check:
            check()
        receipt = root / "receipts" / (task["id"] + ".json")
        directory = root / "runs" / task["id"]
        if receipt.exists():
            try:
                if release is None and task["kind"] == "core" and task["split"] == "held-out":
                    release = checked_training_release(root, plan, plan_sha)
                completed[task["id"]] = checked_run(root, task, plan, plan_sha, release=release)
                status = "VERIFIED"
            except (OSError, KeyError, ValueError, TypeError) as exc:
                status = "CORRUPTED"
                failures.append({"task": task["id"], "error": str(exc)})
        else:
            status = "UNVERIFIED" if (directory / "result.json").exists() else "INTERRUPTED" if directory.exists() else "PENDING"
        statuses.append({"task": task["id"], "status": status})
    core = []
    for cell in plan["cells"]:
        if check:
            check()
        expected = plan["coverageTarget"]["heldOutSeeds"]
        tasks = [t for t in plan["tasks"] if t.get("cell") == cell["key"] and t["split"] == "held-out"]
        valid = {t["seed"]: completed[t["id"]] for t in tasks if t["id"] in completed}
        item = {"cell": cell["key"], "expectedSeeds": expected, "verifiedSeeds": sorted(valid),
                "status": "COMPLETE" if set(valid) == set(expected) else "INCOMPLETE", "contrasts": {}}
        # No confidence intervals on a convenient subset of a preregistered cell.
        if item["status"] == "COMPLETE":
            maps = {seed: policy_map(run) for seed, run in valid.items()}
            for arm in ("default", "selected"):
                for baseline in design["presets"][:-1]:
                    rows = [(seed, maps[seed][valid[seed]["manifest"]["arms"]["blobbus_v1"][arm]],
                             maps[seed][valid[seed]["manifest"]["arms"][baseline][arm]]) for seed in expected]
                    item["contrasts"][f"{arm}:blobbus_v1-minus-{baseline}"] = pair_statistics(rows, settings)
            for preset in design["presets"]:
                rows = [(seed, maps[seed][valid[seed]["manifest"]["arms"][preset]["selected"]],
                         maps[seed][valid[seed]["manifest"]["arms"][preset]["default"]]) for seed in expected]
                item["contrasts"][f"{preset}:selected-minus-default"] = pair_statistics(rows, settings)
        core.append(item)
    groups = defaultdict(list)
    for task in plan["tasks"]:
        if task["kind"] == "research":
            key = (task["split"], task["scenario"], task["content"], task["fee"], task.get("pair", task["scenario"]), task["series"])
            groups[key].append(task)
    research = []
    for key, tasks in sorted(groups.items()):
        if check:
            check()
        split, scenario, content, fee, pair, series = key
        valid = {t["id"]: completed[t["id"]] for t in tasks if t["id"] in completed}
        item = {"split": split, "scenario": scenario, "content": content, "fee": fee, "pair": pair,
                "series": series, "expectedRuns": len(tasks), "verifiedRuns": len(valid),
                "status": "COMPLETE" if len(valid) == len(tasks) else "INCOMPLETE", "contrasts": {}}
        if item["status"] == "COMPLETE":
            by_seed = defaultdict(dict)
            for task in tasks:
                by_seed[task["seed"]][task["experiment"]] = valid[task["id"]]
            if series == "fault":
                for baseline in design["presets"][:-1]:
                    rows = [(seed, policy_map(r["reference"])["blobbus_v1"], policy_map(r["reference"])[baseline])
                            for seed, r in sorted(by_seed.items())]
                    item["contrasts"][f"blobbus_v1-minus-{baseline}"] = pair_statistics(rows, settings)
            else:
                target = None
                for seed, runs in by_seed.items():
                    ref, variant = runs["reference"], runs[pair]
                    rm, vm = ref["manifest"], variant["manifest"]
                    for field in ("runtimeSha256", "node", "lockfileSha256", "seed", "scenario", "content", "fee", "presets", "horizonMs"):
                        require(rm[field] == vm[field], f"unmatched research pair: {field}")
                    if series == "ablation":
                        require(rm["resources"] == vm["resources"] and rm["traceSha256"] == vm["traceSha256"] and
                                ref["result"]["inputDigest"] == variant["result"]["inputDigest"], "unmatched ablation inputs")
                    target = vm["research"]["experiment"]
                eligible = series == "ablation" and not target["diagnosticOnly"]
                item["comparisonMeaning"] = "MATCHED_POLICY_ABLATION" if series == "ablation" else "ADVERSE_SCENARIO_EFFECT_DIFFERENT_INPUTS"
                for preset in policy_map(next(iter(by_seed.values()))[pair]):
                    rows = [(seed, policy_map(r[pair])[preset], policy_map(r["reference"])[preset]) for seed, r in sorted(by_seed.items())]
                    item["contrasts"][preset] = pair_statistics(rows, settings, eligible)
        research.append(item)
    counts = Counter(r["status"] for r in statuses)
    complete = counts.get("VERIFIED", 0) == len(plan["tasks"])
    return {"version": "bb1-r1-campaign-report-v1", "planSha256": plan_sha, "scope": plan["scope"],
            "source": plan["source"], "status": "CORRUPTED" if failures else "COMPLETE" if complete else "INCOMPLETE",
            "coverage": {"expected": len(plan["tasks"]), "observed": dict(counts), "coreCells": len(core),
                         "fullCoreCells": 150, "completeCoreCells": sum(r["status"] == "COMPLETE" for r in core)},
            "bootstrap": settings, "unit": "independent seed, paired within the same declared cell",
            "unresolvedRule": "No economic estimate or confidence interval omits unresolved pairs; a missing pair makes its cell incomplete.",
            "tasks": statuses, "failures": failures, "core": core, "research": research,
            "g7": "NOT_CLOSED_BY_SIMULATION", "externalQualification": plan["externalQualification"]}


def markdown(report):
    coverage = report["coverage"]
    lines = ["# R1 campaign evidence", "", f"Status: **{report['status']}**. Scope: **{report['scope']}**.", "",
             f"Pinned plan: `{report['planSha256']}`.", "",
             f"Verified executions: {coverage['observed'].get('VERIFIED', 0)}/{coverage['expected']}; complete core cells: {coverage['completeCoreCells']}/{coverage['coreCells']} declared ({coverage['fullCoreCells']} required for the full core study).", "",
             "Simulation keeps the frozen 600 s drain and unresolved paid obligations. A completed run is not a settled financial result. Local EL+CL, testnet, host qualification and separate G7 review remain separate gates.", "",
             "Paired estimates use independent seeds; missing/undefined observations remain visible. Confidence intervals are not computed from a post hoc subset of a planned cell.", "",
             "| Core cell | Verified seeds | Status |", "|---|---:|---|"]
    lines += [f"| {r['cell']} | {len(r['verifiedSeeds'])}/{len(r['expectedSeeds'])} | {r['status']} |" for r in report["core"]]
    lines += ["", "| Research group | Verified executions | Status |", "|---|---:|---|"]
    lines += [f"| {r['split']} / {r['scenario']} / {r['pair']} | {r['verifiedRuns']}/{r['expectedRuns']} | {r['status']} |" for r in report["research"]]
    if report["failures"]:
        lines += ["", "## Integrity failures", ""] + [f"- `{r['task']}`: {r['error']}" for r in report["failures"]]
    return "\n".join(lines) + "\n"
