"""Package replay-verified held-out seed groups and check every archived member."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tarfile
from tempfile import NamedTemporaryFile

from heldout_release import TRAINING, TRAINING_PIN, checked_json, publish, registry
from paired import require, sha256_file


def archived_files(group, rows, cell):
    members = {}
    for row in rows:
        seed = row["seed"]
        directory = group / str(seed)
        result = checked_json(directory / "result.json", row["resultSha256"])
        manifest = checked_json(directory / "manifest.json", result["manifestSha256"])
        require(
            manifest == {**cell, "seed": seed}
            and result["status"] == "COMPLETED"
            and result["inputDigest"] == row["offeredRowsSha256"],
            "different run",
        )
        expected = {n + ".jsonl.gz" for n in ["cohort", *cell["presets"]]}
        files = {f["file"]: f["sha256"] for f in result["files"]}
        require(
            set(files) == expected and len(files) == len(result["files"]),
            "unexpected journal set",
        )
        files.update(
            {
                "result.json": row["resultSha256"],
                "manifest.json": result["manifestSha256"],
            }
        )
        members.update({f"{seed}/{name}": sha for name, sha in files.items()})
    return members


def write_tar(temp, group, members):
    with temp.open("wb") as dest, subprocess.Popen(
        ["zstd", "-q", "-6", "-T1", "-c"], stdin=subprocess.PIPE, stdout=dest
    ) as compressor:
        with compressor.stdin, tarfile.open(
            fileobj=compressor.stdin, mode="w|", format=tarfile.USTAR_FORMAT
        ) as tar:
            for name in sorted(members):
                path = group / name
                entry = tarfile.TarInfo(name)
                entry.mode = 0o644
                with path.open("rb") as src:
                    entry.size = os.fstat(src.fileno()).st_size
                    tar.addfile(entry, src)
        require(compressor.wait() == 0, "archive compression failed")
        dest.flush()
        os.fsync(dest.fileno())


def verify_tar(path, members):
    seen = set()
    with subprocess.Popen(["zstd", "-qdc", path], stdout=subprocess.PIPE) as decoder:
        with decoder.stdout, tarfile.open(fileobj=decoder.stdout, mode="r|") as tar:
            for entry in tar:
                require(
                    entry.isfile() and entry.name in members and entry.name not in seen,
                    "unexpected archive member",
                )
                with tar.extractfile(entry) as src:
                    require(
                        hashlib.file_digest(src, "sha256").hexdigest()
                        == members[entry.name],
                        f"incorrect archived bytes: {entry.name}",
                    )
                seen.add(entry.name)
            # Read the trailing archive blocks through EOF so zstd verifies its frame checksum.
            while decoder.stdout.read(65536):
                pass
        require(decoder.wait() == 0 and seen == set(members), "incomplete archive")


def archive(target, group, members):
    if target.exists():
        verify_tar(target, members)
        return
    with NamedTemporaryFile(prefix=".pack-", dir=target.parent, delete=False) as f:
        temp = Path(f.name)
    try:
        write_tar(temp, group, members)
        verify_tar(temp, members)
        os.link(temp, target)
    finally:
        temp.unlink(missing_ok=True)


def pack_cell(reg, sha, ref, root, dest):
    key = [ref[k] for k in ("scenario", "content", "fee")]
    group = root.joinpath(*key)
    target = dest.joinpath(*key)
    target.mkdir(parents=True, exist_ok=True)
    binding = {
        "registrySha256": sha,
        "selectionSha256": ref["selectionSha256"],
        "runtimeSha256": reg["runtimeSha256"],
        "analysisSha256": reg["analysisSha256"],
        "seeds": reg["heldOutSeeds"],
        "cell": key,
    }
    require(
        json.loads((group / "freeze.json").read_bytes()) == binding,
        "cell freeze mismatch",
    )
    report = json.loads((group / "comparison.json").read_bytes())
    require(
        all(report[k] == v for k, v in binding.items())
        and report["arms"] == ref["arms"],
        "different comparison",
    )
    data = report["comparison"]
    runs = data["runs"]
    cell = dict(data["cell"])
    require(
        cell.pop("split") == "held-out"
        and [r["seed"] for r in runs] == binding["seeds"]
        and data["seedCount"] == len(runs),
        "unexpected seed population",
    )
    archives = []
    for i in range(0, len(runs), 5):
        chunk = runs[i : i + 5]
        members = archived_files(group, chunk, cell)
        path = target / f'{chunk[0]["seed"]}-{chunk[-1]["seed"]}.tar.zst'
        archive(path, group, members)
        archives.append(
            {
                "file": path.name,
                "sha256": sha256_file(path),
                "bytes": path.stat().st_size,
                "members": len(members),
                "seeds": [r["seed"] for r in chunk],
            }
        )
    publish(target / "comparison.json", report)
    return {
        "cell": key,
        "comparisonSha256": sha256_file(target / "comparison.json"),
        "archives": archives,
        "seedCount": len(runs),
        "presets": len(cell["presets"]),
        "steadyOffers": sum(
            r["policies"][data["variant"]]["steadyOffered"] for r in runs
        ),
        "primaryBaseline": data["primaryBaseline"],
        "primaryIntervals": data["intervals"][data["primaryBaseline"]],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("registry", type=Path)
    parser.add_argument("sha256")
    parser.add_argument("runs", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--training", type=Path)
    args = parser.parse_args()
    reg = checked_json(args.registry, args.sha256)
    require(reg == registry(args.training or TRAINING, reg["trainingIndexSha256"] if args.training else TRAINING_PIN),
            "different frozen registry")
    cells = [
        pack_cell(reg, args.sha256, ref, args.runs, args.output) for ref in reg["cells"]
    ]
    publish(
        args.output / "verification.json",
        {"registrySha256": args.sha256, "cells": cells},
    )


if __name__ == "__main__":
    main()
