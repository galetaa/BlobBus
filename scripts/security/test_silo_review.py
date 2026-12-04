import contextlib
import copy
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import publication
import silo_review as silo


class SiloDecisionTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        for key, name in (("VEX", "test-vex.json"), ("EVIDENCE", "test-review.md")):
            substitute = patch.object(silo, key, self.root / name)
            substitute.start()
            self.addCleanup(substitute.stop)
        silo.EVIDENCE.write_text("Synthetic reviewer fixture")
        for arch, config, manifest in (("amd64", "1", "2"), ("arm64", "3", "4")):
            directory = self.root / ("silo-" + arch + "-review")
            directory.mkdir()
            (directory / "retention.json").write_text(json.dumps({
                "sourceCommit": "a" * 40, "runId": "1234", "platform": "linux/" + arch,
                "state": "AWAITING_INDEPENDENT_REVIEW", "archiveSha256": "5" * 64,
                "configDigest": "sha256:" + config * 64, "manifestDigest": "sha256:" + manifest * 64}))
        args = SimpleNamespace(directory=self.root, author="Fixture reviewer", timestamp="2025-01-01T00:00:00Z",
                               status_notes="Fixture to test binding")
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            silo.draft(args)
        self.doc = json.loads(buf.getvalue())
        self.index_digest = "sha256:" + "6" * 64
        self.doc["x-blobbus-review"]["indexDigest"] = self.index_digest
        silo.VEX.write_text(json.dumps(self.doc))
        self.config = "sha256:" + "1" * 64
        self.finding = {"VulnerabilityID": silo.CVE, "PkgName": silo.MODULE, "purl": silo.PURL,
                        "target": silo.TARGET, "type": "gobinary", "InstalledVersion": silo.VERSION,
                        "Severity": "HIGH", "Status": "affected"}
        self.raw = {"vulnerabilities": [self.finding], "secrets": [], "packages": 4}

    def reviewed(self, raw, config=None, target=None):
        config = config or self.config
        return silo.reviewed_finding(raw, config, "linux/amd64", target or config, True)

    def test_only_exact_package_and_raw_finding_can_be_justified(self):
        self.assertEqual(self.reviewed(self.raw)["purl"], silo.PURL)
        for key, replacement in (("InstalledVersion", "v2"), ("VulnerabilityID", "OTHER"), ("purl", "pkg:other"),
                                 ("target", "usr/local/bin/mc"), ("type", "other"), ("Severity", "CRITICAL")):
            with self.subTest(key=key):
                self.assertIsNone(self.reviewed({**self.raw, "vulnerabilities": [{**self.finding, key: replacement}]}))
        for raw in ({**self.raw, "vulnerabilities": [self.finding, self.finding]}, {**self.raw, "secrets": [{}]}):
            self.assertIsNone(self.reviewed(raw))
        self.assertIsNone(self.reviewed(self.raw, config="sha256:" + "3" * 64))
        self.assertIsNone(self.reviewed(self.raw, target="sha256:" + "9" * 64))
        low = {**self.finding, "Severity": "LOW", "VulnerabilityID": "OTHER"}
        with_low = {**self.raw, "vulnerabilities": [self.finding, low]}
        self.assertFalse(silo.exact_finding(with_low))
        self.assertIsNotNone(self.reviewed(with_low))
        self.assertEqual(with_low["vulnerabilities"], [self.finding, low])
        self.assertEqual(self.raw["vulnerabilities"], [self.finding])

    def test_foreign_statement_or_modified_evidence_fails_closed(self):
        self.doc["statements"][0]["products"][0]["subcomponents"][0]["@id"] = "pkg:other"
        silo.VEX.write_text(json.dumps(self.doc))
        with self.assertRaisesRegex(ValueError, "SILO_VEX_PRODUCT_MISMATCH"):
            self.reviewed(self.raw)
        silo.EVIDENCE.write_text("different evidence")
        with self.assertRaisesRegex(ValueError, "SILO_REVIEW_INVALID"):
            self.reviewed(self.raw)

    def test_remote_requires_exact_index_children_and_scanned_config(self):
        review = silo.approved()
        target = silo.REPO + "@" + self.index_digest
        index = {"manifests": [{"platform": {"os": "linux", "architecture": p.split("/")[1]},
                                "digest": child["manifestDigest"]} for p, child in review["platforms"].items()]}
        child = {"config": {"digest": self.config}}
        def check(ref=target):
            return silo.reviewed_finding(self.raw, self.config, "linux/amd64", ref, False)
        with patch.object(publication, "manifest", side_effect=[(self.index_digest, index), ("", child)]):
            self.assertEqual(check()["configDigest"], self.config)
        with patch.object(publication, "manifest") as remote:
            self.assertIsNone(check("ghcr.io/other/image@" + self.index_digest))
            self.assertIsNone(check(silo.REPO + "@sha256:" + "9" * 64))
            remote.assert_not_called()
        swapped = copy.deepcopy(index)
        swapped["manifests"][0]["digest"] = swapped["manifests"][1]["digest"]
        with patch.object(publication, "manifest", return_value=(self.index_digest, swapped)):
            with self.assertRaisesRegex(ValueError, "REVIEWED_INDEX_CHILDREN_MISMATCH"):
                check()
        with patch.object(publication, "manifest", side_effect=[("", index), ("", {"config": {"digest": "wrong"}})]):
            with self.assertRaisesRegex(ValueError, "REVIEWED_CHILD_CONFIG_MISMATCH"):
                check()

    def test_swapping_retained_receipt_is_rejected_before_loading_image(self):
        directory = self.root / "silo-amd64-review"
        (directory / "retention.json").write_bytes((self.root / "silo-arm64-review/retention.json").read_bytes())
        with self.assertRaisesRegex(ValueError, "RETAINED_RECEIPT_MISMATCH"):
            silo.verify_retained(directory, "linux/amd64")
