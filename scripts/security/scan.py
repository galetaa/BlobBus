"""Fail-closed dependency, secret and pinned-image scans with immutable DB provenance.

Only redacted findings are published. Matched secret bytes never enter reports,
CI artifacts or stdout. A missing tool/database/image is BLOCKED, not PASSED.
"""
import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from scanner_lock import LOCK, native_scanner
import silo_review

ROOT = Path(__file__).resolve().parents[2]
SKIP = ["**/node_modules", "**/.git", "**/dist", "**/.next", "**/__pycache__"]


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def image_inventory():
    files = [ROOT / "infra/compose/compose.yaml", ROOT / "infra/compose/compose.macos.yaml", ROOT / "infra/m0/devnet.yaml"]
    result = set()
    for file in files:
        for image in re.findall(r"^\s*(?:image|el_image|cl_image):\s*([^\s#]+)", file.read_text(), re.M):
            if not re.fullmatch(r"[A-Za-z0-9_./:-]+@sha256:[a-f0-9]{64}", image):
                raise ValueError("UNPINNED_CONTAINER_IMAGE")
            result.add((image, "linux/amd64"))
            # The newly qualified GHCR Compose indexes cover the native Apple Silicon
            # installation as well. Historical image qualification and M0 run on amd64.
            if file.parent.name == "compose" and image.startswith("ghcr.io/"):
                result.add((image, "linux/arm64"))
    if not result:
        raise ValueError("EMPTY_CONTAINER_INVENTORY")
    return sorted(result)


def sanitize(report):
    rows, secrets, packages = [], [], 0
    for result in report.get("Results", []):
        target = str(result.get("Target", ""))[:1024]
        packages += len(result.get("Packages", []))
        for issue in result.get("Vulnerabilities", []):
            rows.append({"target": target, "type": result.get("Type"), "purl": issue.get("PkgIdentifier", {}).get("PURL"),
                         **{key: issue.get(key) for key in (
                "VulnerabilityID", "PkgName", "InstalledVersion", "FixedVersion", "Severity", "PrimaryURL", "Status")}})
        for issue in result.get("Secrets", []):
            # No Match, Code, Content, title or line text is copied. The byte hash
            # supports a precise investigation without reproducing credentials.
            secrets.append({"target": target, "rule": issue.get("RuleID"), "severity": issue.get("Severity"),
                            "startLine": issue.get("StartLine"), "endLine": issue.get("EndLine")})
    return {"packages": packages, "vulnerabilities": rows, "secrets": secrets}


def source_pins():
    names = subprocess.check_output(["git", "ls-files", "-z", "--cached", "--others", "--exclude-standard"], cwd=ROOT).split(b"\0")
    rows = []
    for raw in sorted(set(names)):
        if not raw:
            continue
        name = os.fsdecode(raw)
        if any(part in ("node_modules", ".git", "dist", ".next", "__pycache__") for part in Path(name).parts):
            continue
        file = ROOT / name
        if file.is_file() and not file.is_symlink():
            rows.append({"path": name, "sha256": digest(file)})
    return rows


def execute(command, log, timeout):
    with log.open("wb") as output:
        try:
            return subprocess.run(command, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT, timeout=timeout,
                                  env={**os.environ, "NO_COLOR": "1"}).returncode
        except subprocess.TimeoutExpired:
            return 124


def prepare_database(common, path, version, download_flag, refresh, private, error_prefix):
    metadata_file = path.parent / "metadata.json"
    if refresh or not (metadata_file.is_file() and path.is_file()):
        if execute(common + ["image", download_flag], private / (path.name + ".log"), 600):
            raise ValueError(error_prefix + "_UNAVAILABLE")
    metadata = json.loads(metadata_file.read_text())
    updated = datetime.fromisoformat(metadata["UpdatedAt"].replace("Z", "+00:00"))
    now = datetime.now(timezone.utc)
    age = (now - updated).total_seconds()
    # The Java artifact index has its own update cadence (including weekends).
    expired = (now >= datetime.fromisoformat(metadata["NextUpdate"].replace("Z", "+00:00"))
               if version == 1 else age > LOCK["databaseMaximumAgeHours"] * 3600)
    if metadata.get("Version") != version or age < -60 or expired:
        raise ValueError(error_prefix + "_STALE")
    return {"metadata": metadata, "sha256": digest(path)}


def scan(trivy, cache, output, scope, refresh, candidate=None, reviewed_silo=False):
    output.mkdir(parents=True, exist_ok=False, mode=0o700)
    now = datetime.now(timezone.utc)
    result = {"format": "blobbus-security-scan-v1", "startedAt": now.isoformat(), "scope": scope,
              "state": "BLOCKED", "checks": []}
    try:
        scanner = native_scanner()
        result["scanner"] = scanner
        if reviewed_silo and scope != "candidate":
            raise ValueError("INVALID_REVIEWED_CANDIDATE_SCOPE")
        if scope == "candidate":
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", candidate or ""):
                raise ValueError("LOCAL_IMAGE_ID_REQUIRED")
            if reviewed_silo and candidate != silo_review.approved()["platforms"][scanner["scannerPlatform"]]["configDigest"]:
                raise ValueError("REVIEWED_CANDIDATE_ID_MISMATCH")
        elif candidate is not None or scope not in ("source", "images", "all"):
            raise ValueError("INVALID_SCAN_SCOPE")
        if digest(trivy) != scanner["binarySha256"]:
            raise ValueError("SCANNER_BINARY_CHECKSUM_MISMATCH")
        with tempfile.TemporaryDirectory(prefix="bb-security-") as temporary:
            private = Path(temporary)
            common = [str(trivy), "--cache-dir", str(cache), "--disable-telemetry", "--no-progress", "--config", ""]
            database_files = {"database": cache / "db/trivy.db"}
            result["database"] = prepare_database(common, database_files["database"], 2,
                "--download-db-only", refresh, private, "VULNERABILITY_DATABASE")
            if scope in ("images", "all", "candidate"):
                database_files["javaDatabase"] = cache / "java-db/trivy-java.db"
                result["javaDatabase"] = prepare_database(common, database_files["javaDatabase"], 1,
                    "--download-java-db-only", refresh, private, "JAVA_DATABASE")
            pins = source_pins()
            (output / "source-pins.json").write_text(json.dumps(pins, indent=2) + "\n")
            result["sourcePinsSha256"] = digest(output / "source-pins.json")
            specs = [("source", "fs", ".", None)] if scope in ("source", "all") else []
            if scope in ("images", "all"):
                specs += [("image-" + str(i + 1), "image", image, platform) for i, (image, platform) in enumerate(image_inventory())]
            if scope == "candidate":
                specs.append(("candidate", "image", candidate, scanner["scannerPlatform"]))
            for name, mode, target, platform in specs:
                report, logfile = private / (name + ".json"), private / (name + ".log")
                command = common + [mode, "--skip-db-update", "--skip-java-db-update", "--offline-scan", "--scanners", "vuln,secret",
                    "--ignorefile", "", "--secret-config", "", "--format", "json", "--output", str(report)]
                if mode == "fs":
                    command += ["--include-dev-deps"]
                    for directory in SKIP:
                        command += ["--skip-dirs", directory]
                else:
                    command += ["--image-src", "docker" if scope == "candidate" else "remote",
                                "--list-all-pkgs", "--platform", platform]
                code = execute(command + [target], logfile, 600)
                check = {"name": name, "target": target, "state": "BLOCKED", "exitCode": code}
                if platform:
                    check["platform"] = platform
                if code == 0 and report.is_file():
                    raw = json.loads(report.read_text())
                    safe = sanitize(raw)
                    blocking = [row for row in safe["vulnerabilities"] if row["Severity"] in LOCK["blockingSeverities"]]
                    check.update(state="FAILED" if blocking or safe["secrets"] else "PASSED",
                                 rawBlockingVulnerabilities=len(blocking), justifiedVulnerabilities=0,
                                 blockingVulnerabilities=len(blocking), secretFindings=len(safe["secrets"]), packages=safe["packages"],
                                 severities=dict(Counter(row["Severity"] for row in safe["vulnerabilities"])))
                    published = output / (name + ".json")
                    published.write_text(json.dumps(safe, indent=2) + "\n")
                    check.update(report=published.name, sha256=digest(published))
                    if mode == "image" and not safe["packages"]:
                        check.update(state="BLOCKED", reason="EMPTY_PACKAGE_INVENTORY")
                    if mode == "image":
                        metadata = raw.get("Metadata", {})
                        config_digest = metadata.get("ImageID", "")
                        if re.fullmatch(r"sha256:[0-9a-f]{64}", config_digest):
                            check["imageConfigDigest"] = config_digest
                        else:
                            check.update(state="BLOCKED", reason="IMAGE_CONFIG_DIGEST_MISSING")
                        config = metadata.get("ImageConfig", {})
                        if (config.get("os"), config.get("architecture")) != tuple(platform.split("/")):
                            check.update(state="BLOCKED", reason="IMAGE_PLATFORM_MISMATCH")
                    if scope == "candidate" and raw.get("Metadata", {}).get("ImageID") != candidate:
                        check.update(state="BLOCKED", reason="IMAGE_ID_MISMATCH")
                    remote_silo = mode == "image" and scope in ("all", "images") and target.startswith(silo_review.REPO + "@")
                    if check["state"] == "FAILED" and len(blocking) == 1 and not safe["secrets"] and (reviewed_silo or remote_silo):
                        decision = silo_review.reviewed_finding(safe, config_digest, platform, target, reviewed_silo)
                        if decision:
                            check.update(state="PASSED", justifiedVulnerabilities=1, blockingVulnerabilities=0,
                                         reviewedDecision=decision)
                    # A validated scan with only vulnerability findings can be retained
                    # for review. Generating its SBOM does not clear the failed gate.
                    if scope == "candidate" and check["state"] in ("PASSED", "FAILED") and not safe["secrets"]:
                        sbom = private / "sbom.cdx.json"
                        code = execute([str(trivy), "convert", "--format", "cyclonedx", "--output",
                                                 str(sbom), str(report)], logfile, 120)
                        if code or not json.loads(sbom.read_text()).get("components"):
                            check.update(state="BLOCKED", reason="SBOM_UNAVAILABLE")
                        else:
                            (output / sbom.name).write_bytes(sbom.read_bytes())
                            check["sbomSha256"] = digest(sbom)
                else:
                    check["reason"] = "SCAN_TARGET_UNAVAILABLE" if code else "SCANNER_REPORT_MISSING"
                result["checks"].append(check)
                print(name + ": " + check["state"], flush=True)
            unchanged = source_pins() == pins and all(
                digest(path) == result[key]["sha256"] for key, path in database_files.items())
            result["sourcesAndDatabaseUnchanged"] = unchanged
            if not unchanged:
                result["reason"] = "SCAN_INPUT_CHANGED"
            elif any(row["state"] == "BLOCKED" for row in result["checks"]):
                result["reason"] = "INCOMPLETE_SCAN_COVERAGE"
            elif any(row["state"] == "FAILED" for row in result["checks"]):
                result["state"] = "FAILED"
            else:
                result["state"] = "PASSED"
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        message = str(error)
        result["reason"] = message if re.fullmatch("[A-Z_]{1,80}", message) else "SCAN_PREREQUISITE_FAILED"
    result["finishedAt"] = datetime.now(timezone.utc).isoformat()
    (output / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps({"state": result["state"], "result": str(output / "result.json")}))
    return 0 if result["state"] == "PASSED" else 1 if result["state"] == "FAILED" else 2


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--trivy", type=Path, required=True)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--scope", choices=("source", "images", "all", "candidate"), default="all")
    parser.add_argument("--local-image-id", help="Immutable Docker config digest for a candidate scan")
    parser.add_argument("--refresh-database", action="store_true")
    parser.add_argument("--reviewed-silo-candidate", action="store_true", help="Apply the committed exact SILO decision to its retained candidate")
    args = parser.parse_args()
    # Keep private/intermediate reports outside the source tree being scanned.
    if args.output.resolve().is_relative_to(ROOT):
        raise ValueError("SCAN_OUTPUT_MUST_BE_OUTSIDE_CHECKOUT")
    return scan(args.trivy.resolve(), args.cache.resolve(), args.output.resolve(), args.scope, args.refresh_database,
                args.local_image_id, args.reviewed_silo_candidate)


if __name__ == "__main__":
    raise SystemExit(main())
