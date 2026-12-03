import concurrent.futures
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import evidence_codec as codec
import evidence_store as store


class StoreTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.at = Path(tmp.name)
        self.root = self.at/"store"
        self.src = self.at/"original"
        self.src.write_bytes(bytes(range(256))*40 + b'torn-tail\x00')
        self.meta = {"artifact_id": "id.1", "study_id": "run", "task_id": "LS-38", "attempt_id": "a1",
                     "kind": "journal", "policy_id": "private", "logical_path": "attempts/1/raw.gz"}
        self.budget = self.src.stat().st_size
        self.frame = 256

    def ingest(self, **meta):
        return store.ingest(self.root, self.src, {**self.meta, **meta}, self.budget, self.frame)

    def manifest(self, key=None):
        return store.read_reference(self.root, self.meta["artifact_id"], key)[1]

    def test_exact_extraction_receipt_and_dedup(self):
        pinned = self.ingest()
        self.assertEqual(self.ingest(), pinned)
        manifest = self.manifest(pinned)
        self.assertEqual(manifest["verification"], "full-original-byte-comparison")
        self.assertEqual(store.sha(self.src.read_bytes()), manifest["original_sha256"])
        self.assertEqual(store.sha((self.root/"decoders"/manifest["decoder_sha256"]).read_bytes()),
                         manifest["decoder_sha256"])
        self.ingest(artifact_id="second", attempt_id="a2")
        self.assertEqual(len(list((self.root/"objects").iterdir())), 1)
        self.assertEqual(len(list((self.root/"refs").iterdir())), 2)
        out = self.at/"copy"
        store.extract(self.root, out, manifest, self.budget)
        self.assertEqual(out.read_bytes(), self.src.read_bytes())
        self.assertEqual(out.stat().st_mode & 0o777, 0o600)
        with self.assertRaises(store.StoreError):
            store.extract(self.root, out, manifest, self.budget)
        with self.assertRaisesRegex(store.StoreError, "external|External"):
            self.manifest("0"*64)

    def test_conflicting_sources_and_path_isolation(self):
        digest = self.ingest()
        with self.assertRaisesRegex(store.StoreError, "different source"):
            self.ingest(task_id="LS-39")
        self.src.write_bytes(b'other')
        with self.assertRaisesRegex(store.StoreError, "different source"):
            self.ingest()
        self.assertEqual(self.src.read_bytes(), b'other')
        for key in ("../escape", ".id", "/id", "id\x00"):
            with self.assertRaises(store.StoreError):
                self.ingest(artifact_id=key)
        for logical in ("a/../b", "/a", "a//b", "a\\x"):
            with self.assertRaises(store.StoreError):
                self.ingest(artifact_id="other", logical_path=logical)
        with self.assertRaises(store.StoreError):
            store.extract(self.root, self.root/"staging"/"foreign", self.manifest(digest), self.budget)
        with self.assertRaises(store.StoreError):
            store.ingest(self.root, self.root/"refs"/"id.1", self.meta, 100)

    def test_corruption_of_deduplicated_object_blocks_references(self):
        self.ingest()
        manifest = self.manifest()
        obj = self.root/"objects"/manifest["object_sha256"]
        encoded = bytearray(obj.read_bytes())
        encoded[-1] ^= 1
        obj.write_bytes(encoded)
        with self.assertRaisesRegex(store.StoreError, "object digest"):
            self.ingest()
        with self.assertRaisesRegex(store.StoreError, "object digest"):
            self.ingest(artifact_id="same-source")
        self.assertFalse((self.root/"refs"/"same-source").exists())
        self.assertTrue((self.root/"staging"/"same-source.frames").exists())
        with self.assertRaisesRegex(store.StoreError, "pending pack"):
            self.ingest(artifact_id="other-attempt")
        with self.assertRaises(store.StoreError):
            store.extract(self.root, self.at/"out", manifest, self.budget)
        self.assertFalse((self.at/"out").exists())

    def test_manifest_decoder_substitution_and_symlinks(self):
        pinned = self.ingest()
        manifest = self.manifest(pinned)
        dec = self.root/"decoders"/manifest["decoder_sha256"]
        original = dec.read_bytes()
        dec.write_bytes(b'x')
        with self.assertRaisesRegex(store.StoreError, "decoder"):
            self.ingest()
        dec.write_bytes(original)
        (self.root/"manifests"/pinned).write_bytes(b"{}")
        with self.assertRaisesRegex(store.StoreError, "Manifest digest"):
            self.ingest()
        (self.root/"refs"/"alias").symlink_to(self.root/"refs"/"id.1")
        with self.assertRaises(OSError):
            store.read_reference(self.root, "alias")

    def test_resume_verified_prefix_and_conflicting_replay(self):
        original = codec.encode

        def interrupted(source, out, **kw):
            class Cut:
                def write(self, data):
                    out.write(data[:7])
                    raise InterruptedError("simulated stop inside the header")
            return original(source, Cut(), **kw)

        with patch.object(codec, "encode", interrupted), self.assertRaises(InterruptedError):
            self.ingest()
        candidate = self.root/"staging"/"id.1.frames"
        prefix = candidate.read_bytes()
        self.assertEqual(len(prefix), 7)
        candidate.write_bytes(b'X'+prefix[1:])
        with self.assertRaisesRegex(store.StoreError, "prefix|candidate"):
            self.ingest()
        self.assertFalse((self.root/"refs"/"id.1").exists())
        candidate.write_bytes(prefix)
        pinned = self.ingest()
        self.assertEqual(self.ingest(), pinned)
        self.assertFalse(candidate.exists())

    def test_recover_after_reference_commit_before_cleanup(self):
        self.ingest(artifact_id="first")  # Ensure dedup uses a different inode for id.1's candidate.
        real = store.publish_bytes
        def crash(dest, data):
            real(dest, data)
            if dest == self.root/"refs"/"id.1":
                raise InterruptedError("lost reply")
        with patch.object(store, "publish_bytes", crash), self.assertRaises(InterruptedError):
            self.ingest()
        first = (self.root/"refs"/"id.1").read_text().strip()
        self.assertTrue((self.root/"staging"/"id.1.frames").exists())
        self.assertEqual(self.ingest(), first)
        self.assertFalse((self.root/"staging"/"id.1.frames").exists())
        self.assertEqual(len(list((self.root/"manifests").iterdir())), 2)

    def test_writer_lock_and_extract_budget(self):
        with store.writer(self.root):
            with concurrent.futures.ThreadPoolExecutor(1) as pool, self.assertRaisesRegex(store.StoreError, "writer"):
                pool.submit(self.ingest).result()
        self.ingest()
        with self.assertRaisesRegex(store.StoreError, "budget"):
            store.extract(self.root, self.at/"out", self.manifest(), self.budget-1)
        self.assertFalse((self.at/"out").exists())

    def test_zero_length_and_large_input_refusal(self):
        with self.assertRaisesRegex(store.StoreError, "budget"):
            store.ingest(self.root, self.src, self.meta, 0)
        self.assertEqual(list((self.root/"objects").iterdir()), [])
        self.src.write_bytes(b'')
        self.budget = 0
        self.ingest()
        store.extract(self.root, self.at/"empty", self.manifest(), 0)
        self.assertEqual((self.at/"empty").read_bytes(), b'')


if __name__ == "__main__":
    unittest.main()
