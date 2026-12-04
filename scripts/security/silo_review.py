"""Retain the one known SILO finding and exact native artifacts for independent review."""
import argparse
import hashlib
from datetime import datetime, timezone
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
VEX = Path(__file__).with_name("silo-vex.json")
EVIDENCE = Path(__file__).with_name("silo-review.md")
RELEASE = "44e848fedf8cec3d8c0da4b1aa8422390a2b7a8b"
FIX_COMMITS = ["3252d5b7f349e0ea41987761e4487972ea977e15", "fd69c89d05d3205fb237c9603c638668f83c857a"]


def file_digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def exact_finding(report, blocking_only=False):
    expected = {"target": TARGET, "type": "gobinary", "purl": PURL, "VulnerabilityID": CVE, "PkgName": MODULE,
                "InstalledVersion": VERSION, "Severity": "HIGH", "Status": "affected"}
    findings = report.get("vulnerabilities", [])
    if blocking_only:
        # Keep unrelated nonblocking findings in the unmodified published report.
        findings = [row for row in findings if row.get("Severity") in ("HIGH", "CRITICAL")]
    return report.get("secrets") == [] and len(findings) == 1 and all(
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


def product_id(digest):
    return "pkg:oci/blobbus-minio@" + digest + "?repository_url=ghcr.io%2Fgaletaa%2Fblobbus-minio"


def approved():
    doc = json.loads(VEX.read_text())
    review = doc["x-blobbus-review"]
    if (doc["@context"] != "https://openvex.dev/ns/v0.2.0" or not doc["@id"]
            or not doc["author"].strip() or doc["version"] != 1
            or datetime.fromisoformat(doc["timestamp"].replace("Z", "+00:00")).astimezone(timezone.utc) > datetime.now(timezone.utc)
            or review["repository"] != REPO or review["vendorCommit"] != RELEASE or review["fixCommits"] != FIX_COMMITS
            or review["evidenceSha256"] != file_digest(EVIDENCE) or not re.fullmatch(r"[a-f0-9]{40}", review["sourceCommit"])
            or not re.fullmatch(r"[1-9][0-9]*", review["runId"]) or set(review["platforms"]) != set(PLATFORMS)):
        raise ValueError("SILO_REVIEW_INVALID")
    statement, = doc["statements"]
    if (statement["vulnerability"]["name"] != CVE or statement["status"] != "fixed"
            or not statement["status_notes"].strip()):
        raise ValueError("SILO_VEX_STATEMENT_INVALID")
    expected = []
    for platform in PLATFORMS:
        child = review["platforms"][platform]
        if (not all(re.fullmatch(DIGEST, child[field]) for field in ("manifestDigest", "configDigest"))
                or not all(re.fullmatch("[a-f0-9]{64}", child[field]) for field in ("retentionSha256", "archiveSha256"))):
            raise ValueError("SILO_REVIEW_DIGEST_INVALID")
        expected.append(product_id(child["manifestDigest"]))
    claimed = [product["@id"] for product in statement["products"] if product.get("subcomponents") == [{"@id": PURL}]]
    if (len(set(expected)) != 2 or len({child["configDigest"] for child in review["platforms"].values()}) != 2
            or len(statement["products"]) != 2 or sorted(claimed) != sorted(expected)):
        raise ValueError("SILO_VEX_PRODUCT_MISMATCH")
    return review


def reviewed_finding(findings, config, platform, target, local):
    if not exact_finding(findings, blocking_only=True) or not VEX.exists():
        return None
    review = approved()
    child = review["platforms"][platform]
    if child["configDigest"] != config:
        return None
    if local:
        if target != config:
            return None
    else:
        import publication
        index_digest = review.get("indexDigest", "")
        if not re.fullmatch(DIGEST, index_digest) or target != REPO + "@" + index_digest:
            return None
        _, idx = publication.manifest(target)
        if len(idx["manifests"]) != 2 or any(
                publication.child_digest(idx, p) != review["platforms"][p]["manifestDigest"] for p in PLATFORMS):
            raise ValueError("REVIEWED_INDEX_CHILDREN_MISMATCH")
        reference = REPO + "@" + child["manifestDigest"]
        if publication.manifest(reference)[1]["config"]["digest"] != config:
            raise ValueError("REVIEWED_CHILD_CONFIG_MISMATCH")
    return {"vulnerability": CVE, "purl": PURL, "manifestDigest": child["manifestDigest"],
            "configDigest": config, "platform": platform, "vexSha256": file_digest(VEX),
            "evidenceSha256": review["evidenceSha256"]}


def verify_retained(directory, platform):
    review = approved()
    child = review["platforms"][platform]
    receipt_path = directory / "retention.json"
    if file_digest(receipt_path) != child["retentionSha256"]:
        raise ValueError("RETAINED_RECEIPT_MISMATCH")
    retained = json.loads(receipt_path.read_text())
    if (retained["state"] != "AWAITING_INDEPENDENT_REVIEW" or retained["sourceCommit"] != review["sourceCommit"]
            or retained["runId"] != review["runId"] or retained["platform"] != platform
            or any(retained[key] != child[key] for key in ("configDigest", "manifestDigest", "archiveSha256"))):
        raise ValueError("RETAINED_REVIEW_MISMATCH")
    expected = {"candidate.json", "sbom.cdx.json", "result.json", "source-pins.json", "image.tar"}
    if (set(retained["files"]) != expected or retained["files"]["image.tar"] != child["archiveSha256"]
            or any(file_digest(directory / name) != checksum for name, checksum in retained["files"].items())):
        raise ValueError("RETAINED_CONTENT_MISMATCH")
    identity = image_identity(directory / "image.tar", platform, review["sourceCommit"])
    if any(child[key] != digest for key, digest in identity.items()):
        raise ValueError("RETAINED_IMAGE_MISMATCH")

def draft(args):
    """Render the reviewer's decision from the retained receipts after their independent audit."""
    if not args.author or not args.status_notes or not args.timestamp:
        raise ValueError("REVIEWER_AUTHOR_TIMESTAMP_AND_FINDINGS_REQUIRED")
    receipt_hashes = {}
    revisions = set()
    products = []
    for platform in PLATFORMS:
        receipt = args.directory / ("silo-" + platform.split("/")[1] + "-review") / "retention.json"
        retained = json.loads(receipt.read_text())
        if retained["state"] != "AWAITING_INDEPENDENT_REVIEW" or retained["platform"] != platform:
            raise ValueError("UNEXPECTED_RECEIPT")
        revisions.add((retained["sourceCommit"], retained["runId"]))
        child = {key: retained[key] for key in ("configDigest", "manifestDigest", "archiveSha256")}
        child["retentionSha256"] = file_digest(receipt)
        receipt_hashes[platform] = child
        products.append({"@id": product_id(child["manifestDigest"]), "subcomponents": [{"@id": PURL}]})
    if len(revisions) != 1:
        raise ValueError("MIXED_PREPARATION_REVISION")
    (commit, run), = revisions
    evidence = file_digest(EVIDENCE)
    doc = {"@context": "https://openvex.dev/ns/v0.2.0", "@id": "urn:sha256:" + evidence, "version": 1,
           "author": args.author, "timestamp": args.timestamp,
           "statements": [{"vulnerability": {"@id": "https://www.cve.org/CVERecord?id=" + CVE, "name": CVE},
                           "products": products, "status": "fixed", "status_notes": args.status_notes}],
           "x-blobbus-review": {"repository": REPO, "vendorCommit": RELEASE, "fixCommits": FIX_COMMITS,
                                "runId": run, "sourceCommit": commit, "evidenceSha256": evidence,
                                "platforms": receipt_hashes}}
    print(json.dumps(doc, indent=2))

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("capture", "approved", "restore", "draft"), nargs="?", default="capture")
    parser.add_argument("--directory", type=Path)
    parser.add_argument("--platform", choices=PLATFORMS)
    parser.add_argument("--commit")
    parser.add_argument("--run-id")
    parser.add_argument("--author")
    parser.add_argument("--timestamp")
    parser.add_argument("--status-notes")
    args = parser.parse_args()
    if args.operation == "draft":
        draft(args)
        return
    if not args.platform:
        parser.error("--platform is required")
    if args.operation == "approved":
        review = approved()
        child = review["platforms"][args.platform]
        for key in ("sourceCommit", "runId"):
            print(f"{key}={review[key]}")
        for key in ("configDigest", "manifestDigest"):
            print(f"{key}={child[key]}")
        return
    if args.operation == "restore":
        verify_retained(args.directory, args.platform)
        return
    if not re.fullmatch("[0-9a-f]{40}", args.commit or "") or not re.fullmatch("[1-9][0-9]*", args.run_id or ""):
        raise ValueError("INVALID_PREPARATION_REVISION")
    capture(args)


if __name__ == "__main__":
    main()
