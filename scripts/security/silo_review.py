"""Retain the one known SILO finding and exact native artifacts for independent review."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import tarfile

MODULE = "github.com/minio/minio"
VERSION = "v0.0.0-20261112032852-44e848fedf8c"
PURL = f"pkg:golang/{MODULE}@{VERSION}"
CVE = "CVE-2026-39414"
TARGET = "usr/local/bin/silo"
REPO = "ghcr.io/galetaa/blobbus-minio"
DIGEST = r"sha256:[0-9a-f]{64}"
PLATFORMS = ("linux/amd64", "linux/arm64")


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def exact_finding(report):
    expected = {"target": TARGET, "type": "gobinary", "purl": PURL, "VulnerabilityID": CVE, "PkgName": MODULE,
                "InstalledVersion": VERSION, "Severity": "HIGH", "Status": "affected"}
    findings = report.get("vulnerabilities", [])
    return not report.get("secrets") and len(findings) == 1 and all(
        findings[0].get(key) == value for key, value in expected.items())


def image_identity(path, platform, commit):
    # Read regular members by content digest. No image paths are extracted to the host.
    with tarfile.open(path) as archive:
        def read(name):
            info = archive.getmember(name)
            if not info.isfile() or not 0 < info.size <= 16_000_000:
                raise ValueError("INVALID_OCI_METADATA")
            return archive.extractfile(info).read()
        def blob(digest):
            if not re.fullmatch(DIGEST, digest):
                raise ValueError("INVALID_OCI_DIGEST")
            data = read("blobs/sha256/" + digest[7:])
            if hashlib.sha256(data).hexdigest() != digest[7:]:
                raise ValueError("OCI_DIGEST_MISMATCH")
            return json.loads(data)
        descriptor, = json.loads(read("index.json"))["manifests"]
        child = blob(descriptor["digest"])
        config_digest = child["config"]["digest"]
        config = blob(config_digest)
        if (config["os"] + "/" + config["architecture"] != platform or
                config["config"]["Labels"]["org.opencontainers.image.revision"] != commit):
            raise ValueError("RETAINED_IMAGE_METADATA_MISMATCH")
        return {"configDigest": config_digest, "manifestDigest": descriptor["digest"]}


def capture(args):
    directory = args.directory
    image = image_identity(directory / "image.tar", args.platform, args.commit)
    result = json.loads((directory / "result.json").read_text())
    check, = result["checks"]
    if not (result["scope"] == "candidate" and result["state"] == "FAILED" and result["sourcesAndDatabaseUnchanged"]
            and check["state"] == "FAILED" and check["target"] == check["imageConfigDigest"] == image["configDigest"]
            and check["platform"] == args.platform and check["blockingVulnerabilities"] == 1
            and check["rawBlockingVulnerabilities"] == 1 and check["justifiedVulnerabilities"] == 0
            and check["secretFindings"] == 0 and check["packages"] > 0):
        raise ValueError("EXACT_FAILED_CANDIDATE_REQUIRED")
    findings = json.loads((directory / "candidate.json").read_text())
    if not exact_finding(findings):
        raise ValueError("UNEXPECTED_CANDIDATE_FINDINGS")
    digests = {name: file_digest(directory / name) for name in
               ("candidate.json", "sbom.cdx.json", "result.json", "source-pins.json", "image.tar")}
    if (digests["candidate.json"], digests["sbom.cdx.json"], digests["source-pins.json"]) != (
            check["sha256"], check["sbomSha256"], result["sourcePinsSha256"]):
        raise ValueError("REVIEW_EVIDENCE_MISMATCH")
    receipt = {"state": "AWAITING_INDEPENDENT_REVIEW", "sourceCommit": args.commit, "platform": args.platform,
               "runId": args.run_id, "archiveSha256": digests["image.tar"], "files": digests, **image}
    (directory / "retention.json").write_text(json.dumps(receipt, indent=2) + "\n")
    print(json.dumps({key: value for key, value in receipt.items() if key != "files"}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--platform", choices=PLATFORMS, required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--run-id", required=True)
    args = parser.parse_args()
    if not re.fullmatch("[0-9a-f]{40}", args.commit) or not re.fullmatch("[1-9][0-9]*", args.run_id):
        raise ValueError("INVALID_PREPARATION_REVISION")
    capture(args)


if __name__ == "__main__":
    main()
