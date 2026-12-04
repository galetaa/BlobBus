"""Regression cases for release review. All review records here are synthetic."""
import copy
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from acceptance import check_capabilities, check_coverage
from bundle import ROOT, RECOVERY_INPUTS, MAIN_EVIDENCE_INPUTS, git, members, sha, source_files, source_paths
from verify import check_migrations
from prepare import publish


class ReleaseReviewTests(unittest.TestCase):
    def check_optional_inputs(self, manifest, target, invalid):
        # Both revisions belong to this temporary repository, including on a
        # shallow CI checkout. Selection uses real Git objects and file modes.
        with tempfile.TemporaryDirectory() as folder, patch("bundle.ROOT", Path(folder)):
            root = Path(folder)
            git("init", "--quiet")
            member = root / target
            member.parent.mkdir(parents=True)
            member.write_bytes(b"synthetic release input")
            (member.parent / "link").symlink_to(member.name)
            def snapshot():
                git("add", "--all")
                git("-c", "user.name=Release Test", "-c", "user.email=release@example.invalid",
                    "-c", "commit.gpgSign=false", "commit", "-qm", "Synthetic input revision")
                return git("rev-parse", "HEAD").decode().strip()
            old = snapshot()
            self.assertNotIn(target, source_files(old))
            listing = root / manifest
            listing.parent.mkdir(parents=True)
            listing.write_text(target + "\n")
            current = snapshot()
            self.assertIn(target, source_files(current))
            self.assertNotIn(target, source_files(old))
            for mutation in ["", target + "\n" + target + "\n", *invalid]:
                with self.subTest(manifest=manifest, contents=mutation):
                    listing.write_text(mutation)
                    with self.assertRaises(ValueError):
                        source_paths(snapshot())

    def test_main_evidence_is_explicit_regular_and_does_not_expand_old_releases(self):
        target = "infra/evidence/main-fixture/qualification.json"
        self.check_optional_inputs(MAIN_EVIDENCE_INPUTS, target, [
            "infra/evidence/main-invalid/../credentials.json",
            "infra/evidence/main-fixture/missing.json", "infra/evidence/main-fixture/",
            "infra/evidence/main-fixture/link",
        ])

    def test_transition_rehearsal_input_is_packaged_without_expanding_old_candidates(self):
        target = "infra/evidence/release-fixture/candidate.tar.gz"
        self.check_optional_inputs(RECOVERY_INPUTS, target, [
            "infra/evidence/../credentials/candidate.tar.gz",
            "infra/evidence/release-missing/candidate.tar.gz",
        ])

    def test_release_preserves_the_documented_make_entrypoint(self):
        commit = git("rev-parse", "HEAD").decode().strip()
        makefile = git("show", commit + ":Makefile")
        self.assertIn(b"setup:", makefile)
        self.assertIn(b"start:", makefile)
        self.assertIn("Makefile", source_files(commit))

    def test_no_replace_publication_preserves_an_existing_empty_directory(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            stage, dest = root / "stage", root / "dest"
            stage.mkdir()
            (stage / "release.json").touch()
            dest.mkdir()
            original = dest.stat().st_ino
            with self.assertRaisesRegex(ValueError, "already exists"):
                publish(stage, dest)
            self.assertTrue(stage.is_dir())
            self.assertEqual(dest.stat().st_ino, original)
            self.assertEqual(list(dest.iterdir()), [])
            publish(stage, root / "fresh")
            self.assertTrue((root / "fresh/release.json").is_file())

    def test_common_migration_cannot_move_between_stores(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "migrations.json").write_text(json.dumps({
                "scope": "disposable-postgresql-and-sqlite",
                "stores": {name: [] for name in ["publisher", "reader", "control", "bb_cloud", "producer", "consumer", "direct"]},
            }))
            with self.assertRaisesRegex(ValueError, "publisher"):
                check_migrations(root, ROOT)

    def test_links_are_rejected_before_hashing(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / "evidence").symlink_to(ROOT, target_is_directory=True)
            with self.assertRaisesRegex(ValueError, "linked directory"):
                members(root)

    def test_roundtrip_must_belong_to_deployment_and_include_retrieval(self):
        matrix = json.loads((ROOT / "infra/m0/electra-current.json").read_bytes())
        for name in ("devnet.yaml", "pnpm-lock.yaml"):
            self.assertEqual(matrix["inputsSha256"][name], sha(ROOT / "infra/m0" / name), name)
        deploy = {k: matrix[k] for k in ["genesisHash", "chainId", "activeFork", "setupSha256", "wrapper"]}
        deploy["kzgBinding"] = matrix["kzg"]
        check_capabilities(matrix, deploy, matrix["node"][1:])
        with self.assertRaisesRegex(ValueError, "genesisHash"):
            check_capabilities(matrix, {**deploy, "genesisHash": "0x" + "00" * 32}, matrix["node"][1:])
        matrix["transactions"][-1]["retrieval"]["bytes"] = 32
        with self.assertRaisesRegex(ValueError, "blob retrieval"):
            check_capabilities(matrix, deploy, matrix["node"][1:])

    def test_offline_m0_proof_and_payload(self):
        matrix = json.loads((ROOT / "infra/m0/electra-current.json").read_bytes())
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "matrix.json"
            def run(data):
                path.write_text(json.dumps(data))
                return subprocess.run(["node", ROOT / "scripts/release/check-capabilities.mjs", path],
                                      cwd=ROOT, capture_output=True).returncode
            self.assertEqual(run(matrix), 0)
            changed = copy.deepcopy(matrix)
            recovered = next(tx["retrieval"] for tx in changed["transactions"] if tx["type"] == "eip4844")
            recovered["proof"] = recovered["commitment"]
            self.assertNotEqual(run(changed), 0)
            changed = copy.deepcopy(matrix)
            recovered = next(tx["retrieval"] for tx in changed["transactions"] if tx["type"] == "eip4844")
            recovered["blobSha256"] = "0" * 64
            self.assertNotEqual(run(changed), 0)

    def test_r1_scope_and_trace(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder)
            docs = source / "docs"
            docs.mkdir()
            (docs / "21_TRACEABILITY.md").write_text(
                "| [REQ-CORE-001](00.md) | P0 | QA | T-REL-001 | G0 |\n"
                "| [REQ-APP-001](24.md) | P1 | QA | T-APP-001 | G4 |\n")
            (docs / "12_TEST_STRATEGY.md").write_text("| T-REL-001 | x |\n| T-APP-001 | x |\n")
            source_file = "implementation.ts"
            (source / source_file).touch()
            index = {"test.log": "sample"}
            row = {"status": "PASS", "evidence": ["test.log"], "assertion": "sample observation"}
            record = {"tests": {n: row for n in ("T-REL-001", "T-APP-001")},
                      "gates": {"G" + str(i): row for i in range(9)},
                      "requirements": {req: {**row, "implementation": [source_file], "tests": [test]}
                        for req, test in [("REQ-CORE-001", "T-REL-001"), ("REQ-APP-001", "T-APP-001")]}}
            check_coverage(source, record, index, "R1")
            for key, item in [("tests", "T-APP-001"), ("requirements", "REQ-APP-001"), ("gates", "G6")]:
                short = copy.deepcopy(record)
                del short[key][item]
                with self.assertRaises(ValueError):
                    check_coverage(source, short, index, "R1")
            broken = copy.deepcopy(record)
            broken["requirements"]["REQ-APP-001"]["tests"] = ["T-REL-001"]
            with self.assertRaisesRegex(ValueError, "linked tests"):
                check_coverage(source, broken, index, "R1")
            with self.assertRaisesRegex(ValueError, "reference"):
                check_coverage(source, record, {}, "R1")
