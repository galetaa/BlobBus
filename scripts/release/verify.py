"""Verify a pinned BlobBus candidate using tools in the reviewer's checkout."""
import argparse
import json
import re
import subprocess
import sys
import tomllib
from pathlib import Path

from bundle import (APPS, FORMAT, ROOT, STORES, commit_file, file_index, git,
                    index_hash, members, read, require, sha, source_files, trusted_node)

ARTIFACT = "build/contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json"


def check_migrations(base, source):
    data = read(base / "migrations.json")
    stores = data["stores"]
    require(data["scope"] == "disposable-postgresql-and-sqlite" and set(stores) == STORES,
            "migration scope or store mismatch")
    definitions = (source / "packages/db/src/migrations.ts").read_text()
    sqlite_dirs = {"producer": "apps/demo-producer/migrations", "consumer": "apps/demo-consumer/migrations",
                   "direct": "packages/sdk/migrations"}
    for store, rows in stores.items():
        if store in sqlite_dirs:
            paths = sorted(p.relative_to(source).as_posix() for p in (source / sqlite_dirs[store]).glob("*.sql"))
        else:
            literal = re.search(r"^  " + store + r": \[\n((?:    '[\w./-]+\.sql',\n)+)  \],", definitions, re.M)
            require(literal, "unknown migration definition for " + store)
            paths = ["packages/db/migrations/" + p for p in re.findall(r"'([^']+)'", literal[1])]
        expected = [{"version": n, "path": p, "sha256": sha(source / p)} for n, p in enumerate(paths, 1)]
        require(rows == expected and bool(rows), "applied migration ledger differs for " + store)
    return {s: len(rows) for s, rows in stores.items()}


def check_build(base, source):
    build = base / "build"
    required = [f"apps/{app}/dist/cli.js" for app in APPS]
    for project in sorted((source / "packages").glob("*/package.json")):
        for path in re.findall(r'"\./(dist/[^"]+)"', project.read_text()):
            required.append(f"packages/{project.parent.name}/{path}")
    required.extend("apps/dashboard/web/.next/" + p for p in
                    ["BUILD_ID", "required-server-files.json", "routes-manifest.json", "server/pages-manifest.json"])
    require(all((build / name).is_file() and (build / name).stat().st_size for name in required),
            "compiled entry point or Next manifest missing")
    require(any((build / "apps/dashboard/web/.next/static").rglob("*.js")), "missing dashboard assets")
    artifact = read(base / ARTIFACT)
    require(artifact["abi"] and artifact["methodIdentifiers"] and
            all(re.fullmatch(r"0x(?:[a-fA-F0-9]{2})+", artifact[k]["object"])
                for k in ("bytecode", "deployedBytecode")), "incomplete Registry artifact")
    compiler = tomllib.loads((source / "contracts/foundry.toml").read_text())["profile"]["default"]
    meta = artifact["metadata"]
    normalize_abi = lambda entries: sorted(json.dumps(entry, sort_keys=True) for entry in entries)
    require(normalize_abi(artifact["abi"]) == normalize_abi(meta["output"]["abi"]), "Registry ABI metadata mismatch")
    trusted_node("scripts/release/check-contract-sources.mjs", base)
    require(meta["compiler"]["version"].split("+")[0] == compiler["solc_version"] and
            meta["settings"]["evmVersion"] == compiler["evm_version"] and
            meta["settings"]["optimizer"] == {"enabled": compiler["optimizer"], "runs": compiler["optimizer_runs"]},
            "Registry compiler settings mismatch")


def verify_candidate(base, pin):
    files = members(base)
    require("release.json" in files and sha(files.pop("release.json")) == pin, "release manifest pin mismatch")
    record = read(base / "release.json")
    require(record["format"] == FORMAT, "unsupported release format")
    require(set(files) == set(record["files"]), "release member set mismatch")
    require(all(sha(path) == record["files"][name] for name, path in files.items()), "release member digest mismatch")
    roots = {name.partition("/")[0] for name in files}
    require(roots == {"source", "build", "inventory", "configuration", "migrations.json"}, "unexpected release layout")
    source = base / "source"
    commit = record["commit"]
    expected = source_files(commit)
    require(git("rev-parse", commit + "^{tree}").decode().strip() == record["tree"], "Git tree mismatch")
    require(set(members(source)) == set(expected), "source file set differs from Git")
    for name, (oid, executable) in expected.items():
        path = source / name
        require(commit_file(path, oid) and bool(path.stat().st_mode & 0o111) == executable,
                "source file differs from Git: " + name)
    pkg = read(source / "package.json")
    require(record["node"] == (source / ".node-version").read_text().strip() == pkg["engines"]["node"]
            and "pnpm@" + record["pnpm"] == pkg["packageManager"], "toolchain pin mismatch")
    check_build(base, source)
    require(index_hash(file_index(base / "build")) == record["buildSha256"], "build digest mismatch")
    inv = read(base / "inventory/inventory.json")
    require(file_index(base / "inventory", ["inventory.json"]) == inv["sha256"], "inventory checksum mismatch")
    trusted_node("scripts/release/check-inventory.mjs", base)
    config = record["configuration"]
    path = base / "configuration"
    require(file_index(path, ["manifest.json"]) == read(path / "manifest.json")["files"], "config member mismatch")
    checked = json.loads(trusted_node("packages/ops/src/config-snapshot-cli.ts", "verify", "--bundle", path,
                                      "--sha256", config["sha256"]))
    require(config == {**checked, "sha256": sha(path / "manifest.json")}, "configuration receipt mismatch")
    return {"commit": commit, "sha256": pin, "buildSha256": record["buildSha256"], "members": len(files),
            "configuration": config, "migrations": check_migrations(base, source)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--integrity-only", action="store_true")
    parser.add_argument("--acceptance", type=Path)
    parser.add_argument("--acceptance-sha256")
    parser.add_argument("--allowed-signers", type=Path)
    parser.add_argument("--capabilities", type=Path)
    parser.add_argument("--registry-observation", type=Path)
    parser.add_argument("--deployment-artifact", type=Path)
    parser.add_argument("--scope", choices=["MVP", "R1"], default="R1")
    args = parser.parse_args(sys.argv[2:] if sys.argv[1:2] == ["--"] else None)
    base = args.bundle.absolute()
    result = verify_candidate(base, args.sha256)
    if args.capabilities or args.registry_observation or args.deployment_artifact:
        require(args.capabilities and args.registry_observation, "provide capability and Registry evidence together")
        from acceptance import verify_chain
        result["chainEvidence"] = verify_chain(base, args.capabilities, args.registry_observation, args.deployment_artifact)
    if args.integrity_only:
        require(not (args.acceptance or args.acceptance_sha256 or args.allowed_signers), "choose integrity or acceptance verification")
        result["state"] = "INTEGRITY_VERIFIED"
    else:
        from acceptance import check_acceptance
        result.update(check_acceptance(base, result, args.acceptance, args.acceptance_sha256, args.scope, args.allowed_signers))
    print(json.dumps(result))
    return {"BLOCKED": 6, "FAIL": 7}.get(result["state"], 0)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError, subprocess.CalledProcessError) as error:
        print(json.dumps({"state": "INVALID", "reason": str(error)}))
        sys.exit(1)
