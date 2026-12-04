"""Build a portable release candidate from a committed source snapshot."""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from bundle import APPS, BENCHMARK_INPUTS, FORMAT, ROOT, file_index, git, index_hash, read, require, save, sha, source_paths


def run(cwd, env, args, *, capture=False):
    print("+ " + " ".join(map(str, args[:4])), file=sys.stderr, flush=True)
    result = subprocess.run(args, cwd=cwd, env=env, check=True,
                            stdout=subprocess.PIPE if capture else sys.stderr)
    return result.stdout


def publish(stage, dest):
    # The staging directory and destination share a filesystem. GNU mv uses
    # no-replace rename on the supported Linux target, including for empty dirs.
    moved = subprocess.run(["mv", "--no-clobber", "--no-target-directory", "--", stage, dest])
    # GNU coreutils versions differ on the exit status of a skipped move.
    if stage.exists() and os.path.lexists(dest):
        raise ValueError("output already exists")
    moved.check_returncode()
    require(not stage.exists(), "staging directory was not published")


def build(dest, commit, config, offline):
    require(not dest.exists() and not dest.is_symlink(), "output already exists")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="bb-release-") as work, \
            tempfile.TemporaryDirectory(prefix=".candidate-", dir=dest.parent) as stage:
        checkout = Path(work) / "source"
        checkout.mkdir()
        bundle = Path(stage) / "bundle"
        bundle.mkdir()
        with tempfile.TemporaryFile() as archive:
            subprocess.run(["git", "-C", ROOT, "archive", "--format=tar", commit, "--", *source_paths(commit)],
                           stdout=archive, check=True)
            archive.seek(0)
            subprocess.run(["tar", "-xf", "-", "-C", checkout], stdin=archive, check=True)
        # Copy before building. Next/Foundry/compiler-generated files never become source.
        shutil.copytree(checkout, bundle / "source")
        env = {k: os.environ[k] for k in ("PATH", "HOME", "TMPDIR", "PNPM_HOME", "XDG_CACHE_HOME",
                                          "XDG_DATA_HOME") if k in os.environ}
        env.update(CI="true", NEXT_TELEMETRY_DISABLED="1", TZ="UTC")
        # Explicit native loopback/SCRAM testing is supported on hosts without
        # Unix sockets. Never inherit a source database address or credential.
        transport = os.environ.get("BB_TEST_PG_TRANSPORT", "unix")
        require(transport in ("unix", "tcp"), "invalid test PostgreSQL transport")
        env["BB_TEST_PG_TRANSPORT"] = transport
        package = read(checkout / "package.json")
        node = run(checkout, env, ["node", "--version"], capture=True).decode().strip().removeprefix("v")
        pnpm = run(checkout, env, ["pnpm", "--version"], capture=True).decode().strip()
        require(node == (checkout / ".node-version").read_text().strip() == package["engines"]["node"]
                and package["packageManager"] == "pnpm@" + pnpm, "toolchain pin mismatch")
        # pnpm chooses a different default store on a tmpfs checkout. Reuse the
        # caller's content-addressed store while retaining frozen integrity checks.
        store = Path(run(ROOT, env, ["pnpm", "store", "path"], capture=True).decode().strip())
        install = ["pnpm", "install", "--frozen-lockfile", "--store-dir", str(store.parent)] + (["--offline"] if offline else [])
        for folder in [checkout, checkout / "infra/m0"]:
            run(folder, env, install)
        run(checkout, env, ["pnpm", "build"])
        if "tiny-secp256k1" in read(checkout / "packages/protocol/package.json")["dependencies"]:
            run(checkout, env, ["node", "--test", "packages/protocol/test/recovery-backends.test.mjs"])
        if (checkout / BENCHMARK_INPUTS).is_file():
            run(checkout, env, ["node", "--test", "scripts/release/benchmark-inputs.test.mjs"])
        run(checkout, env, ["pnpm", "protocol:vectors"])
        run(checkout, env, ["pnpm", "test:contracts"])
        run(checkout, env, ["node", "scripts/release/inventory.mjs", "--with-m0", str(bundle / "inventory")])
        snapshot = json.loads(run(checkout, env, ["node", "packages/ops/src/config-snapshot-cli.ts", "create",
            "--config", str(config or checkout / "infra/profiles/ci.json"), "--output", str(bundle)], capture=True))
        Path(snapshot.pop("path")).rename(bundle / "configuration")
        run(checkout, {**env, "BB_RELEASE_MIGRATIONS": str(bundle / "migrations.json")},
            ["bash", "packages/db/test/postgres.sh", "../ops/test/release-migrations.mjs"])
        target = bundle / "build"
        for folder in [*(checkout / "apps" / name / "dist" for name in APPS),
                       *sorted((checkout / "packages").glob("*/dist")),
                       checkout / "contracts/out/BlobBusRegistry.sol", checkout / "apps/dashboard/web/.next"]:
            out = target / folder.relative_to(checkout)
            if folder.name == ".next":
                def omit(path, names):
                    return {"cache", "diagnostics", "trace", "trace-build", "types"} if Path(path) == folder else set()
                shutil.copytree(folder, out, ignore=omit)
            else:
                shutil.copytree(folder, out)
        files = file_index(bundle)
        manifest = {"format": FORMAT, "commit": commit, "tree": git("rev-parse", commit + "^{tree}").decode().strip(),
                    "node": node, "pnpm": pnpm, "configuration": snapshot,
                    "buildSha256": index_hash(file_index(target)), "files": files}
        save(bundle / "release.json", manifest)
        publish(bundle, dest)
        return {"state":"PREPARED", "bundle":str(dest), "sha256":sha(dest / "release.json"),
                "commit":commit, "buildSha256":manifest["buildSha256"], "members":len(files)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--commit", default="HEAD")
    parser.add_argument("--config", type=Path)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args(sys.argv[2:] if sys.argv[1:2] == ["--"] else None)
    commit = git("rev-parse", "--verify", "--end-of-options", args.commit + "^{commit}").decode().strip()
    print(json.dumps(build(args.output.absolute(), commit, args.config.resolve() if args.config else None, args.offline)))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
