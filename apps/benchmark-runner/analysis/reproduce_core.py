"""Replay an extracted BlobBus research bundle against the original checkout."""

import argparse
import gzip
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tempfile

from bundle_report import reports
from bundle_fixture import project_cohort, encoded


def sha(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


def reproduce(bundle, checkout):
    for line in (bundle / "SHA256SUMS").read_text().splitlines():
        match = re.fullmatch(r"([0-9a-f]{64})  ([a-zA-Z0-9_.\-/]+)", line)
        if not match or not (bundle / match[2]).resolve().is_relative_to(bundle):
            raise ValueError("bad checksum entry")
        if sha(bundle / match[2]) != match[1]:
            raise ValueError("checksum mismatch: " + match[2])
    m = json.loads((bundle / "manifest.json").read_bytes())
    result = json.loads((bundle / "result.json").read_bytes())
    for file, data in reports(m, result).items():
        if (bundle / file).read_bytes() != data:
            raise ValueError("report mismatch: " + file)
    if subprocess.check_output(["node", "--version"], text=True).strip() != m["node"]:
        raise ValueError("Node version mismatch")
    if sha(checkout / "pnpm-lock.yaml") != m["lockfileSha256"]:
        raise ValueError("lockfile mismatch")
    subprocess.run(
        [
            "pnpm",
            "install",
            "--frozen-lockfile",
            "--filter",
            "@blobbus/benchmark-runner...",
        ],
        cwd=checkout,
        check=True,
    )
    subprocess.run(
        ["pnpm", "--filter", "@blobbus/benchmark-runner", "build"],
        cwd=checkout,
        check=True,
    )
    with tempfile.TemporaryDirectory() as temp:
        out = Path(temp) / "run"
        mode = "selected" if m.get("mode") == "held-out-selected" else m.get("mode") or ("paired" if len(m["presets"]) > 1 else m["presets"][0])
        args = [m["scenario"], str(m["seed"]), m["content"], m["fee"], mode, str(out)]
        if m.get("mode") == "held-out-selected":
            if sha(bundle / "training-selection.json") != m["selectionSha256"]:
                raise ValueError("training selection checksum mismatch")
            args += ["--selection-file", str(bundle / "training-selection.json"), "--selection-sha256", m["selectionSha256"]]
        if m.get("resourceProfile") == "CUSTOM_BUDGET":
            args += ["--budget-wei", m["resources"]["totalBudgetWei"]]
        if result.get("reviewSha256"):
            args += ["--review-sha256", result["reviewSha256"]]
        program = """import {runCore} from './apps/benchmark-runner/dist/core-run.js';
const req=JSON.parse(process.argv[1]); await runCore(req.args,req.stop);"""
        subprocess.run(
            [
                "node",
                "--input-type=module",
                "-e",
                program,
                json.dumps({"args": args, "stop": result.get("stop")}),
            ],
            cwd=checkout,
            check=True,
        )
        for file in [
            "manifest.json",
            "result.json",
            *(f["file"] for f in result["files"]),
        ]:
            expected = (
                sha(bundle / file)
                if file in ("manifest.json", "result.json")
                else next(f["sha256"] for f in result["files"] if f["file"] == file)
            )
            if sha(out / file) != expected:
                raise ValueError("replay differs: " + file)
        for key, file in (("stop", "stop.json"), ("reviewSha256", "dry-run.json")):
            if key in result and sha(out / file) != sha(bundle / file):
                raise ValueError("replayed control evidence differs: " + file)
        if m.get("mode") == "held-out-selected" and sha(out / "training-selection.json") != sha(bundle / "training-selection.json"):
            raise ValueError("replayed training selection differs")
        projection = Path(temp) / "offers.jsonl"
        with gzip.open(out / "cohort.jsonl.gz", "rb") as src, projection.open(
            "wb"
        ) as dest:
            application = project_cohort(src, dest, result)
        if (
            sha(projection) != sha(bundle / "fixtures/offers.jsonl")
            or encoded(application)
            != (bundle / "fixtures/application.json").read_bytes()
        ):
            raise ValueError("fixture metadata differs")
        subprocess.run(
            ["node", "apps/benchmark-runner/dist/cli.js", "verify", "core", str(out)],
            cwd=checkout,
            check=True,
        )
    return {
        "reproduced": True,
        "resultSha256": sha(bundle / "result.json"),
        "status": result["status"],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    args = parser.parse_args()
    print(
        json.dumps(
            reproduce(Path(__file__).resolve().parent.parent, args.checkout.resolve())
        )
    )
