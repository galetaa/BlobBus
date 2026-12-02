"""Capture exact native operator/recovery regression evidence without subset mode.

Run after the full workspace and dashboard build. Every integration gets a new
real PostgreSQL cluster. RPC fixtures are explicit; this is not an Ethereum,
Docker, cloud-provider, reference-host RTO or independent release qualification.
"""
import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as source:
        for part in iter(lambda: source.read(1024 * 1024), b""):
            h.update(part)
    return h.hexdigest()


def inventory():
    paths = {ROOT / name for name in ("package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", "scripts/test/ops-qualification.py", "scripts/test/ops-recovery.sh", "scripts/release/recovery-inputs.txt")}
    for parent, names in (("packages", ("ops", "protocol", "config", "db", "chain", "archive", "sdk", "observability", "scheduler")),
                          ("apps", ("reader", "publisher", "dashboard", "demo-producer", "demo-consumer", "benchmark-runner"))):
        for name in names:
            base = ROOT / parent / name
            paths.add(base / "package.json")
            paths.add(base / "tsconfig.json")
            for directory in ("src", "dist", "test", "schemas", "migrations"):
                paths.update(path for path in (base / directory).rglob("*") if path.is_file() and path.suffix in (".ts", ".mjs", ".js", ".json", ".sql", ".sh"))
    for directory in ("infra/recovery", "infra/postgres", "infra/profiles", "fixtures/gpu-v1", "fixtures/gpu-acceptance", "apps/dashboard/web"):
        paths.update(path for path in (ROOT / directory).rglob("*") if path.is_file()
                     and "node_modules" not in path.parts and ".next" not in path.parts
                     and path.suffix in (".ts", ".tsx", ".mjs", ".js", ".json", ".css", ".sql", ".sh"))
    # Include the actual browser server/client chunks consumed by policy-browser.
    next_dir = ROOT / "apps/dashboard/web/.next"
    paths.update(path for path in next_dir.rglob("*") if path.is_file() and path.suffix in (".js", ".css", ".json") and "cache" not in path.parts)
    return [{"path": str(path.relative_to(ROOT)), "sha256": digest(path)} for path in sorted(paths) if path.is_file()]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--transport", choices=("unix", "tcp"), required=True)
    args = parser.parse_args()
    env = {**os.environ, "BB_TEST_PG_TRANSPORT": args.transport, "NODE_NO_WARNINGS": "1"}
    if "audit" in env.get("NODE_OPTIONS", "").lower() or any("SUBSET" in key for key in env if key.startswith("BB_")):
        raise ValueError("custom audit loaders and subset qualification are not permitted")
    output = args.output.resolve(); output.mkdir(parents=True, mode=0o700, exist_ok=False)
    files = inventory()
    version = lambda command: subprocess.check_output(command, cwd=ROOT, env=env, text=True, stderr=subprocess.DEVNULL).strip()
    commit = version(["git", "rev-parse", "HEAD"])
    wrapper = ["bash", "packages/db/test/postgres.sh"]
    checks = [
        ("ops-typecheck", ["pnpm", "--filter", "@blobbus/ops", "typecheck"]),
        ("identity-transition", ["node", "--test", "packages/ops/test/operations-identity.test.mjs"]),
        ("producer-history-replay", ["node", "--test", "packages/ops/test/recovery-producer.test.mjs"]),
        ("native-release-transition", wrapper + ["../ops/test/release-transition.integration.mjs"]),
        ("historical-ledger-restore", wrapper + ["../ops/test/legacy-restore.integration.mjs"]),
        ("full-requested-prefix-recovery", wrapper + ["../ops/test/recovery-prefix.integration.mjs"]),
        ("independent-reader-rebuild", wrapper + ["../ops/test/reader-rebuild.integration.mjs"]),
        ("reader-retrieval-cas", wrapper + ["../../apps/reader/test/retrieval-precondition.mjs"]),
        ("reader-finalized-rescan-gap", wrapper + ["../../apps/reader/test/recovery-operations.mjs"]),
        ("reader-cli-bff-auth", wrapper + ["../../apps/dashboard/test/reader-recovery.mjs"]),
        ("policy-browser-complete", wrapper + ["../../apps/dashboard/test/policy-browser.mjs"]),
    ]
    started = datetime.now(timezone.utc).isoformat(); results = []
    for name, command in checks:
        begin = time.monotonic(); logfile = output / (name + ".log")
        check_env = dict(env)
        if name == "native-release-transition":
            check_env["BB_RELEASE_TRANSITION_EVIDENCE"] = str(output / "native-release-transition.json")
        with logfile.open("wb") as log:
            try:
                code = subprocess.run(command, cwd=ROOT, env=check_env, stdout=log, stderr=subprocess.STDOUT, timeout=300).returncode
            except subprocess.TimeoutExpired:
                code = 124
        row = {"name": name, "command": command, "exitCode": code, "durationMs": round(1000 * (time.monotonic() - begin)),
               "log": logfile.name, "logSha256": digest(logfile)}
        if name == "native-release-transition":
            receipt = output / "native-release-transition.json"
            if code == 0 and (not receipt.is_file() or json.loads(receipt.read_text()).get("state") != "PASSED"):
                code = 1; row["exitCode"] = code
            row["environment"] = {"BB_RELEASE_TRANSITION_EVIDENCE": str(receipt)}
            if receipt.is_file(): row["evidence"] = {"path": receipt.name, "sha256": digest(receipt)}
        results.append(row)
        print(name + ": " + ("PASSED" if code == 0 else "FAILED"), flush=True)
    before = {row["path"]: row["sha256"] for row in files}
    after = {row["path"]: row["sha256"] for row in inventory()}
    changed = [path for path in sorted(before.keys() | after.keys()) if before.get(path) != after.get(path)]
    browser = env.get("BB_CHROMIUM_PATH")
    result = {"format": "blobbus-native-operator-qualification-v1", "state": "PASSED" if not changed and all(row["exitCode"] == 0 for row in results) else "FAILED",
              "startedAt": started, "finishedAt": datetime.now(timezone.utc).isoformat(), "baseCommit": commit,
              "workingTreeSources": files, "sourcesUnchangedDuringRun": not changed, "changedSources": changed,
              "transport": args.transport, "tools": {"node": version(["node", "--version"]), "pnpm": version(["pnpm", "--version"]),
              "postgres": version(["pg_config", "--version"]), "browser": version([browser, "--version"]) if browser else "Playwright configured browser"},
              "scope": "Native complete operator, full retained backup, requested producer prefix, Reader rebuild and control auth regression",
              "limitations": ["Chain observations in recovery/rebuild tests are deterministic explicit HTTP fixtures",
              "No Docker, remote provider, pinned-browser or reference-host RPO/RTO qualification is asserted",
              "No live activation, independent reviewer signature or complete G0-G8 ACCEPT is asserted"], "checks": results}
    (output / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return 0 if result["state"] == "PASSED" else 1


if __name__ == "__main__":
    sys.exit(main())
