"""Recompute each registered comparison from the published, hash-pinned archives."""

import argparse
import json
from pathlib import Path
import shutil
import subprocess
import tarfile
from tempfile import TemporaryDirectory

from heldout_release import TRAINING, TRAINING_PIN, checked_json, registry
from pack_heldout import archived_files
from paired import describe, require, sha256_file


def restore_chunk(path, ref, target, seeds, presets):
    require(
        ref["seeds"] == seeds
        and path.stat().st_size == ref["bytes"]
        and sha256_file(path) == ref["sha256"],
        "archive digest or seeds differ",
    )
    files = {
        "result.json",
        "manifest.json",
        *(p + ".jsonl.gz" for p in ["cohort", *presets]),
    }
    expected = {f"{s}/{f}" for f in files for s in seeds}
    require(len(expected) == ref["members"], "unexpected member count")
    with subprocess.Popen(["zstd", "-qdc", path], stdout=subprocess.PIPE) as proc:
        with proc.stdout, tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
            for f in tar:
                require(
                    f.isfile() and f.name in expected, "unexpected or duplicate member"
                )
                expected.remove(f.name)
                out = target / f.name
                out.parent.mkdir(exist_ok=True)
                with tar.extractfile(f) as src, out.open("xb") as dest:
                    shutil.copyfileobj(src, dest)
            while proc.stdout.read(65536):
                pass
        require(proc.wait() == 0 and not expected, "incomplete seed chunk")


def verify(evidence, index_digest, training_dir=None):
    index = checked_json(evidence / "verification.json", index_digest)
    reg = checked_json(evidence / "registry.json", index["registrySha256"])
    require(reg == registry(training_dir or TRAINING, reg["trainingIndexSha256"] if training_dir else TRAINING_PIN),
            "different training release")
    cells = reg["cells"]
    require(len(cells) == len(index["cells"]), "incomplete cell set")
    for ref, summary in zip(cells, index["cells"]):
        key = [ref[k] for k in ("scenario", "content", "fee")]
        require(key == summary["cell"], "cell mismatch")
        source = evidence.joinpath(*key)
        selection = checked_json((training_dir or TRAINING) / ref["selection"], ref["selectionSha256"])
        cell = selection["cell"]
        report = checked_json(source / "comparison.json", summary["comparisonSha256"])
        require(
            report["arms"] == ref["arms"]
            and report["seeds"] == reg["heldOutSeeds"]
            and report["registrySha256"] == index["registrySha256"]
            and report["selectionSha256"] == ref["selectionSha256"]
            and report["runtimeSha256"] == cell["runtimeSha256"]
            and report["analysisSha256"] == reg["analysisSha256"]
            and report["cell"] == key,
            "report binding mismatch",
        )
        seeds = reg["heldOutSeeds"]
        chunks = [seeds[i : i + 5] for i in range(0, len(seeds), 5)]
        require(len(chunks) == len(summary["archives"]), "archive set differs")
        with TemporaryDirectory(prefix="bb-verify-cell-") as temp:
            dest = Path(temp)
            for group, chunk in zip(chunks, summary["archives"]):
                name = f"{group[0]}-{group[-1]}.tar.zst"
                require(chunk["file"] == name, "unexpected archive name")
                restore_chunk(source / name, chunk, dest, group, cell["presets"])
            verified = describe([dest / str(s) for s in seeds])
            members = archived_files(dest, verified["runs"], cell)
            require(
                verified == report["comparison"]
                and len(members) == sum(a["members"] for a in summary["archives"])
                and verified["intervals"][verified["primaryBaseline"]]
                == summary["primaryIntervals"]
                and summary["primaryBaseline"] == verified["primaryBaseline"]
                and summary["seedCount"] == len(seeds)
                and summary["presets"] == len(cell["presets"])
                and summary["steadyOffers"]
                == sum(
                    r["policies"][verified["variant"]]["steadyOffered"]
                    for r in verified["runs"]
                ),
                "recomputed comparison differs",
            )
        print("/".join(key), flush=True)
    return {
        "cells": len(cells),
        "seedGroups": len(cells) * len(reg["heldOutSeeds"]),
        "verified": True,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("evidence", type=Path)
    parser.add_argument("index_sha256")
    parser.add_argument("--training", type=Path)
    args = parser.parse_args()
    print(json.dumps(verify(args.evidence, args.index_sha256, args.training)))
