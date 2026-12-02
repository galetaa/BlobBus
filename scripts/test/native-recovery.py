"""Run native recovery qualification with real PostgreSQL and retain exact logs.

Prerequisites: built workspace and installed infra/m0 dependencies. This checks
native application behaviour; it does not qualify Docker or a remote provider.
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
SOURCES = [
    "infra/recovery/pg-native.sh", "infra/recovery/README.md",
    "packages/db/test/postgres.sh", "packages/db/test/connection.mjs",
    "packages/db/test/cloud-rls.mjs", "packages/ops/src/postgres-recovery.ts",
    "packages/ops/src/verify-restored-cloud.mjs", "packages/ops/src/verify-restored-pg.mjs",
    "packages/ops/test/migrate.integration.mjs", "packages/ops/test/postgres-drill.integration.mjs",
    "packages/ops/test/release-migrations.mjs", "apps/dashboard/test/cloud-restore.mjs",
    "apps/dashboard/test/cloud-workspace.mjs", "apps/dashboard/test/policy-browser.mjs",
    "scripts/release/bundle.py", "scripts/release/prepare.py", "scripts/release/test_verify.py",
    "scripts/course/check.py", "scripts/course/test_check.py", "scripts/test/native-recovery.py",
]


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--transport", choices=("unix", "tcp"), required=True)
    args = parser.parse_args()
    output = args.output.resolve()
    output.mkdir(parents=True, mode=0o700, exist_ok=False)
    env = {**os.environ, "BB_TEST_PG_TRANSPORT": args.transport, "NODE_NO_WARNINGS": "1"}
    if "audit" in env.get("NODE_OPTIONS", "").lower():
        raise ValueError("custom audit loader is not permitted for complete qualification")
    sources = SOURCES + ["packages/db/src/migrations.ts"] + [
        str(path.relative_to(ROOT)) for path in sorted((ROOT / "packages/db/migrations").rglob("*.sql"))
    ]
    source_files = [{"path": path, "sha256": digest(ROOT / path)} for path in sources]
    wrapper = ["bash", "packages/db/test/postgres.sh"]
    tests = [
        ("migration-grants", wrapper + ["test/migrations.test.mjs"], {}),
        ("migration-cli-tls", wrapper + ["../ops/test/migrate.integration.mjs"], {"BB_TEST_CLOUD_TLS": "1"}),
        ("cloud-rls-tls", wrapper + ["test/cloud-rls.mjs"], {"BB_TEST_CLOUD_TLS": "1"}),
        ("postgres-backup", wrapper + ["../ops/test/postgres-drill.integration.mjs"], {}),
        ("cloud-backup", wrapper + ["../../apps/dashboard/test/cloud-workspace.mjs"],
         {"BB_TEST_CLOUD_TLS": "1", "BB_TEST_CLOUD_RESTORE": "1"}),
        ("policy-browser-complete", wrapper + ["../../apps/dashboard/test/policy-browser.mjs"], {}),
        ("release-integrity", [sys.executable, "-B", "-m", "unittest", "discover", "-s", "scripts/release", "-v"], {}),
        ("document-integrity", [sys.executable, "-B", "-m", "unittest", "discover", "-s", "scripts/course", "-v"], {}),
    ]
    started = datetime.now(timezone.utc).isoformat()
    results = []
    for name, command, extra in tests:
        before = time.monotonic()
        logfile = output / (name + ".log")
        with logfile.open("wb") as log:
            try:
                code = subprocess.run(command, cwd=ROOT, env={**env, **extra},
                                      stdout=log, stderr=subprocess.STDOUT, timeout=240).returncode
            except subprocess.TimeoutExpired:
                code = 124
        results.append({"name": name, "command": command, "environment": extra,
                        "exitCode": code, "durationMs": round((time.monotonic() - before) * 1000),
                        "log": logfile.name, "logSha256": digest(logfile)})
        print(name + ": " + ("PASSED" if code == 0 else "FAILED"), flush=True)
    unchanged = all(digest(ROOT / row["path"]) == row["sha256"] for row in source_files)
    version = lambda command: subprocess.check_output(command, cwd=ROOT, env=env, text=True).strip()
    browser = env.get("BB_CHROMIUM_PATH")
    result = {
        "format": "blobbus-native-recovery-qualification-v1",
        "state": "PASSED" if unchanged and all(row["exitCode"] == 0 for row in results) else "FAILED",
        "startedAt": started, "finishedAt": datetime.now(timezone.utc).isoformat(),
        "baseCommit": version(["git", "rev-parse", "HEAD"]), "workingTreeSources": source_files,
        "sourcesUnchangedDuringRun": unchanged,
        "transport": args.transport,
        "tools": {"node": version(["node", "--version"]), "pnpm": version(["pnpm", "--version"]),
                  "postgres": version(["pg_config", "--version"]),
                  "browser": version([browser, "--version"]) if browser else "Playwright configured browser"},
        "scope": "Native recovery, complete policy browser, TLS/RLS and integrity regression checks",
        "limitations": ["Does not qualify Docker deployment or a remote cloud provider",
                        "No G0-G8 release acceptance or independent signature is asserted"],
        "checks": results,
    }
    (output / "result.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return 0 if result["state"] == "PASSED" else 1


if __name__ == "__main__":
    sys.exit(main())
