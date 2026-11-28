import contextlib
import fcntl
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from run_training import run_cell


class CampaignTest(unittest.TestCase):
    def test_verified_resume_preserves_partial_and_leaves_published_selection_immutable(
        self,
    ):
        with TemporaryDirectory() as temp, contextlib.redirect_stdout(
            io.StringIO()
        ), contextlib.redirect_stderr(io.StringIO()):
            root = Path(temp)
            cell = root / "W1-01" / "zero80" / "high"
            (cell / "1001").mkdir(parents=True)
            (cell / "1001" / "manifest.json").write_text("partial")
            (cell / "1002").mkdir()
            (cell / "1002" / "result.json").write_text('{"status":"COMPLETED"}')

            def fake_run(cmd, **kwargs):
                path = Path(cmd[-1])
                path.mkdir()
                (path / "result.json").write_text('{"status":"COMPLETED"}')

            sel = {"cell": {"scenario": "W1-01", "content": "zero80", "fee": "high"}}
            args = (root, "W1-01", "zero80", "high", [1001, 1002])
            with patch(
                "run_training.subprocess.run", side_effect=fake_run
            ) as run, patch("run_training.training_cell", return_value=sel) as verify:
                run_cell(*args)
                run_cell(*args)
                self.assertEqual(run.call_count, 1)
                self.assertEqual(verify.call_count, 2)
                self.assertEqual(
                    next(cell.glob("1001.incomplete.*/manifest.json")).read_text(),
                    "partial",
                )
                first = (cell / "selection.json").read_bytes()
                verify.return_value = {**sel, "changed": True}
                with self.assertRaisesRegex(ValueError, "selection differs"):
                    run_cell(*args)
                verify.return_value = {"cell": {**sel["cell"], "fee": "low"}}
                with self.assertRaisesRegex(ValueError, "another requested cell"):
                    run_cell(*args)
                self.assertEqual((cell / "selection.json").read_bytes(), first)
                self.assertEqual(json.loads(first), sel)

    def test_stop_ends_campaign_and_explicit_resume_preserves_stopped_seed(self):
        with TemporaryDirectory() as temp, contextlib.redirect_stdout(
            io.StringIO()
        ), contextlib.redirect_stderr(io.StringIO()):
            root = Path(temp)
            cell = root / "W1-01" / "zero80" / "high"
            statuses = iter(["STOPPED", "COMPLETED", "COMPLETED"])

            def run_seed(cmd, **kwargs):
                path = Path(cmd[-1])
                path.mkdir()
                (path / "result.json").write_text(
                    json.dumps({"status": next(statuses)})
                )

            selection = {
                "cell": {"scenario": "W1-01", "content": "zero80", "fee": "high"}
            }
            args = (root, "W1-01", "zero80", "high", [1001, 1002])
            with patch("run_training.subprocess.run", side_effect=run_seed), patch(
                "run_training.training_cell", return_value=selection
            ) as verify:
                with self.assertRaisesRegex(ValueError, "training stopped"):
                    run_cell(*args)
                verify.assert_not_called()
                self.assertFalse((cell / "1002").exists())
                run_cell(*args)
                (previous,) = cell.glob("1001.incomplete.*/result.json")
                self.assertEqual(json.loads(previous.read_bytes())["status"], "STOPPED")
                self.assertEqual(
                    json.loads((cell / "1001/result.json").read_bytes())["status"],
                    "COMPLETED",
                )

    def test_lock_rejects_concurrent_seed_writer(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            cell = root / "W1-01" / "zero80" / "high"
            cell.mkdir(parents=True)
            with (cell / ".training.lock").open("ab") as owner:
                fcntl.flock(owner, fcntl.LOCK_EX)
                with self.assertRaisesRegex(ValueError, "already running"):
                    run_cell(root, "W1-01", "zero80", "high", [1001])
            self.assertFalse((cell / "1001").exists())
