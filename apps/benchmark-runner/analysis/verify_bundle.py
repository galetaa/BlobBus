"""Validate an independently supplied ZIP digest, member checksums, and exported report."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import zipfile

from bundle_report import reports


def verify(path, expected):
    with path.open("rb") as src:
        if (
            not re.fullmatch("[a-f0-9]{64}", expected)
            or hashlib.file_digest(src, "sha256").hexdigest() != expected
        ):
            raise ValueError("archive digest mismatch")
        src.seek(0)
        with zipfile.ZipFile(src) as arc:
            names = arc.namelist()
            if len(set(names)) != len(names):
                raise ValueError("duplicate archive member")
            sums = {}
            for line in arc.read("SHA256SUMS").decode().splitlines():
                sha, name = line.split("  ", 1)
                if (
                    not re.fullmatch("[a-f0-9]{64}", sha)
                    or not re.fullmatch("[A-Za-z0-9_.%/-]+", name)
                    or any(p in ("", ".", "..") for p in name.split("/"))
                    or name in sums
                ):
                    raise ValueError("invalid archive member")
                sums[name] = sha
            if set(names) != (set(sums) | {"SHA256SUMS"}) or "SHA256SUMS" in sums:
                raise ValueError("checksum index mismatch")
            for name, sha in sums.items():
                with arc.open(name) as file:
                    if hashlib.file_digest(file, "sha256").hexdigest() != sha:
                        raise ValueError("member digest mismatch: " + name)
            bundle = json.loads(arc.read("bundle.json"))
            if bundle["includesPayload"] is not ("fixtures/payloads.jsonl" in sums):
                raise ValueError("payload declaration mismatch")
            result = json.loads(arc.read("result.json"))
            manifest = json.loads(arc.read("manifest.json"))
            if (
                bundle["resultSha256"] != sums["result.json"]
                or result["manifestSha256"] != sums["manifest.json"]
            ):
                raise ValueError("source digest mismatch")
            if manifest.get("mode") == "held-out-selected" and sums.get("training-selection.json") != manifest["selectionSha256"]:
                raise ValueError("training selection digest mismatch")
            for f in result["files"]:
                if (
                    f["file"] != "cohort.jsonl.gz"
                    and sums.get("traces/" + f["file"]) != f["sha256"]
                ):
                    raise ValueError("journal digest mismatch")
            for name, data in reports(
                json.loads(arc.read("manifest.json")), result
            ).items():
                if arc.read(name) != data:
                    raise ValueError("report differs: " + name)
            return {
                "verified": True,
                "sha256": expected,
                "members": len(names),
                "status": result["status"],
                "resultSha256": bundle["resultSha256"],
            }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("sha256")
    args = parser.parse_args()
    try:
        print(json.dumps(verify(args.archive, args.sha256)))
    except (OSError, ValueError, KeyError, zipfile.BadZipFile) as exc:
        parser.exit(1, f"{exc}\n")
