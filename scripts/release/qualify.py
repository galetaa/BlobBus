"""Exercise the CLI on disposable copies of a real built candidate."""
import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from bundle import BENCHMARK_INPUTS, ROOT, file_index, read, require, save, sha


def qualify(original, pin):
    checks = []
    def run(base, pin, integrity, expected):
        result = subprocess.run([sys.executable, "-B", ROOT / "scripts/release/verify.py", "--bundle", base,
                                 "--sha256", pin, *(["--integrity-only"] if integrity else [])],
                                capture_output=True, check=False)
        outcome = json.loads(result.stdout)
        require((result.returncode, outcome["state"]) == expected, "unexpected verification result")
        return outcome

    run(original, pin, True, (0, "INTEGRITY_VERIFIED"))
    checks.append("pinned original")
    run(original, pin, False, (6, "BLOCKED"))
    checks.append("incomplete release decision")
    run(original, "0" * 64, True, (1, "INVALID"))
    checks.append("wrong manifest pin")
    with tempfile.TemporaryDirectory() as temp:
        base = Path(temp) / "candidate"
        shutil.copytree(original, base)
        manifest = base / "release.json"
        def change(name, edit, reason, dependencies=()):
            path = base / name
            prior = {p: p.read_bytes() for p in [path, *(base / dep for dep in dependencies)]}
            orig = manifest.read_bytes()
            try:
                edit(path)
                state = read(manifest)
                state["files"] = file_index(base, ["release.json"])
                save(manifest, state)
                outcome = run(base, sha(manifest), True, (1, "INVALID"))
                require(reason in outcome["reason"], "unexpected rejection reason")
                checks.append(name)
            finally:
                for changed, data in prior.items():
                    changed.write_bytes(data)
                manifest.write_bytes(orig)
        change("source/package.json", lambda p: p.write_bytes(p.read_bytes() + b" "), "differs from Git")
        if (base / "source" / BENCHMARK_INPUTS).is_file():
            change("source/infra/evidence/benchmark-core/verification.json", Path.unlink, "source file set differs from Git")
        change("build/apps/reader/dist/cli.js", lambda p: p.write_bytes(p.read_bytes() + b" "), "build digest mismatch")
        change("configuration/profile.json", lambda p: p.write_bytes(p.read_bytes() + b" "), "config member mismatch")
        change("inventory/third-party-notices.txt", lambda p: p.write_bytes(b"empty"), "inventory checksum mismatch")
        def replace_source_pin(path):
            art = read(path)
            art["metadata"]["sources"]["src/BlobBusRegistry.sol"]["keccak256"] = "0x" + "00" * 32
            save(path, art)
        change("build/contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json", replace_source_pin, "check-contract-sources")
        def omit_dependency(path):
            bom = read(path)
            parent = next(p for p in bom["dependencies"] if p["ref"] == "workspace:apps/publisher")
            parent["dependsOn"].remove("workspace:packages/db")
            save(path, bom)
            summary_path = base / "inventory/inventory.json"
            summary = read(summary_path)
            summary["sha256"]["bom.cdx.json"] = sha(path)
            save(summary_path, summary)
        change("inventory/bom.cdx.json", omit_dependency, "check-inventory", ["inventory/inventory.json"])
        def reorder(path):
            data = read(path)
            data["stores"]["reader"].reverse()
            save(path, data)
        change("migrations.json", reorder, "migration ledger differs")
        (base / "foreign-link").symlink_to(manifest)
        run(base, pin, True, (1, "INVALID"))
        checks.append("linked file")
    return checks


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    args = parser.parse_args()
    print(json.dumps({"checks": qualify(args.bundle, args.sha256)}, indent=2))
