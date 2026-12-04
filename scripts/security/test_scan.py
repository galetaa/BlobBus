import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("security_scan", Path(__file__).with_name("scan.py"))
scan = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scan)


class SecurityGateTests(unittest.TestCase):
    def test_secret_evidence_never_reproduces_matched_bytes(self):
        result = scan.sanitize({"Results": [{"Target": "config.js", "Secrets": [{
            "RuleID": "synthetic", "Severity": "HIGH", "StartLine": 4, "EndLine": 4,
            "Match": "PRIVATE_VALUE", "Code": {"Lines": [{"Content": "PRIVATE_VALUE"}]},
        }]}]})
        self.assertNotIn("PRIVATE_VALUE", json.dumps(result))
        self.assertEqual(result["secrets"][0]["startLine"], 4)

    def test_unavailable_scanner_is_blocked_not_a_clean_scan(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            code = scan.scan(root / "missing", root / "cache", root / "out", "all", False)
            result = json.loads((root / "out/result.json").read_text())
            self.assertEqual(code, 2)
            self.assertEqual(result["state"], "BLOCKED")
            self.assertEqual(result["checks"], [])

    def test_clean_image_scan_downloads_and_fingerprints_java_index(self):
        from datetime import datetime, timedelta, timezone
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "java-db/trivy-java.db"
            now = datetime.now(timezone.utc)
            metadata = {"Version": 1, "UpdatedAt": (now - timedelta(hours=50)).isoformat(),
                        "NextUpdate": (now + timedelta(hours=20)).isoformat()}

            def download(command, log, timeout):
                self.assertEqual(command[-2:], ["image", "--download-java-db-only"])
                path.parent.mkdir()
                path.write_bytes(b"synthetic java artifact index")
                (path.parent / "metadata.json").write_text(json.dumps(metadata))
                return 0

            with patch.object(scan, "execute", side_effect=download) as fetch:
                args = (["trivy"], path, 1, "--download-java-db-only", False, root, "JAVA_DATABASE")
                identity = scan.prepare_database(*args)
                self.assertEqual(identity, {"metadata": metadata, "sha256": scan.digest(path)})
                self.assertEqual(scan.prepare_database(*args), identity)
                fetch.assert_called_once()
                metadata["NextUpdate"] = (now - timedelta(hours=1)).isoformat()
                (path.parent / "metadata.json").write_text(json.dumps(metadata))
                with self.assertRaisesRegex(ValueError, "JAVA_DATABASE_STALE"):
                    scan.prepare_database(*args)

    def test_all_runtime_images_are_digest_pinned(self):
        images = scan.image_inventory()
        self.assertGreaterEqual(len(images), 5)
        for image in images:
            self.assertRegex(image, r"@sha256:[0-9a-f]{64}$")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ["infra/compose/compose.yaml", "infra/compose/compose.macos.yaml", "infra/m0/devnet.yaml"]:
                file = root / name; file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("image: postgres:latest\n")
            with patch.object(scan, "ROOT", root):
                with self.assertRaisesRegex(ValueError, "UNPINNED_CONTAINER_IMAGE"):
                    scan.image_inventory()


if __name__ == "__main__":
    unittest.main()
