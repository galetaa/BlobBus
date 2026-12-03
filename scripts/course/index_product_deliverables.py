"""Index the visually reviewed product report, slides, speech, and demo guide."""

import hashlib
import json
from pathlib import Path
from zipfile import ZipFile

import fitz


ROOT = Path(__file__).resolve().parents[2]
REPORT = ROOT / "coursework/report/product-2026-12-02"
DEFENSE = ROOT / "coursework/defense/product-2026-12-02"
OUT = ROOT / "coursework/evidence/deliverables-product-2026-12-02.json"


def read(path):
    return json.loads(path.read_text())


def item(path):
    return {
        "path": path.relative_to(ROOT).as_posix(),
        "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        "bytes": path.stat().st_size,
    }


def main():
    previous = read(ROOT / "coursework/evidence/deliverables-2026-12-02.json")
    report = REPORT / "BlobBus_Coursework_Report.docx"
    report_pdf = REPORT / "BlobBus_Coursework_Report.pdf"
    deck = DEFENSE / "BlobBus_Presentation.pptx"
    deck_pdf = DEFENSE / "BlobBus_Presentation.pdf"
    required = [report, report_pdf, deck, deck_pdf] + [
        DEFENSE / name
        for name in (
            "BlobBus_Speech.docx", "BlobBus_Speech.pdf", "speaker-script.md",
            "BlobBus_Demo_Guide.docx", "BlobBus_Demo_Guide.pdf", "demo-runbook.md",
            "demo-task.json",
        )
    ]
    for path in required:
        assert path.is_file(), path
        if path.suffix in {".docx", ".pptx"}:
            with ZipFile(path) as archive:
                assert archive.testzip() is None, path
    checks = read(REPORT / "source/document_checks.json")
    assert checks["docx_sha256"] == item(report)["sha256"]
    assert checks["pdf_sha256"] == item(report_pdf)["sha256"]
    with fitz.open(report_pdf) as pdf:
        assert len(pdf) == checks["pages"]
    visual = read(DEFENSE / "qa/presentation-visual-review.json")
    assert visual["frozen"] and not visual["openVisualDefects"]
    assert visual["pptxSha256"] == item(deck)["sha256"]
    assert visual["pdfSha256"] == item(deck_pdf)["sha256"]
    with fitz.open(deck_pdf) as pdf:
        assert len(pdf) == visual["slideCount"] == 11
    handouts = read(DEFENSE / "qa/handouts-review.json")
    assert handouts["status"] == "PASS"
    for name, metadata in handouts["files"].items():
        assert item(DEFENSE / name)["sha256"] == metadata["sha256"], name
    speech = read(DEFENSE / "source/speech.json")
    assert sum(slide["durationSeconds"] for slide in speech["slides"]) == 540
    assert sum(slide["spokenWordCount"] for slide in speech["slides"]) == 948
    sources = [
        item(path)
        for folder in (REPORT, DEFENSE)
        for path in sorted(folder.rglob("*"))
        if path.is_file() and path not in required
        and not {"__pycache__", "node_modules", "build"}.intersection(path.parts)
        and path.suffix not in {".pyc", ".tmp", ".log"}
    ]
    sources += [item(ROOT / path) for path in (
        "coursework/evidence/review-product-2026-12-02.md",
        "coursework/evidence/product-content-review-2026-12-02.json",
        "infra/evidence/main-patch-review-2026-12-02/verification.json",
        "scripts/course/index_product_deliverables.py",
    )]
    metadata = {
        "format": "blobbus-coursework-deliverables-v1",
        "date": "2026-12-02",
        "runtimeCommit": previous["runtimeCommit"],
        "regressionTestCommit": previous["regressionTestCommit"],
        "nextBuildId": previous["nextBuildId"],
        "runtimeCodeChanged": False,
        "artifacts": [item(path) for path in required],
        "sourceFiles": sources,
        "codeVerification": previous["codeVerification"],
        "report": {
            "path": item(report)["path"], "pdf": item(report_pdf)["path"],
            "pages": checks["pages"], "figures": checks["figures"],
            "numberedTables": checks["numbered_tables"],
            "validation": "coursework/report/product-2026-12-02/source/document_checks.json",
            "visualReview": "coursework/report/product-2026-12-02/source/page-review.json",
        },
        "presentation": {
            "path": item(deck)["path"], "pdf": item(deck_pdf)["path"],
            "slides": 11, "speakerNotes": 11,
            "plannedDurationSeconds": 540, "includedDemoSeconds": 140,
            "spokenWords": 948,
            "validation": "coursework/defense/product-2026-12-02/qa/presentation-structural-validation.json",
            "visualReview": "coursework/defense/product-2026-12-02/qa/presentation-visual-review.json",
            "nativePowerPointApplicationTested": False,
        },
        "templates": previous["templates"],
        "readiness": {
            "documentContentPrepared": True,
            "personalizationRequired": previous["readiness"]["personalizationRequired"],
            "rehearsal": "NOT_RUN", "submission": "NOT_DONE", "defense": "NOT_DONE",
            "formalR1Qualification": previous["readiness"]["formalR1Qualification"],
            "courseCriteriaReview": "coursework/evidence/review-product-2026-12-02.md",
            "scope": "Product materials prepared and visually reviewed. Timing is estimated; no performed live rehearsal or completed defense is asserted.",
        },
    }
    OUT.write_text(json.dumps(metadata, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"manifest": str(OUT.relative_to(ROOT)),
                      "artifacts": len(required), "sourceFiles": len(sources)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
