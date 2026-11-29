"""Exercise signed decisions on synthetic fixtures. No key or decision is persisted."""
import datetime
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from acceptance import check_acceptance
from bundle import file_index, save, sha


class SignedDecisionTests(unittest.TestCase):
    def test_only_external_trust_and_complete_signed_evidence_can_confirm_decision(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            base = root / "candidate"
            dossier = root / "dossier"
            dossier.mkdir()
            (base / "configuration").mkdir(parents=True)
            save(base / "configuration/profile.json", {"chain": {"mode": "local-electra"}})
            docs = base / "source/docs"
            docs.mkdir(parents=True)
            (docs / "21_TRACEABILITY.md").write_text("| [REQ-APP-001](24.md) | P0 | QA | T-APP-001 | G2 |\n")
            (docs / "12_TEST_STRATEGY.md").write_text("| T-APP-001 | synthetic |\n")
            observations = {"stores": {"publisher": [{"version": 1}]}}
            save(base / "migrations.json", observations)
            save(dossier / "target.json", observations)
            save(dossier / "observation.json", {"sample": True})
            row = {"status": "PASS", "assertion": "Test-only assertion", "evidence": ["observation.json"]}
            decision = {"format": "blobbus-release-review-v1", "scope": "MVP", "decision": "ACCEPT",
                        "reviewer": "test-reviewer", "owner": "test-owner", "tag": "test-release",
                        "reviewedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                        "candidateSha256": "a" * 64, "buildSha256": "b" * 64, "configSha256": "c" * 64,
                        "commit": "d" * 40, "files": file_index(dossier),
                        "gates": {"G" + str(i): row for i in range(5)}, "tests": {"T-APP-001": row},
                        "requirements": {"REQ-APP-001": {**row, "tests": ["T-APP-001"],
                                         "implementation": ["docs/21_TRACEABILITY.md"]}},
                        "capabilities": "observation.json", "deployedRegistry": "observation.json",
                        "targetMigrations": "target.json", "defects": []}
            candidate = {"sha256": decision["candidateSha256"], "commit": decision["commit"],
                         "buildSha256": decision["buildSha256"], "configuration": {"sha256": decision["configSha256"]}}
            key = root / "test-only"
            subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key], check=True)
            allowed = root / "signers"
            allowed.write_text("test-reviewer " + key.with_suffix(".pub").read_text())
            manifest = dossier / "acceptance.json"
            signature = dossier / "acceptance.sig"
            def sign():
                save(manifest, decision)
                subprocess.run(["ssh-keygen", "-q", "-Y", "sign", "-n", "blobbus-release", "-f", key, manifest], check=True)
                manifest.with_suffix(".json.sig").replace(signature)
                return sha(manifest)
            def verify(pin, trust=allowed):
                return check_acceptance(base, candidate, dossier, pin, "MVP", trust)
            with patch("acceptance.verify_chain", return_value={}), patch("acceptance.git", side_effect=lambda cmd, *args:
                    b"" if cmd == "check-ref-format" else decision["commit"].encode()):
                pin = sign()
                self.assertEqual(verify(pin)["state"], "REVIEW_VERIFIED")
                for status in ["BLOCKED", "FAIL"]:
                    decision["decision"] = status
                    decision["gates"]["G2"] = {**row, "status": status}
                    decision.pop("tag")
                    negative = verify(sign())
                    self.assertEqual(negative["state"], status)
                    self.assertEqual(negative["affectedGates"], ["G2"])
                    decision["tag"] = "test-release"
                decision["decision"] = "ACCEPT"
                decision["gates"]["G2"] = row
                pin = sign()
                wrong = root / "empty-signers"
                wrong.touch()
                with self.assertRaisesRegex(ValueError, "untrusted reviewer"):
                    verify(pin, wrong)
                decision["owner"] = "another test owner"
                save(manifest, decision)
                with self.assertRaisesRegex(ValueError, "signature"):
                    verify(sha(manifest))
                decision["defects"] = [{"id": "test", "severity": "S1", "status": "ACCEPTED",
                                        "disposition": "test only", "evidence": ["observation.json"]}]
                with self.assertRaisesRegex(ValueError, "unresolved defect"):
                    verify(sign())
                decision["defects"] = []
                decision["gates"].pop("G4")
                with self.assertRaisesRegex(ValueError, "gate coverage"):
                    verify(sign())
                (dossier / "observation.json").write_text(json.dumps({"sample": False}))
                with self.assertRaisesRegex(ValueError, "checksum"):
                    verify(sha(manifest))
