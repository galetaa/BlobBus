import csv
import gzip
import hashlib
import io
import json
import shutil
import tempfile
import unittest
import zipfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from export_core import ROOT, export_core
from verify_bundle import verify

STOPPED = ROOT / "infra/evidence/benchmark-stop/run"
NORMAL = ROOT / "infra/evidence/benchmark-core/W1-01/medium/1"


class ResearchBundleTest(unittest.TestCase):
    def test_historical_release_replay_keeps_exact_pinned_archive_bytes(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "historic.zip"
            receipt = export_core(NORMAL, out)
            self.assertEqual(receipt["sha256"], "515cc9e9d48b9f3f798fcdda14fcf3a430b9b92f8514f8f04d036c4cea6d6a3f")
            self.assertEqual(out.stat().st_size, 804805)

    def test_payload_export_contains_only_fixture_payload_and_identity(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "payload.zip"
            receipt = export_core(NORMAL, out, include_payload=True)
            self.assertTrue(receipt["requiresPayloadScope"])
            self.assertTrue(verify(out, receipt["sha256"])["verified"])
            with gzip.open(NORMAL / "cohort.jsonl.gz", "rt") as src:
                offered = [
                    r["envelope"]
                    for line in src
                    if (r := json.loads(line))["kind"] == "offered"
                ]
            with zipfile.ZipFile(out) as archive:
                self.assertTrue(
                    json.loads(archive.read("bundle.json"))["includesPayload"]
                )
                rows = [
                    json.loads(line)
                    for line in archive.read("fixtures/payloads.jsonl").splitlines()
                ]
                self.assertEqual(
                    rows,
                    [
                        {"eventId": e["expectedEventId"], "payload": e["payload"]}
                        for e in offered
                    ],
                )

    def test_concurrent_retry_keeps_one_identical_archive_with_scoped_data(self):
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp) / "report.zip"
            with ThreadPoolExecutor(2) as pool:
                receipts = list(pool.map(lambda _: export_core(STOPPED, out), range(2)))
            self.assertEqual(*receipts)
            receipt = receipts[0]
            check = verify(out, receipt["sha256"])
            self.assertEqual(check["status"], "STOPPED")
            self.assertEqual(check["members"], receipt["members"])
            with zipfile.ZipFile(out) as archive:
                names = archive.namelist()
                self.assertNotIn("cohort.jsonl.gz", names)
                self.assertFalse(any("worker" in n or "progress" in n for n in names))
                with gzip.open(STOPPED / "cohort.jsonl.gz", "rt") as stream:
                    next(stream)
                    first = json.loads(next(stream))["envelope"]
                projected = [
                    json.loads(line)
                    for line in archive.read("fixtures/offers.jsonl").splitlines()
                ]
                self.assertEqual(len(projected), 276)
                self.assertEqual(first["expectedEventId"], projected[0]["eventId"])
                for name in names:
                    data = archive.read(name)
                    if name.endswith(".gz"):
                        data = gzip.decompress(data)
                    self.assertNotIn(first["signature"].encode(), data)
                    self.assertNotIn(first["payload"].encode(), data)
                phase = list(
                    csv.DictReader(io.StringIO(archive.read("phases.csv").decode()))
                )
                costs = list(
                    csv.DictReader(io.StringIO(archive.read("costs.csv").decode()))
                )
                self.assertEqual((len(phase), len(costs)), (16, 8))
                self.assertTrue(
                    any(p["conditionalAcceptedToRpcP95Ms"] == "" for p in phase)
                )
                self.assertTrue(
                    all(p["source"] == "SIMULATED_EXOGENOUS" for p in phase)
                )
            with self.assertRaisesRegex(ValueError, "existing export differs"):
                export_core(NORMAL, out)
            self.assertEqual(verify(out, receipt["sha256"]), check)
            with self.assertRaisesRegex(ValueError, "archive digest"):
                verify(out, "0" * 64)

    def test_resume_uses_authenticated_journal_parts_and_fails_closed_on_damaged_input(
        self,
    ):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp)
            source = base / "run"
            out = base / "data.zip"
            shutil.copytree(STOPPED, source)
            result = json.loads((source / "result.json").read_bytes())
            first, second = [p["preset"] + ".jsonl.gz" for p in result["results"][:2]]
            (source / second).write_bytes(b"unexpected data")
            with self.assertRaisesRegex(ValueError, "journal digest mismatch"):
                export_core(source, out)
            self.assertFalse(out.exists())
            parts = list((base / ".data.zip.parts").glob("*.gz"))
            self.assertEqual(len(parts), 1)
            self.assertEqual(
                parts[0].stem, hashlib.sha256((source / first).read_bytes()).hexdigest()
            )
            shutil.copyfile(STOPPED / second, source / second)
            (source / first).unlink()
            with (source / "cohort.jsonl.gz").open("ab") as f:
                f.write(b"changed")
            with self.assertRaises((ValueError, gzip.BadGzipFile)):
                export_core(source, out)
            self.assertFalse(out.exists())
            shutil.copyfile(STOPPED / "cohort.jsonl.gz", source / "cohort.jsonl.gz")
            (source / "secret.env").write_text("TOKEN=private")
            receipt = export_core(source, out)
            self.assertEqual(verify(out, receipt["sha256"])["status"], "STOPPED")
            with zipfile.ZipFile(out) as arc:
                self.assertNotIn("secret.env", arc.namelist())
            self.assertFalse(list((base / ".data.zip.parts").glob("*.gz")))
