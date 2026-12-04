"""Bind a publication to the immutable manifests and SBOMs qualified by this run."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

DIGEST = r"sha256:[0-9a-f]{64}"
PLATFORMS = ("linux/amd64", "linux/arm64")


def docker(*args):
    return subprocess.check_output(["docker", *args])


def hash_bytes(contents):
    return "sha256:" + hashlib.sha256(contents).hexdigest()


def manifest(reference):
    data = docker("buildx", "imagetools", "inspect", "--raw", reference)
    digest = hash_bytes(data)
    if "@" in reference and reference.rsplit("@", 1)[1] != digest:
        raise ValueError("REGISTRY_MANIFEST_DIGEST_MISMATCH")
    return digest, json.loads(data)


def child_digest(index, platform):
    os, arch = platform.split("/")
    matches = [item["digest"] for item in index["manifests"] if
               (item.get("platform", {}).get("os"), item.get("platform", {}).get("architecture")) == (os, arch)]
    if len(matches) != 1 or not re.fullmatch(DIGEST, matches[0]):
        raise ValueError("EXPECTED_ONE_PLATFORM_MANIFEST")
    return matches[0]


def validate_evidence(directory, platform, config):
    result = json.loads((directory / "result.json").read_text())
    check, = result["checks"]
    if (result["scope"], result["state"], check["state"], check["target"], check["platform"]) != (
            "candidate", "PASSED", "PASSED", config, platform):
        raise ValueError("CANDIDATE_QUALIFICATION_MISMATCH")
    sbom_hash = hash_bytes((directory / "sbom.cdx.json").read_bytes()).split(":")[1]
    if check["sbomSha256"] != sbom_hash:
        raise ValueError("QUALIFIED_SBOM_MISMATCH")
    return sbom_hash


def record(args):
    config = args.config
    if not re.fullmatch(DIGEST, config):
        raise ValueError("IMAGE_CONFIG_DIGEST_REQUIRED")
    sbom_hash = validate_evidence(args.directory, args.platform, config)
    digest, document = manifest(args.tag)
    if "manifests" in document:
        digest = child_digest(document, args.platform)
    reference = args.repo + "@" + digest
    if manifest(reference)[1]["config"]["digest"] != config:
        raise ValueError("PUBLISHED_CONFIG_MISMATCH")
    docker("pull", "--platform", args.platform, reference)
    image, = json.loads(docker("image", "inspect", reference))
    if (image["Id"], image["Os"] + "/" + image["Architecture"],
        image["Config"]["Labels"]["org.opencontainers.image.revision"]) != (config, args.platform, args.commit):
        raise ValueError("PULLED_IMAGE_MISMATCH")
    return {"image": reference, "tag": args.tag, "configDigest": config, "sourceCommit": args.commit,
            "platform": args.platform, "sbomSha256": sbom_hash}


def publish_index(args):
    children = {}
    if args.component == "minio":
        import silo_review
        review = silo_review.approved()
        if (args.repo, args.commit) != (silo_review.REPO, review["sourceCommit"]):
            raise ValueError("SILO_PUBLICATION_REVISION_MISMATCH")
    for platform in PLATFORMS:
        arch = platform.split("/")[1]
        directory = args.directory / (args.component + "-linux-" + arch + "-qualification")
        publication = json.loads((directory / "publication.json").read_text())
        config = publication["configDigest"]
        ref = publication["image"]
        if not (re.fullmatch(re.escape(args.repo) + "@" + DIGEST, ref)
                and re.fullmatch(DIGEST, config) and publication["sourceCommit"] == args.commit
                and publication["platform"] == platform):
            raise ValueError("PUBLICATION_MISMATCH")
        sbom_hash = validate_evidence(directory, platform, config)
        if publication["sbomSha256"] != sbom_hash or manifest(ref)[1]["config"]["digest"] != config:
            raise ValueError("QUALIFIED_PLATFORM_DIGEST_MISMATCH")
        if args.component == "minio":
            approved_child = review["platforms"][platform]
            if config != approved_child["configDigest"] or ref != args.repo + "@" + approved_child["manifestDigest"]:
                raise ValueError("SILO_PUBLICATION_CHILD_MISMATCH")
        children[platform] = publication
    docker("buildx", "imagetools", "create", "--tag", args.tag, *(child["image"] for child in children.values()))
    digest, index = manifest(args.tag)
    ref = args.repo + "@" + digest
    if len(index["manifests"]) != len(children) or any(
            args.repo + "@" + child_digest(index, platform) != child["image"] for platform, child in children.items()):
        raise ValueError("INDEX_CHILDREN_MISMATCH")
    manifest(ref)
    return {"image": ref, "tag": args.tag, "sourceCommit": args.commit, "platforms": children}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("record", "index"))
    parser.add_argument("--repo", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--commit", required=True)
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--platform", choices=PLATFORMS)
    parser.add_argument("--config")
    parser.add_argument("--component", choices=("postgres", "minio"))
    args = parser.parse_args()
    if not args.tag.startswith(args.repo + ":") or not re.fullmatch("[0-9a-f]{40}", args.commit):
        raise ValueError("INVALID_PUBLICATION_INPUT")
    result = record(args) if args.operation == "record" else publish_index(args)
    args.output.write_text(json.dumps(result, indent=2) + "\n")
    print(result["image"])


if __name__ == "__main__":
    main()
