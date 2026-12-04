import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace

import publication
import scanner_lock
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

    def test_candidate_requires_exact_local_image_and_nonempty_inventory(self):
        image = "sha256:" + "a" * 64
        for reported, arch, packages, expected in [
            (image, "arm64", [], "EMPTY_PACKAGE_INVENTORY"),
            ("wrong", "arm64", [{"Name": "example"}], "IMAGE_ID_MISMATCH"),
            (image, "amd64", [{"Name": "example"}], "IMAGE_PLATFORM_MISMATCH"),
            (image, "arm64", [{"Name": "example"}], None),
        ]:
            with self.subTest(expected=expected), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                for name in ["db/trivy.db", "java-db/trivy-java.db"]:
                    path = root / name
                    path.parent.mkdir()
                    path.write_bytes(b"fixture")
                def execute(command, log, timeout):
                    out = Path(command[command.index("--output") + 1])
                    if "convert" in command:
                        out.write_text(json.dumps({"components": [{"name": "example"}]}))
                    else:
                        self.assertEqual(command[command.index("--image-src") + 1], "docker")
                        self.assertEqual(command[-1], image)
                        out.write_text(json.dumps({"Metadata": {"ImageID": reported, "ImageConfig": {"os": "linux", "architecture": arch}},
                                                   "Results": [{"Packages": packages}]}))
                    return 0
                checksum = scan.LOCK["platforms"]["linux/arm64"]["binarySha256"]
                with patch.object(scanner_lock.platform, "machine", return_value="aarch64"), \
                     patch.object(scan, "digest", return_value=checksum), \
                     patch.object(scan, "source_pins", return_value=[]), \
                     patch.object(scan, "prepare_database", return_value={"sha256": checksum}), \
                     patch.object(scan, "execute", side_effect=execute):
                    status = scan.scan(root / "trivy", root, root / "out", "candidate", False, image)
                check = json.loads((root / "out/result.json").read_text())["checks"][0]
                self.assertEqual(check["platform"], "linux/arm64")
                self.assertEqual(check.get("reason"), expected)
                self.assertEqual(status, 2 if expected else 0)
                self.assertEqual((root / "out/sbom.cdx.json").is_file(), expected is None)

    def test_all_runtime_images_are_digest_pinned(self):
        images = scan.image_inventory()
        self.assertGreaterEqual(len(images), 5)
        for image, platform in images:
            self.assertIn(platform, publication.PLATFORMS)
            self.assertRegex(image, r"@sha256:[0-9a-f]{64}$")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ["infra/compose/compose.yaml", "infra/compose/compose.macos.yaml", "infra/m0/devnet.yaml"]:
                file = root / name; file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("image: postgres:latest\n")
            with patch.object(scan, "ROOT", root):
                with self.assertRaisesRegex(ValueError, "UNPINNED_CONTAINER_IMAGE"):
                    scan.image_inventory()

    def test_scanner_release_matches_runner(self):
        for machine, expected in [("aarch64", "linux/arm64"), ("x86_64", "linux/amd64")]:
            with patch.object(scanner_lock.platform, "machine", return_value=machine):
                lock = scanner_lock.native_scanner()
                self.assertEqual(lock["scannerPlatform"], expected)
                self.assertEqual(lock["binarySha256"], scan.LOCK["platforms"][expected]["binarySha256"])
        with patch.object(scanner_lock.platform, "machine", return_value="i386"):
            with self.assertRaisesRegex(ValueError, "PINNED_SCANNER_PLATFORM_UNAVAILABLE"):
                scanner_lock.native_scanner()

    def test_compose_index_scans_both_platforms_and_m0_remains_amd64(self):
        with tempfile.TemporaryDirectory() as where:
            root = Path(where)
            compose, devnet = "ghcr.io/owner/postgres@sha256:" + "1" * 64, "ghcr.io/owner/geth@sha256:" + "2" * 64
            for name in ("infra/compose/compose.yaml", "infra/compose/compose.macos.yaml", "infra/m0/devnet.yaml"):
                file = root / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text("image: " + (devnet if "m0" in name else compose))
            with patch.object(scan, "ROOT", root):
                self.assertEqual(set(scan.image_inventory()), {
                    (compose, "linux/amd64"), (compose, "linux/arm64"), (devnet, "linux/amd64")})

    def test_index_contains_only_qualified_platforms_from_same_commit(self):
        repo, commit = "ghcr.io/owner/pg", "1" * 40
        with tempfile.TemporaryDirectory() as where:
            root = Path(where)
            args = SimpleNamespace(repo=repo, commit=commit, component="postgres", directory=root, tag=repo+":both")
            manifests, entries = {}, []
            for arch, digit in (("amd64", "2"), ("arm64", "3")):
                platform = "linux/" + arch
                folder = root / ("postgres-linux-" + arch + "-qualification")
                folder.mkdir()
                sbom = b'{"components":[{"name":"synthetic"}]}'
                (folder / "sbom.cdx.json").write_bytes(sbom)
                sbom_hash = publication.hash_bytes(sbom).split(":")[1]
                config = "sha256:" + digit * 64
                child = {"config": {"digest": config}}
                digest = publication.hash_bytes(json.dumps(child).encode())
                reference = repo + "@" + digest
                manifests[reference] = digest, child
                entries.append({"platform": {"os": "linux", "architecture": arch}, "digest": digest})
                (folder / "result.json").write_text(json.dumps({"state": "PASSED", "scope": "candidate", "checks": [
                    {"state": "PASSED", "target": config, "platform": platform, "sbomSha256": sbom_hash}]}))
                (folder / "publication.json").write_text(json.dumps({
                    "image": reference, "sourceCommit": commit, "platform": platform,
                    "configDigest": config, "sbomSha256": sbom_hash}))
            index = {"manifests": entries}
            digest = publication.hash_bytes(json.dumps(index).encode())
            manifests[repo + "@" + digest] = manifests[args.tag] = digest, index
            with patch.object(publication, "manifest", side_effect=manifests.__getitem__), patch.object(publication, "docker") as push:
                result = publication.publish_index(args)
                self.assertEqual(result["image"], repo + "@" + digest)
                self.assertEqual(set(result["platforms"]), set(publication.PLATFORMS))
                self.assertEqual(push.call_count, 1)
                entries[1]["digest"] = entries[0]["digest"]
                with self.assertRaisesRegex(ValueError, "INDEX_CHILDREN_MISMATCH"):
                    publication.publish_index(args)
                args.commit = "4" * 40
                push.reset_mock()
                with self.assertRaisesRegex(ValueError, "PUBLICATION_MISMATCH"):
                    publication.publish_index(args)
                push.assert_not_called()


if __name__ == "__main__":
    unittest.main()
