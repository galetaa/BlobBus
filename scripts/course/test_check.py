"""Current document integrity must include the actual report and presentation."""

import copy
import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

import check


class CurrentDocumentTests(unittest.TestCase):
    def test_missing_checksum_cannot_accept_a_valid_but_unpinned_document(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            report, slides = root / "report.docx", root / "slides.pptx"
            with ZipFile(report, "w") as archive:
                archive.writestr("word/document.xml", "<document/>")
                archive.writestr("word/styles.xml", "<styles/>")
            with ZipFile(slides, "w") as archive:
                archive.writestr("ppt/slides/slide1.xml", "<slide/>")
                archive.writestr("ppt/notesSlides/notesSlide1.xml", "<notes/>")
            manifest = {
                "format": "blobbus-coursework-deliverables-v1",
                "runtimeCommit": "test-only",
                "artifacts": [
                    {"path": p.name, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}
                    for p in (report, slides)
                ],
                "sourceFiles": [],
                "report": {"path": report.name},
                "presentation": {"path": slides.name, "slides": 1},
                "readiness": {"documents": "SYNTHETIC_TEST"},
            }
            path = root / "deliverables-2026-11-30.json"
            def run(data):
                path.write_text(json.dumps(data))
                return check.validate_current_documents()
            with patch.multiple(check, ROOT=root, EVIDENCE=root):
                self.assertEqual(run(manifest)["integrity"], "VERIFIED")
                for absent in (report.name, slides.name):
                    incomplete = copy.deepcopy(manifest)
                    incomplete["artifacts"] = [
                        item for item in incomplete["artifacts"] if item["path"] != absent
                    ]
                    with self.assertRaisesRegex(ValueError, "must have artifact checksums"):
                        run(incomplete)
                duplicate = copy.deepcopy(manifest)
                duplicate["sourceFiles"] = [duplicate["artifacts"][0]]
                with self.assertRaisesRegex(ValueError, "Duplicate"):
                    run(duplicate)
                with ZipFile(report, "a") as archive:
                    archive.writestr("word/tampered.xml", "<changed/>")
                with self.assertRaisesRegex(ValueError, "Checksum mismatch"):
                    run(manifest)


if __name__ == "__main__":
    unittest.main()
