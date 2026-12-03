"""Summarize observed local checks, retaining the superseded documentation failure."""

import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
OUT = Path(__file__).resolve().parents[1]
RUNTIME = "6860a92a04df66e1f6fd2d84a07254e29566ffbf"


def read(name):
    return json.loads((OUT / name).read_text())


def main():
    records = [json.loads(p.read_text()) for p in sorted((OUT / "checks").glob("*.json"))]
    by_name = {r["name"]: r for r in records}
    required = {
        "lint", "typecheck", "build", "unit", "integration", "contracts",
        "protocol-vectors", "cloud-rls", "cloud-browser", "policy-browser",
        "release-tool-tests", "security-tool-tests", "inventory-tests",
        "spec-consistency-final", "frozen-inputs",
    }
    assert required <= by_name.keys(), required - by_name.keys()
    for record in records:
        if record["name"] == "spec-consistency":
            assert record["status"] == "FAIL" and record["exitCode"] == 1
            record["supersededBy"] = "spec-consistency-final"
            continue
        assert record["status"] == "PASS" and record["exitCode"] == 0, record["name"]
        assert record["sourceCommit"] == RUNTIME and record["sourceCommitAfter"] == RUNTIME

    manifest = read("runtime-source-manifest.json")
    changed = [entry["path"] for entry in manifest["files"]
               if hashlib.sha256((ROOT / entry["path"]).read_bytes()).hexdigest() != entry["sha256"]]
    assert not changed, changed
    counts = {}
    for name in ["unit", "integration", "cloud-rls", "cloud-browser", "policy-browser",
                 "inventory-tests", "release-tool-tests", "security-tool-tests"]:
        lines = (OUT / "checks" / (name + ".log")).read_text().splitlines()
        counts[name] = {
            "nodeTests": sum(int(m[1]) for line in lines if (m := re.search(r"# tests (\d+)$", line))),
            "pythonTests": sum(int(m[1]) for line in lines if (m := re.search(r"Ran (\d+) tests? in", line))),
        }
    assert counts["unit"] == {"nodeTests": 236, "pythonTests": 32}, counts["unit"]
    assert counts["integration"]["nodeTests"] == 56
    result = {
        "format": "blobbus-r1-local-completion-verification-v1",
        "date": "2026-12-03",
        "sourceCommit": RUNTIME,
        "baseCommit": "ce36480c02c782b7158d0616b31c9a5eaa003796",
        "localImplementationStatus": "PASS_FOR_RECORDED_CHECKS",
        "overallR1Status": "BLOCKED",
        "scope": "Recorded local implementation and regression checks only; not a signed release acceptance record.",
        "sourceManifest": "runtime-source-manifest.json",
        "runtimeFilesVerified": len(manifest["files"]),
        "runtimeChangedAfterCodeCommit": changed,
        "checks": records,
        "suiteCounts": counts,
        "contractTests": 6,
        "contractFuzzIterations": 256,
        "frozenFilesVerified": 11,
        "supplementaryPropertyCases": 128,
        "supplementaryPropertySelectionsPerLayout": 4505,
        "counterNote": "Repeated suites and vector subcases must not be added as unique tests. Integration uses controlled RPC with real isolated PostgreSQL.",
        "notPerformed": [
            "Live EL/CL M0/A2-A9 requalification on this runtime",
            "Live A7 competing-branch driver implementation and execution",
            "Normative G6 reference-host performance campaign",
            "Full G7 simulation, local network comparison, testnet and independent replay",
            "Current complete source+image security qualification",
            "User deployment HTTPS/physical-client acceptance, full stand DR and credential rotation",
            "External CI observation, clean stand release promotion and signed acceptance",
        ],
        "earlyAttempts": [
            {"log": "supporting-logs/research-paired-before.log", "status": "EXPECTED_FAIL",
             "reason": "False savings for an empty completed cohort reproduced before the fix."},
            {"log": "supporting-logs/research-receipt-before.log", "status": "EXPECTED_FAIL",
             "reason": "Replay proof for a different result accepted before the fix."},
            {"log": "supporting-logs/dashboard-cloud-browser.log", "status": "FAIL_TEST_ASSERTION",
             "reason": "New test initially required equal requestId across different HTTP requests; corrected to stable receipt plus distinct requestId."},
            {"log": "supporting-logs/release-tests.log", "status": "ENVIRONMENT_FAIL",
             "reason": "Separate infra/m0 c-kzg dependency missing before frozen installation."},
            {"log": "supporting-logs/release-tests-node22.log", "status": "ENVIRONMENT_FAIL",
             "reason": "Correct Node but separate infra/m0 dependencies still absent; subsequent complete-environment run passed."},
            {"log": "supporting-logs/browser-install.log", "status": "ENVIRONMENT_BLOCKED",
             "reason": "Playwright CDN HTTP 403; official same-version Chrome for Testing fallback installed without disabling TLS."},
            {"log": "checks/spec-consistency.log", "status": "FAIL_DOCUMENT_REFERENCE",
             "reason": "New stand guide repeated plain-table normative test definitions. Reference formatting and generated files were corrected; final check passed."},
            {"log": "resource-preflight/research-full-preflight.json", "status": "BLOCKED_RESOURCE",
             "reason": "Estimated required free storage 10197229809664 bytes exceeds observed free 11891138560 bytes; full campaign not started."},
        ],
    }
    (OUT / "verification.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"checks": len(records), "counts": counts, "runtimeFilesVerified": len(manifest["files"]),
                      "localImplementationStatus": result["localImplementationStatus"], "overallR1Status": "BLOCKED"}))


if __name__ == "__main__":
    main()
