"""Run the installed applications and Registry on a disposable private Electra."""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from bundle import ROOT, read, require, save, sha, trusted_node
from verify import verify_candidate


def verify_install(runtime, files):
    count = 0
    for name, expected in files.items():
        group, _, path = name.partition("/")
        if group in ("source", "build"):
            require(sha(runtime / path) == expected, "installed file differs: " + path)
            count += 1
    return count


def portable_profile(run_dir):
    with tempfile.TemporaryDirectory() as tmp:
        snapshot = json.loads(trusted_node("packages/ops/src/config-snapshot-cli.ts", "create",
                              "--config", run_dir / "release-profile.json", "--output", tmp))
        # original.json in the private snapshot has run-local paths. profile.json
        # uses relative references, including placeholders for endpoint secrets.
        source = Path(snapshot["path"])
        dest = run_dir / "profile"
        dest.mkdir()
        for entry in read(source / "manifest.json")["files"]:
            if entry != "original.json":
                target = dest / entry
                target.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(source / entry, target)


def application_report(run_dir, candidate, count):
    data = read(run_dir / "application.json")
    publication = data["publication"]
    def pick(obj, keys):
        return {key: obj[key] for key in keys.split()}
    occurrence = publication["occurrence"]
    reader = publication["readerEvidence"]
    settlement = publication["settlement"]
    report = {**pick(data, "chainId genesisHash registry deploymentTx services contextIdsPreserved ownerSessionPreserved draftPreserved"),
              "sourceReportSha256": sha(run_dir / "application.json"), "candidateCommit": candidate["commit"],
              "sourceManifestSha256": candidate["sha256"], "buildSha256": candidate["buildSha256"],
              "checkedInstalledFiles": count, **pick(publication, "eventId outboxState"),
              "admission": pick(publication["admission"], "state accepted_at deadline_at policy_version signature_bytes crypto_result"),
              "occurrence": {**pick(occurrence, "recordIndex transport transactionHash blockHash blockNumber logIndex chainState availability publisher observedAt finalizedAt"),
                             "finalityAnchor": pick(occurrence["finalityAnchor"], "blockHash blockNumber sourceId")},
              "consumer": pick(publication["consumer"], "eventId localCommitId localCursor jobState ackState remoteCursor"),
              "settlement": pick(settlement, "eventId transactionHash familyId state resolution executionWei blobWei finalizedWei reservedWei"),
              "reader": pick(reader, "batchStatus batchHash announcedVersionedHash"),
              "screenshotSha256": publication["browser"]["screenshot"]["sha256"]}
    require(report["screenshotSha256"] == sha(run_dir / "admission-receipt.png"), "admission screenshot differs")
    return report


def run(base, pin, offline):
    candidate = verify_candidate(base, pin)
    manifest = read(base / "release.json")
    require(sha(base / "release.json") == pin, "original manifest changed")
    env = {**os.environ, "CI": "true", "NEXT_TELEMETRY_DISABLED": "1"}
    store = Path(subprocess.check_output(["pnpm", "store", "path"], cwd=ROOT, text=True).strip()).parent
    with tempfile.TemporaryDirectory(prefix="bb-installed-electra-") as tmp:
        runtime = Path(tmp)
        shutil.copytree(base / "source", runtime, dirs_exist_ok=True)
        shutil.copytree(base / "build", runtime, dirs_exist_ok=True)
        subprocess.run(["pnpm", "install", "--frozen-lockfile", "--store-dir", store,
                        *(["--offline"] if offline else [])], cwd=runtime, env=env, stdout=sys.stderr, check=True)
        count = verify_install(runtime, manifest["files"])
        result = subprocess.run(["bash", "infra/m0/run.sh", "--applications"], cwd=ROOT,
                                env={**env, "BB_TEST_INSTALLED_ROOT": str(runtime)},
                                check=True, stdout=subprocess.PIPE, text=True)
        require(verify_install(runtime, manifest["files"]) == count, "installed file count changed")
        paths = [Path(line.removeprefix("Evidence: ")) for line in result.stdout.splitlines()
                 if line.startswith("Evidence: ")]
        require(len(paths) == 1 and paths[0].is_file(), "missing network result")
        run_dir = paths[0].parent
        portable_profile(run_dir)
        public = run_dir / "installed-application.json"
        save(public, application_report(run_dir, candidate, count))
        before_finality = read(run_dir / "application.json")["publication"].get("beforeFinality")
        if before_finality:
            save(run_dir / "before-finality.json", before_finality)
        replay = json.loads(trusted_node("apps/reader/test/replay-installed-publication.mjs",
                            run_dir / "profile", run_dir / "publication.json.gz", public))
        save(run_dir / "publication-replay.json", replay)
        return {"state": "PASSED", "commit": candidate["commit"], "sourceManifestSha256": pin,
                "buildSha256": candidate["buildSha256"], "checkedInstalledFiles": count,
                "privateRunDirectory": str(paths[0].parent)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args(sys.argv[2:] if sys.argv[1:2] == ["--"] else None)
    try:
        print(json.dumps(run(args.bundle.resolve(), args.sha256, args.offline)))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
