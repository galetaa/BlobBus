from pathlib import Path
import tempfile
import hashlib
import unittest

from campaign_retention import compact_journals


class JournalRetention(unittest.TestCase):
    def test_exact_inode_reuse_then_corruption_keeps_the_other_original(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            data = b"abc"
            hashes = {"observed.jsonl.gz":hashlib.sha256(data).hexdigest()}
            paths = [root / p / "observed.jsonl.gz" for p in ("a","b","c")]
            for p in paths:
                p.parent.mkdir()
                p.write_bytes(data)
            for p in paths[:2]:
                compact_journals(root, p.parent, hashes)
                compact_journals(root, p.parent, hashes)
            self.assertTrue(paths[0].samefile(paths[1]))
            paths[1].write_bytes(b"bad")
            with self.assertRaisesRegex(ValueError,"differs"):
                compact_journals(root, paths[2].parent, hashes)
            self.assertEqual(paths[2].read_bytes(),data)
