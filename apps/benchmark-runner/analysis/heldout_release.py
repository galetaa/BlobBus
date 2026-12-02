"""Execute the published training release's frozen comparisons on seeds 2001–2020."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import NamedTemporaryFile
from uuid import uuid4

from paired import PROTOCOL, describe, require, sha256_file

ROOT = PROTOCOL.parents[2]
TRAINING = ROOT / "infra/evidence/benchmark-training"
TRAINING_PIN = "9d6c28b464a5cfcbea7e14e6f8a479027ad5ef4c3c14f569acf16475d8db249b"


def encoded(data):
    return (json.dumps(data, ensure_ascii=False, indent=2) + "\n").encode()


def checked_json(path, sha):
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == sha, f"digest mismatch: {path.name}")
    return json.loads(data)


def comparison_arms(selection, design):
    require(list(selection["policies"]) == design["presets"], "unexpected presets")
    arms = {}
    for p, policy in selection["policies"].items():
        axes = design["tuningBudget"]["applicable"][p]
        default = {
            "timeoutMs": 60000 if "timeout" in axes else None,
            "fillBasisPoints": 7500 if "fill" in axes else None,
        }
        require(policy["default"] == default, "different runtime defaults")
        # This release's paired entry point executes the eight stock policies.
        # Both reported arms refer to the same observations only on exact equality.
        require(
            policy["selected"] == default,
            f"paired entry point cannot execute selected settings for {p}",
        )
        arms[p] = {"default": default, "selected": policy["selected"], "journal": p}
    return arms


def registry(training_dir=TRAINING, index_pin=TRAINING_PIN):
    release = checked_json(training_dir / "verification.json", index_pin)
    require(
        sha256_file(PROTOCOL / "SHA256SUMS") == release["designSha256"],
        "different study",
    )
    design = json.loads((PROTOCOL / "design.json").read_bytes())
    training = design["seeds"]["training"]
    heldout = design["seeds"]["held-out"]
    require(not set(training).intersection(heldout), "overlapping splits")
    cells = []
    workloads = json.loads((PROTOCOL / "workloads.json").read_bytes())
    scenarios = {row["id"] for row in workloads["core"]}
    seen = set()
    for ref in release["cells"]:
        key = (ref["scenario"], ref["content"], ref["fee"])
        require(key not in seen and key[0] in scenarios and key[1] in workloads["defaults"]["content"]
                and key[2] in design["feeProfiles"], "unexpected or duplicate training cell")
        seen.add(key)
        path = (training_dir / ref["selection"]).resolve()
        require(path.is_relative_to(training_dir.resolve()), "selection outside training directory")
        selection = checked_json(path, ref["selectionSha256"])
        cell = selection["cell"]
        require(
            selection["kind"] == "TRAINING_SELECTION"
            and [r["seed"] for r in selection["inputs"]] == training
            and all(cell[k] == ref[k] for k in ("scenario", "content", "fee"))
            and all(
                cell[k] == release[k]
                for k in ("runtimeSha256", "modelSha256", "designSha256")
            )
            and cell["resources"] == design["resources"],
            "incompatible training evidence",
        )
        cells.append(
            {
                **{
                    k: ref[k]
                    for k in (
                        "scenario",
                        "content",
                        "fee",
                        "selection",
                        "selectionSha256",
                    )
                },
                "arms": comparison_arms(selection, design),
            }
        )
    return {
        "kind": "HELD_OUT_RELEASE",
        "source": "SIMULATED_EXOGENOUS",
        "trainingIndexSha256": index_pin,
        "runtimeCommit": release["runtimeCommit"],
        "selectionCommit": release["selectionCommit"],
        "runtimeSha256": release["runtimeSha256"],
        "designSha256": release["designSha256"],
        "analysisSha256": sha256_file(PROTOCOL.parent / "analysis/paired.py"),
        "trainingSeeds": training,
        "heldOutSeeds": heldout,
        "primaryContrast": design["primaryContrast"],
        "analysis": design["analysis"],
        "cells": cells,
    }


def check_runtime(checkout, cell):
    summed = hashlib.sha256()
    for name in (
        "apps/benchmark-runner",
        "packages/chain",
        "packages/config",
        "packages/protocol",
        "packages/scheduler",
    ):
        base = checkout / name / "dist"
        for path in sorted(
            base.rglob("*.js"), key=lambda f: f.relative_to(base).as_posix()
        ):
            summed.update(
                f"{name}/{path.relative_to(base).as_posix()}\0{sha256_file(path)}\n".encode()
            )
    require(
        summed.hexdigest() == cell["runtimeSha256"]
        and sha256_file(checkout / "pnpm-lock.yaml") == cell["lockfileSha256"]
        and subprocess.check_output(["node", "--version"], text=True).strip()
        == cell["node"],
        "build, lockfile or Node version differs from training",
    )
    return checkout / "apps/benchmark-runner/dist/cli.js"


def publish(path, value):
    data = encoded(value)
    if path.exists():
        require(path.read_bytes() == data, f"different existing {path.name}")
        return
    with NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        try:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
            os.link(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def run_cell(freeze, freeze_sha, key, checkout, output, training_dir=None):
    require(
        freeze == registry(training_dir or TRAINING, freeze["trainingIndexSha256"] if training_dir else TRAINING_PIN),
        "registry differs from published inputs or analysis code"
    )
    (ref,) = [
        r
        for r in freeze["cells"]
        if [r[k] for k in ("scenario", "content", "fee")] == key
    ]
    selection = checked_json((training_dir or TRAINING) / ref["selection"], ref["selectionSha256"])
    cell = selection["cell"]
    runner = check_runtime(checkout, cell)
    group = output.joinpath(*key)
    group.mkdir(parents=True, exist_ok=True)
    with (group / ".campaign.lock").open("ab") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError("cell is already running") from exc
        binding = {
            "registrySha256": freeze_sha,
            "selectionSha256": ref["selectionSha256"],
            "runtimeSha256": cell["runtimeSha256"],
            "cell": key,
            "seeds": freeze["heldOutSeeds"],
            "analysisSha256": freeze["analysisSha256"],
        }
        if not (group / "freeze.json").exists():
            require(
                all(p.name == ".campaign.lock" for p in group.iterdir()),
                "existing runs without freeze",
            )
        publish(group / "freeze.json", binding)
        hashes = {}
        paths = []
        for seed in freeze["heldOutSeeds"]:
            path = group / str(seed)
            paths.append(path)
            if not (path / "result.json").is_file():
                if path.exists():
                    path.rename(group / f"{seed}.incomplete.{uuid4().hex}")
                subprocess.run(
                    [
                        "node",
                        runner,
                        "run",
                        "core",
                        key[0],
                        str(seed),
                        key[1],
                        key[2],
                        "paired",
                        path,
                    ],
                    cwd=checkout,
                    stdout=subprocess.DEVNULL,
                    check=True,
                    pass_fds=(lock.fileno(),),
                )
            require(
                json.loads((path / "manifest.json").read_bytes())
                == {**cell, "seed": seed},
                f"seed {seed} differs from training cell",
            )
            proof = json.loads(
                subprocess.check_output(
                    ["node", runner, "verify", "core", path],
                    cwd=checkout,
                    pass_fds=(lock.fileno(),),
                )
            )
            require(
                proof["verified"]
                and proof["resultSha256"] == sha256_file(path / "result.json"),
                "invalid replay",
            )
            hashes[seed] = proof["resultSha256"]
            print(f"{'/'.join(key)} seed {seed} verified", file=sys.stderr, flush=True)

        comparison = describe(paths)
        require(
            comparison["cell"] == {**cell, "split": "held-out"}
            and {r["seed"]: r["resultSha256"] for r in comparison["runs"]} == hashes,
            "analysis and verified runs differ",
        )
        publish(
            group / "comparison.json",
            {**binding, "arms": ref["arms"], "comparison": comparison},
        )
        print(group / "comparison.json", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    plan = commands.add_parser("registry")
    plan.add_argument("--training", type=Path)
    plan.add_argument("--training-sha256")
    run = commands.add_parser("run")
    run.add_argument("registry", type=Path)
    run.add_argument("registry_sha256")
    run.add_argument("checkout", type=Path)
    run.add_argument("output", type=Path)
    run.add_argument("cell", nargs=3, metavar="CELL")
    run.add_argument("--training", type=Path)
    args = parser.parse_args()
    try:
        if args.action == "registry":
            if bool(args.training) != bool(args.training_sha256):
                parser.error("provide both the training directory and its index SHA-256")
            sys.stdout.buffer.write(encoded(registry(args.training or TRAINING, args.training_sha256 or TRAINING_PIN)))
        else:
            freeze = checked_json(args.registry, args.registry_sha256)
            run_cell(
                freeze,
                args.registry_sha256,
                args.cell,
                args.checkout.resolve(),
                args.output.resolve(),
                args.training,
            )
    except (
        ValueError,
        KeyError,
        OSError,
        TypeError,
        subprocess.CalledProcessError,
    ) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
