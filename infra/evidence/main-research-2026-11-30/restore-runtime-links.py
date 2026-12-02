#!/usr/bin/env python3
"""Reconnect a verified captured runtime to an already installed pinned workspace.

This does not install dependencies or modify captured execution files. Run it only
on an extracted working copy, never inside the retained evidence archive.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import uuid


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def safe_relative(value):
    path = Path(value)
    require(not path.is_absolute() and ".." not in path.parts, "unsafe inventory path")
    return path


def restore(capture, installed, expected):
    index_path = capture / "runtime-index.json"
    require(sha256(index_path) == expected, "runtime-index checksum mismatch")
    index = json.loads(index_path.read_text())
    require(index["version"] == "bb1-captured-runtime-v1", "unsupported runtime inventory")
    require(index["dependencyMode"] == "SAME_HOST_PINNED_INSTALLATION", "unsupported dependency mode")
    for relative, checksum in index["files"].items():
        path = capture / safe_relative(relative)
        require(path.resolve().is_relative_to(capture) and not path.is_symlink(), "inventory file escapes capture")
        require(sha256(path) == checksum, f"captured file checksum mismatch: {relative}")
    require(sha256(installed / "pnpm-lock.yaml") == index["runtime"]["lockfileSha256"], "installed workspace lockfile differs")
    require(subprocess.check_output(["node", "--version"], text=True).strip() == index["runtime"]["node"], "Node version differs")

    parts = ["apps/benchmark-runner", "packages/chain", "packages/config", "packages/protocol", "packages/scheduler"]
    packages = {relative: json.loads((capture / relative / "package.json").read_text()) for relative in parts}
    internal = {package["name"]: capture / relative for relative, package in packages.items()}
    externals = {(entry["module"], entry["dependency"]): entry["version"] for entry in index["externalPackages"]}
    links = []
    for relative, package in packages.items():
        for name in package.get("dependencies", {}):
            safe_relative(name)
            link = capture / relative / "node_modules" / name
            target = internal.get(name)
            if target is None:
                target = (installed / relative / "node_modules" / name).resolve(strict=True)
                external = json.loads((target / "package.json").read_text())
                require(external["name"] == name and external["version"] == externals.get((relative, name)),
                        f"installed dependency differs: {relative}/{name}")
            require(not link.exists() or link.is_symlink(), f"refusing to replace a real file/directory: {link}")
            # Existing parent directories must belong to this extracted capture.
            require(link.parent.resolve().is_relative_to(capture), "dependency parent escapes capture")
            links.append((link, target))

    for link, target in links:
        link.parent.mkdir(parents=True, exist_ok=True)
        temporary = link.with_name(link.name + ".pending-" + uuid.uuid4().hex)
        try:
            temporary.symlink_to(os.path.relpath(target, link.parent), target_is_directory=True)
            os.replace(temporary, link)
        finally:
            temporary.unlink(missing_ok=True)
    actual = json.loads(subprocess.check_output(
        ["node", str(capture / "apps/benchmark-runner/dist/cli.js"), "campaign", "identity"],
        cwd=capture, text=True))
    require(actual == index["runtime"], "reconnected runtime fingerprint differs")
    return {"verified": True, "runtime": actual, "links": len(links), "indexSha256": expected}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("capture", type=Path)
    parser.add_argument("installed_workspace", type=Path)
    parser.add_argument("--index-sha256", required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(restore(args.capture.resolve(strict=True), args.installed_workspace.resolve(strict=True), args.index_sha256)))
    except (ValueError, OSError, KeyError, subprocess.CalledProcessError) as exc:
        parser.exit(1, str(exc) + "\n")
