"""Verify collected coursework evidence and report the separately reviewed gates."""

import argparse
import hashlib
import json
import re
import struct
import sys
from pathlib import Path
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[2]
COURSE = ROOT / "coursework"
EVIDENCE = COURSE / "evidence"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read(path):
    return json.loads(path.read_text())


def artifact(directory, name):
    path = (directory / name).resolve()
    require(
        not Path(name).is_absolute() and path.is_relative_to(ROOT) and path.is_file(),
        f"Invalid evidence path {name}",
    )
    return path


def digest(directory, name, expected):
    path = artifact(directory, name)
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == expected, f"Checksum mismatch {name}")
    return data


def validate_screens():
    plan = (ROOT / "appendices/F_COURSEWORK_EVIDENCE.md").read_text()
    planned = {
        row[0]: row[1]
        for row in re.findall(r"^\| (SC-\d{3}) \| [^\n]*? \| (\w+) \|$", plan, re.M)
    }
    recorded = {}
    figures = {}

    def register(
        identifier, directory, name, checksum, viewport, environment, manifest, full_page=False
    ):
        require(
            identifier in planned and identifier not in recorded,
            f"Unexpected screenshot {identifier}",
        )
        data = digest(directory, name, checksum)
        require(len(data) >= 24, f"Invalid PNG {identifier}")
        width, height = struct.unpack(">II", data[16:24])
        require(
            data[:16] == b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
            and width == viewport[0]
            and (height >= viewport[1] if full_page else height == viewport[1]),
            f"Screenshot dimensions {identifier}",
        )
        recorded[identifier] = environment
        figures[identifier] = (artifact(directory, name), checksum, manifest)

    local = read(EVIDENCE / "local-crud-screenshots.json")
    for shot in local["screenshots"]:
        register(
            shot["screenshotId"],
            EVIDENCE,
            shot["path"],
            shot["sha256"],
            shot["viewport"],
            "local-crud",
            EVIDENCE / "local-crud-screenshots.json",
            full_page=True,
        )
    workspace = COURSE / "screenshots/workspace-local"
    cloud = read(workspace / "manifest.json")
    for shot in cloud["captures"]:
        viewport = shot["viewport"]
        register(
            shot["id"],
            workspace,
            shot["file"],
            shot["sha256"],
            (viewport["width"], viewport["height"]),
            cloud["profile"],
            workspace / "manifest.json",
        )
    for manifest in sorted((COURSE / "screenshots/operator").glob("*/manifest.json")):
        series = read(manifest)
        for shot in series["captures"]:
            bounds = shot["viewport"]
            register(
                shot["id"],
                manifest.parent,
                shot["file"],
                shot["sha256"],
                (bounds["width"], bounds["height"]),
                series["environment"],
                manifest,
            )
    chain = read(EVIDENCE / "chain-screenshots.json")
    for shot in chain["captures"]:
        artifact(ROOT, shot["run"])
        register(
            shot["id"],
            ROOT,
            shot["path"],
            shot["sha256"],
            shot["pixelSize"],
            chain["environment"],
            EVIDENCE / "chain-screenshots.json",
        )
    optional = [k for k, state in planned.items() if state.startswith("OPTIONAL")]
    return figures, {
        "indexed": recorded,
        "withoutIndexedCapture": sorted(
            planned.keys() - recorded.keys() - set(optional)
        ),
        "optional": optional,
    }


def validate_documents(screens):
    report = read(COURSE / "report/evidence.json")
    for item in report["artifacts"]:
        digest(COURSE / "report", item["path"], item["sha256"])
    require(
        [f["number"] for f in report["figures"]]
        == list(range(1, report["layout"]["figures"] + 1)),
        "Figure index mismatch",
    )
    included = set()
    for figure in report["figures"]:
        digest(ROOT, figure["path"], figure["sha256"])
        if identifier := figure.get("screenshotId"):
            require(identifier not in included, f"Repeated guide screenshot {identifier}")
            require(
                screens.get(identifier) == (
                    artifact(ROOT, figure["path"]),
                    figure["sha256"],
                    artifact(ROOT, figure["captureManifest"]),
                ),
                f"Guide figure and capture differ for {identifier}",
            )
            included.add(identifier)
    require(included == screens.keys(), "Guide does not cover the indexed screenshots")
    for line in (COURSE / "uml/SHA256SUMS").read_text().splitlines():
        checksum, name = line.split(maxsplit=1)
        digest(COURSE / "uml", name, checksum)
    presentation = COURSE / "defense/BlobBus-defense-working.pptx"
    with ZipFile(presentation) as deck:
        require(deck.testzip() is None, "Slide archive corruption")
        slides = {
            int(x)
            for name in deck.namelist()
            for x in re.findall(r"^ppt/slides/slide(\d+)\.xml$", name)
        }
        notes = {
            int(x)
            for name in deck.namelist()
            for x in re.findall(r"^ppt/notesSlides/notesSlide(\d+)\.xml$", name)
        }
        require(slides and slides == notes, "Missing slides or speaker notes")
    return {
        "reportStatus": report["status"],
        "reportFigures": len(report["figures"]),
        "guideScreenshots": len(included),
        "slidesWithNotes": len(slides),
    }


def validate_current_documents():
    """Check the current delivery without replacing historical evidence checks."""
    manifest = read(EVIDENCE / "deliverables-product-2026-12-02.json")
    require(
        manifest["format"] == "blobbus-coursework-deliverables-v1",
        "Unknown current deliverables manifest",
    )
    indexed = manifest["artifacts"] + manifest["sourceFiles"]
    names = [item["path"] for item in indexed]
    require(len(names) == len(set(names)), "Duplicate current deliverable checksum path")
    required = {manifest["report"]["path"], manifest["presentation"]["path"]}
    require(
        len(required) == 2 and required <= {item["path"] for item in manifest["artifacts"]},
        "Current report and presentation must have artifact checksums",
    )
    for item in indexed:
        digest(ROOT, item["path"], item["sha256"])
    report = artifact(ROOT, manifest["report"]["path"])
    with ZipFile(report) as document:
        require(document.testzip() is None, "Current report archive corruption")
        require(
            {"word/document.xml", "word/styles.xml"}.issubset(document.namelist()),
            "Current report lacks its document or styles",
        )
    presentation = artifact(ROOT, manifest["presentation"]["path"])
    with ZipFile(presentation) as deck:
        require(deck.testzip() is None, "Current presentation archive corruption")
        slides = {
            int(x)
            for name in deck.namelist()
            for x in re.findall(r"^ppt/slides/slide(\d+)\.xml$", name)
        }
        notes = {
            int(x)
            for name in deck.namelist()
            for x in re.findall(r"^ppt/notesSlides/notesSlide(\d+)\.xml$", name)
        }
        require(
            len(slides) == manifest["presentation"]["slides"] and slides == notes,
            "Current presentation slide or speaker-note index mismatch",
        )
    return {
        "integrity": "VERIFIED",
        "runtimeCommit": manifest["runtimeCommit"],
        "report": manifest["report"],
        "presentation": manifest["presentation"],
        "checkedSourceFiles": len(manifest["sourceFiles"]),
        "readiness": manifest["readiness"],
    }


def check():
    metadata = read(EVIDENCE / "course-metadata.json")
    records = read(EVIDENCE / "gates.json")
    normative = set(
        re.findall(
            r"^\| (C\d+) \|",
            (ROOT / "docs/22_COURSEWORK_ALIGNMENT.md").read_text(),
            re.M,
        )
    )
    require(records.keys() == normative, "Incomplete gate register")
    for gate, row in records.items():
        for path in row["sources"]:
            artifact(ROOT, path)
        if row["status"] == "PASS":
            require(
                row.get("reviewer") and row.get("reviewedAt") and row.get("evidence"),
                f"Unreviewed gate {gate}",
            )
            for item in row["evidence"]:
                digest(ROOT, item["path"], item["sha256"])
        else:
            require(
                row["status"]
                in {"BLOCKED", "NOT_RUN", "FAIL"}
                and row.get("open"),
                f"Unexplained gate {gate}",
            )
    required = [
        "approvedTopic",
        "topicApprovalEvidence",
        "studentName",
        "group",
        "unit",
        "titleTemplate",
        "teacherForGroup",
        "defenseSlot",
        "reportUploadDeadline",
    ]
    missing = [field for field in required if not metadata.get(field)]
    require(
        not missing or records["C0"]["status"] != "PASS", "C0 lacks confirmed metadata"
    )
    require(
        not any(records[id]["status"] == "PASS" for id in ["C2", "C3", "C4"])
        or (metadata.get("releaseCommit") and metadata.get("buildDigest")),
        "Missing frozen release identity",
    )
    if records["C5"]["status"] == "PASS":
        require(
            all(
                metadata.get(k) not in {None, "NOT_DONE", "NOT_RUN", ""}
                for k in ["submission", "defense"]
            ),
            "C5 lacks external confirmation",
        )
    crud = read(EVIDENCE / "local-crud-acceptance.json")
    for record in crud:
        for item in record["artifacts"]:
            digest(EVIDENCE, item["path"], item["sha256"])
    figures, screens = validate_screens()
    if records["C2"]["status"] == "PASS":
        require(
            not screens["withoutIndexedCapture"],
            "Final user guide lacks required screenshot records",
        )
    return {
        "integrity": "VERIFIED",
        "submissionCandidate": all(
            records[id]["status"] == "PASS" for id in records if id != "C5"
        ),
        "gates": {
            id: {k: v for k, v in row.items() if k in {"status", "open"}}
            for id, row in records.items()
        },
        "missingConfirmedMetadata": missing,
        "screenshots": screens,
        "documents": validate_documents(figures),
        "currentDocuments": validate_current_documents(),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--integrity-only",
        action="store_true",
        help="Verify evidence without requiring submission readiness",
    )
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    try:
        result = check()
    except (ValueError, KeyError, OSError) as exc:
        sys.exit("Evidence verification failed: " + str(exc))
    if args.json:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        current = result["currentDocuments"]
        print("Current report:", current["report"]["path"])
        print("Current presentation:", current["presentation"]["path"])
        for gate, row in result["gates"].items():
            print(gate, row["status"], row.get("open", ""))
        shots = result["screenshots"]
        if not shots["withoutIndexedCapture"]:
            print(
                f"Verified index entries for {len(shots['indexed'])} required screenshots. The evidence register lists the conditions for each run."
            )
        else:
            print(
                f"Verified index entries for {len(shots['indexed'])} screenshots. The following required steps still need entries in the evidence register: {', '.join(shots['withoutIndexedCapture'])}."
            )
    sys.exit(0 if result["submissionCandidate"] or args.integrity_only else 2)
