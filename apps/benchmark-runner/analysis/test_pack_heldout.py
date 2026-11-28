import hashlib
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest

from pack_heldout import archive, verify_tar, write_tar
from verify_heldout import restore_chunk


@unittest.skipUnless(shutil.which("zstd"), "zstd is required for research archives")
class HeldoutArchiveTest(unittest.TestCase):
    def test_restore_requires_the_exact_seed_members_and_pin(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            seed = root / "2001"
            seed.mkdir()
            names = ["result.json", "manifest.json", "cohort.jsonl.gz", "demo.jsonl.gz"]
            members = {}
            for name in names:
                content = name.encode()
                (seed / name).write_bytes(content)
                members[f"2001/{name}"] = hashlib.sha256(content).hexdigest()
            target = root / "group.tar.zst"
            archive(target, root, members)
            info = {
                "seeds": [2001],
                "bytes": target.stat().st_size,
                "sha256": hashlib.sha256(target.read_bytes()).hexdigest(),
                "members": 4,
            }
            out = root / "restored"
            out.mkdir()
            restore_chunk(target, info, out, [2001], ["demo"])
            self.assertEqual(
                (out / "2001/demo.jsonl.gz").read_bytes(), b"demo.jsonl.gz"
            )
            with self.assertRaisesRegex(ValueError, "digest or seeds differ"):
                restore_chunk(target, info, out, [2002], ["demo"])
            with self.assertRaisesRegex(ValueError, "digest or seeds differ"):
                restore_chunk(
                    target, {**info, "sha256": "0" * 64}, out, [2001], ["demo"]
                )

    def test_reproducible_chunk_and_checked_resume(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "2001/result.json"
            source.parent.mkdir()
            source.write_bytes(b'{"status":"COMPLETED"}\n')
            members = {
                "2001/result.json": hashlib.sha256(source.read_bytes()).hexdigest()
            }
            original = root / "a.tar.zst"
            archive(original, root, members)
            before = original.stat()
            archive(original, root, members)
            self.assertEqual(before.st_ino, original.stat().st_ino)
            source.chmod(0o600)
            duplicate = root / "b.tar.zst"
            write_tar(duplicate, root, members)
            self.assertEqual(original.read_bytes(), duplicate.read_bytes())
            with self.assertRaisesRegex(ValueError, "incorrect archived bytes"):
                verify_tar(original, {"2001/result.json": "0" * 64})
            with self.assertRaisesRegex(ValueError, "incomplete archive"):
                verify_tar(original, {**members, "2001/manifest.json": "0" * 64})
            source.write_bytes(b"changed")
            wrong = root / "wrong.tar.zst"
            with self.assertRaisesRegex(ValueError, "incorrect archived bytes"):
                archive(wrong, root, members)
            self.assertFalse(wrong.exists())


if __name__ == "__main__":
    unittest.main()
