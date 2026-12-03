import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

import engineering


class EngineeringTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / "stand"
        self.pin = "1" * 40
        git = patch.object(engineering, "git", side_effect=lambda *args: "" if args[0] == "status" else self.pin)
        self.addCleanup(git.stop)
        git.start()
        self.stages = {"first": [sys.executable, "-c", "print('one')"],
                       "second": [sys.executable, "-c", "print('two')"]}
        tasks = patch.object(engineering, "stages", return_value=self.stages)
        self.addCleanup(tasks.stop)
        tasks.start()

    def call(self, action, limit=4):
        return engineering.operate(action, self.root, "candidate", limit)

    def test_partial_run_resume_and_pin(self):
        self.assertEqual(self.call("init")[0]["pending"], ["first", "second"])
        self.assertEqual(self.call("run", 1)[0]["pending"], ["second"])
        result, code = self.call("run")
        self.assertEqual((code,result["state"]), (0,"PREFLIGHT_CHECKED"))
        self.assertEqual(result, self.call("run")[0])
        self.assertEqual(result, self.call("verify")[0])
        self.pin = "2" * 40
        with self.assertRaisesRegex(ValueError, "commit differs"):
            self.call("run")
        self.assertEqual(result,self.call("status")[0])

    def test_preserves_failed_attempt_and_detects_tamper(self):
        self.stages["first"] = [sys.executable, "-c", "print('failure'); raise SystemExit(4)"]
        self.call("init")
        result, code = self.call("run")
        self.assertEqual(code,5)
        self.assertEqual(result["attempts"][0]["exitCode"],4)
        self.assertEqual(result["pending"],["first","second"])
        db = sqlite3.connect(self.root/"study"/"candidate"/"engineering.sqlite")
        with db:
            db.execute("UPDATE attempts SET output=?", (b"tamper",))
        db.close()
        with self.assertRaisesRegex(ValueError,"digest mismatch"):
            self.call("verify")

    def test_refuses_symlink_root_and_missing_state(self):
        with self.assertRaises(OSError):
            self.call("status")
        self.root.symlink_to(self.root.parent, target_is_directory=True)
        with self.assertRaisesRegex(ValueError,"symbolic link"):
            self.call("init")
