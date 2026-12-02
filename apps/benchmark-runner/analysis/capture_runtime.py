#!/usr/bin/env python3
"""Capture an isolated compiled simulation runtime before freezing a campaign.

Workspace modules are copied and linked only inside the capture. Third-party
packages use the existing lockfile-resolved, same-host installation; reinstall
the pinned lockfile when moving the capture to another host. No credentials,
database, private network configuration or user evidence is copied.
"""
import argparse
import json
import os
import shutil
from pathlib import Path

from campaign_plan import ROOT, RUNNER, command, encoded
from paired import require, sha256_file

PARTS = ["apps/benchmark-runner", "packages/chain", "packages/config", "packages/protocol", "packages/scheduler"]


def capture(target):
    before = command("campaign", "identity")
    target.mkdir(mode=0o700)
    modules = {}
    for relative in PARTS:
        source, destination = ROOT / relative, target / relative
        destination.mkdir(parents=True)
        shutil.copy2(source / "package.json", destination / "package.json")
        shutil.copytree(source / "dist", destination / "dist")
        modules[json.loads((source / "package.json").read_text())["name"]] = destination
    for relative in ("apps/benchmark-runner/protocol", "apps/benchmark-runner/analysis", "packages/config/schemas"):
        shutil.copytree(ROOT / relative, target / relative, ignore=shutil.ignore_patterns("__pycache__", "*.pyc"))
    shutil.copy2(ROOT / "pnpm-lock.yaml", target / "pnpm-lock.yaml")
    for index in ("SHA256SUMS", "calibration.sha256"):
        for line in (ROOT / "apps/benchmark-runner/protocol" / index).read_text().splitlines():
            expected, relative = line.split("  ", 1)
            require(not Path(relative).is_absolute() and ".." not in Path(relative).parts, "unsafe frozen input path")
            source, destination = ROOT / relative, target / relative
            require(sha256_file(source) == expected, "frozen input checksum mismatch")
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, destination)
    external = []
    for relative in PARTS:
        source, destination = ROOT / relative, target / relative
        package = json.loads((source / "package.json").read_text())
        for name in package.get("dependencies", {}):
            link = destination / "node_modules" / name
            link.parent.mkdir(parents=True, exist_ok=True)
            dependency = modules.get(name)
            if dependency:
                link.symlink_to(os.path.relpath(dependency, link.parent), target_is_directory=True)
            else:
                dependency = (source / "node_modules" / name).resolve(strict=True)
                link.symlink_to(dependency, target_is_directory=True)
                external.append({"module": relative, "dependency": name,
                                 "version": json.loads((dependency / "package.json").read_text())["version"]})
    after = command("campaign", "identity")
    require(before == after, "source runtime changed during capture; retain failed capture and retry in a new directory")
    import subprocess
    captured = json.loads(subprocess.check_output(["node", str(target / "apps/benchmark-runner/dist/cli.js"), "campaign", "identity"], text=True, cwd=target))
    require(captured == before, "captured runtime differs from source")
    inventory = {str(p.relative_to(target)): sha256_file(p) for p in sorted(target.rglob("*")) if p.is_file() and not p.is_symlink()}
    report = {"version": "bb1-captured-runtime-v1", "runtime": captured, "files": inventory,
              "externalPackages": external, "dependencyMode": "SAME_HOST_PINNED_INSTALLATION",
              "portability": "Workspace execution files are isolated. Reinstall the captured lockfile dependencies on another host; third-party package symlinks are intentionally not a portable dependency archive."}
    (target / "runtime-index.json").write_bytes(encoded(report))
    return {"directory": str(target), "runtime": captured, "indexSha256": sha256_file(target / "runtime-index.json")}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    try:
        print(json.dumps(capture(parser.parse_args().directory.resolve())))
    except (OSError, ValueError, KeyError) as exc:
        parser.exit(1, str(exc) + "\n")
