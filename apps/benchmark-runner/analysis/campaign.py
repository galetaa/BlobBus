#!/usr/bin/env python3
"""Create, preflight, resume and independently audit a pinned R1 campaign.

Raw runs and immutable receipts are never edited. An interrupted task can be
retried only with --retry-incomplete; its previous bytes remain under attempts/.
This runner performs local simulation only, and cannot authorize network spend.
"""

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from pathlib import Path

from campaign_analysis import analyze, artifact_hashes, checked_run, checked_training_release, markdown, read_json
from campaign_plan import ROOT, RUNNER, digest, encoded, make_plan, validate_plan
from paired import require, sha256_file

STOP = False


def interrupt(_signal, _frame):
    global STOP
    STOP = True


def sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_once(path, value):
    body = encoded(value)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.exists():
        require(path.read_bytes() == body, f"immutable evidence differs: {path}")
        return
    temporary = path.with_name(path.name + ".pending-" + uuid.uuid4().hex)
    with temporary.open("xb") as stream:
        os.chmod(temporary, 0o600)
        stream.write(body)
        stream.flush()
        os.fsync(stream.fileno())
    try:
        os.link(temporary, path)  # no-clobber publication, including competing writers
        sync_directory(path.parent)
    finally:
        temporary.unlink(missing_ok=True)


def mutable_status(root, value):
    temp = root / ("status.pending-" + uuid.uuid4().hex)
    with temp.open("xb") as stream:
        os.chmod(temp, 0o600)
        stream.write(encoded(value))
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temp, root / "status.json")
    sync_directory(root)


@contextmanager
def writer(root):
    with (root / "writer.lock").open("a+b") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError("CAMPAIGN_WRITER_ALREADY_RUNNING") from exc
        yield


def used_bytes(root):
    return sum(path.stat().st_size for path in root.rglob("*") if path.is_file() and not path.is_symlink())


def preflight(root, plan, plan_sha, minimum_free=512 * 2**20, maximum_storage=None):
    pending = []
    for task in plan["tasks"]:
        if (root / "receipts" / (task["id"] + ".json")).exists():
            checked_run(root, task, plan, plan_sha)
        else:
            pending.append(task)
    estimate = sum(t["estimatedOutputBytes"] for t in pending)
    replay = max([t["estimatedOutputBytes"] for t in pending] or [0])
    used, free = used_bytes(root), shutil.disk_usage(root).free
    required = estimate + replay + minimum_free
    reasons = []
    if free < required:
        reasons.append("INSUFFICIENT_ESTIMATED_FREE_STORAGE")
    if maximum_storage is not None and used + estimate + replay > maximum_storage:
        reasons.append("ESTIMATED_OUTPUT_EXCEEDS_DECLARED_CAP")
    return {"status": "BLOCKED_RESOURCE" if reasons else "READY", "reasons": reasons,
            "planSha256": plan_sha, "remainingTasks": len(pending), "retainedBytes": used,
            "actualFreeBytes": free, "estimatedRemainingBytes": estimate,
            "estimatedLargestReplayBytes": replay, "minimumFreeBytes": minimum_free,
            "estimatedRequiredFreeBytes": required, "maximumStorageBytes": maximum_storage,
            "estimateIsBound": False, "networkSpend": "NONE_LOCAL_SIMULATION"}


class Paused(Exception):
    pass


class Execution:
    def __init__(self, root, plan, plan_sha, args):
        self.root, self.plan, self.plan_sha, self.args = root, plan, plan_sha, args
        self.started = time.monotonic()
        self.executed = 0
        self.env = dict(os.environ)
        self.env["NODE_OPTIONS"] = f"--max-old-space-size={args.memory_mib}"
        self.env["TMPDIR"] = str(root / "replay-tmp")
        Path(self.env["TMPDIR"]).mkdir(exist_ok=True, mode=0o700)

    def reason(self):
        if STOP:
            return "SIGNAL_REQUESTED"
        if self.args.max_seconds is not None and time.monotonic() - self.started >= self.args.max_seconds:
            return "WALL_TIME_LIMIT"
        if shutil.disk_usage(self.root).free < self.args.min_free_bytes:
            return "FREE_STORAGE_LIMIT"
        if self.args.max_storage_bytes is not None and used_bytes(self.root) >= self.args.max_storage_bytes:
            return "OUTPUT_STORAGE_LIMIT"
        return None

    def execute(self, argv, log_name, run_directory=None):
        reason = self.reason()
        if reason:
            raise Paused(reason)
        logs = self.root / "logs"
        logs.mkdir(exist_ok=True, mode=0o700)
        stem = log_name.replace("/", "_") + "-" + uuid.uuid4().hex
        started = time.monotonic()
        stdout_path, stderr_path = logs / (stem + ".stdout"), logs / (stem + ".stderr")
        with stdout_path.open("xb") as stdout, stderr_path.open("xb") as stderr:
            process = subprocess.Popen(argv, cwd=ROOT, env=self.env, stdout=stdout, stderr=stderr, start_new_session=True)
            requested = None
            while process.poll() is None:
                reason = self.reason()
                if reason and requested is None:
                    requested = time.monotonic()
                    if run_directory and (run_directory / "manifest.json").exists():
                        # Stop only this owned local run. Its deterministic cut is
                        # retained even when reconciliation needs a short grace.
                        subprocess.run(["node", str(RUNNER), "stop", "core", str(run_directory)],
                                       cwd=ROOT, env=self.env, stdout=stderr, stderr=stderr, timeout=10, check=False)
                    else:
                        os.killpg(process.pid, signal.SIGTERM)
                if requested is not None and time.monotonic() - requested > 30:
                    os.killpg(process.pid, signal.SIGKILL)
                time.sleep(0.2)
        result = {"argv": [str(a) for a in argv], "exitCode": process.returncode,
                  "elapsedSeconds": time.monotonic() - started,
                  "stdout": str(stdout_path.relative_to(self.root)), "stderr": str(stderr_path.relative_to(self.root)),
                  "stdoutSha256": sha256_file(stdout_path), "stderrSha256": sha256_file(stderr_path)}
        if requested is not None:
            raise Paused(reason or "STOP_REQUESTED")
        require(process.returncode == 0, f"child failed ({process.returncode}); retained logs: {result['stderr']}")
        return json.loads(stdout_path.read_bytes()), result

    def verify(self, directory, task_id):
        verification, execution = self.execute(["node", str(RUNNER), "verify", "core", str(directory)], "verify_" + task_id)
        require(verification.get("verified") is True and verification["resultSha256"] == sha256_file(directory / "result.json"),
                "independent replay result mismatch")
        return verification, execution

    def seal_training(self):
        if not self.plan["cells"]:
            return
        if (self.root / "training-release.json").exists():
            checked_training_release(self.root, self.plan, self.plan_sha)
            return
        cells = {}
        for cell in self.plan["cells"]:
            tasks = sorted([t for t in self.plan["tasks"] if t.get("cell") == cell["key"] and t["split"] == "training"], key=lambda t: t["seed"])
            require([t["seed"] for t in tasks] == self.plan["coverageTarget"]["trainingSeeds"], "incomplete training matrix")
            for task in tasks:
                checked_run(self.root, task, self.plan, self.plan_sha)
            path = self.root / "selections" / (cell["key"] + ".json")
            # A crash may leave a selection before the global release was
            # sealed. Recompute its exact body from all verified training runs;
            # matching source hashes alone cannot authenticate chosen settings.
            selection, _ = self.execute([sys.executable, str(Path(__file__).with_name("select_training.py")),
                                        *[str(self.root / "runs" / t["id"]) for t in tasks]], "select_" + cell["key"])
            write_once(path, selection)
            cells[cell["key"]] = {"file": str(path.relative_to(self.root)), "selectionSha256": sha256_file(path)}
        write_once(self.root / "training-release.json", {"version": "bb1-training-release-v1", "planSha256": self.plan_sha,
                   "runtime": self.plan["runtime"], "analysis": self.plan["analysis"], "cells": cells})

    def run_task(self, task):
        directory = self.root / "runs" / task["id"]
        receipt_path = self.root / "receipts" / (task["id"] + ".json")
        if receipt_path.exists():
            checked_run(self.root, task, self.plan, self.plan_sha)
            return False
        if task["kind"] == "core" and task["split"] == "held-out":
            self.seal_training()
        invocation = None
        if directory.exists():
            result = read_json(directory / "result.json") if (directory / "result.json").exists() else None
            if not result or result["status"] != "COMPLETED":
                require(self.args.retry_incomplete, f"incomplete task retained; use --retry-incomplete: {task['id']}")
                archived = self.root / "attempts" / task["id"] / uuid.uuid4().hex
                archived.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                directory.rename(archived)
                sync_directory(archived.parent)
        if not directory.exists():
            directory.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            argv = ["node", str(RUNNER), "run", "core", task["scenario"], str(task["seed"]), task["content"], task["fee"], task["preset"], str(directory)]
            if task["kind"] == "research":
                argv += ["--experiment", task["experiment"]]
            elif task["split"] == "held-out":
                release = checked_training_release(self.root, self.plan, self.plan_sha)
                settings = release["cells"][task["cell"]]
                argv += ["--selection-file", str(self.root / settings["file"]), "--selection-sha256", settings["selectionSha256"]]
            _, invocation = self.execute(argv, "run_" + task["id"], directory)
        verification, verification_execution = self.verify(directory, task["id"])
        require(read_json(directory / "result.json")["status"] == "COMPLETED", "stopped run cannot satisfy a matrix row")
        write_once(receipt_path, {"version": "bb1-campaign-receipt-v1", "planSha256": self.plan_sha,
                   "task": task, "runtime": self.plan["runtime"], "analysis": self.plan["analysis"],
                   "artifacts": artifact_hashes(directory), "verification": verification,
                   "invocation": invocation, "verificationExecution": verification_execution})
        checked_run(self.root, task, self.plan, self.plan_sha)
        self.executed += 1
        print(json.dumps({"task": task["id"], "status": "VERIFIED", "newlyVerified": self.executed}), flush=True)
        return True


def write_report(root, plan, plan_sha):
    report = analyze(root, plan, plan_sha)
    report_sha = digest(report)
    write_once(root / "reports" / (report_sha + ".json"), report)
    path = root / "reports" / (report_sha + ".md")
    body = markdown(report)
    if path.exists():
        require(path.read_text() == body, "immutable report differs")
    else:
        with path.open("x") as stream:
            stream.write(body)
    return {"status": report["status"], "scope": report["scope"], "coverage": report["coverage"],
            "report": str(path.relative_to(root)), "reportSha256": report_sha, "g7": report["g7"]}


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    create = commands.add_parser("create")
    create.add_argument("directory", type=Path)
    for flag in ("scenario", "content", "fee"):
        create.add_argument("--" + flag, action="append")
    create.add_argument("--no-core", action="store_true")
    create.add_argument("--research", choices=["all", "none", "smoke", "training", "held-out"], default="all")
    create.add_argument("--diagnostic-variants", action="store_true")
    for action in ("preflight", "run", "report", "verify"):
        command = commands.add_parser(action)
        command.add_argument("directory", type=Path)
        command.add_argument("--plan-sha256", required=True)
        if action in ("preflight", "run", "verify"):
            command.add_argument("--min-free-bytes", type=int, default=512 * 2**20)
            command.add_argument("--max-storage-bytes", type=int)
        if action in ("run", "verify"):
            command.add_argument("--memory-mib", type=int, default=2048)
            command.add_argument("--max-seconds", type=float)
            command.add_argument("--retry-incomplete", action="store_true")
        if action == "run":
            command.add_argument("--max-runs", type=int)
        if action == "verify":
            command.add_argument("--replay", action="store_true")
    args = parser.parse_args(argv)
    root = args.directory.resolve()
    if args.action == "create":
        plan = make_plan(args.scenario, args.content, args.fee, not args.no_core, args.research, args.diagnostic_variants)
        root.mkdir(mode=0o700)
        write_once(root / "plan.json", plan)
        print(json.dumps({"directory": str(root), "planSha256": digest(plan), "scope": plan["scope"], "tasks": len(plan["tasks"]), "resourceEstimate": plan["resourceEstimate"]}))
        return 0
    require(root.is_dir(), "campaign directory does not exist")
    require(all(getattr(args, field, 1) is None or getattr(args, field, 1) > 0 for field in
                ("min_free_bytes", "max_storage_bytes", "max_seconds", "max_runs", "memory_mib")), "resource limits must be positive")
    require(getattr(args, "memory_mib", 128) >= 128, "memory limit must be at least 128 MiB")
    plan = validate_plan(read_json(root / "plan.json"), args.plan_sha256)
    if args.action == "preflight":
        result = preflight(root, plan, args.plan_sha256, args.min_free_bytes, args.max_storage_bytes)
        print(json.dumps(result))
        return 2 if result["status"] != "READY" else 0
    if args.action == "report":
        result = write_report(root, plan, args.plan_sha256)
        print(json.dumps(result))
        return 1 if result["status"] == "CORRUPTED" else 0
    with writer(root):
        execution = Execution(root, plan, args.plan_sha256, args)
        signal.signal(signal.SIGINT, interrupt)
        signal.signal(signal.SIGTERM, interrupt)
        if args.action == "verify":
            for task in plan["tasks"]:
                if (root / "receipts" / (task["id"] + ".json")).exists():
                    checked_run(root, task, plan, args.plan_sha256)
                    if args.replay:
                        execution.verify(root / "runs" / task["id"], task["id"])
            result = write_report(root, plan, args.plan_sha256)
            print(json.dumps(result))
            return 0 if result["status"] == "COMPLETE" else 2
        resources = preflight(root, plan, args.plan_sha256, args.min_free_bytes, args.max_storage_bytes)
        if resources["status"] != "READY":
            mutable_status(root, resources)
            print(json.dumps(resources))
            return 2
        try:
            for task in plan["tasks"]:
                validate_plan(plan, args.plan_sha256, regenerate=False)
                if args.max_runs is not None and execution.executed >= args.max_runs:
                    raise Paused("RUN_COUNT_LIMIT")
                execution.run_task(task)
            execution.seal_training()
            result = write_report(root, plan, args.plan_sha256)
            mutable_status(root, result)
            print(json.dumps(result))
            return 0 if result["status"] == "COMPLETE" else 1
        except Paused as exc:
            status = {"status": "PAUSED", "reason": str(exc), "planSha256": args.plan_sha256,
                      "newlyVerified": execution.executed, "retainedBytes": used_bytes(root)}
            mutable_status(root, status)
            print(json.dumps(status))
            return 2
        except Exception as exc:
            mutable_status(root, {"status": "FAILED", "reason": str(exc), "planSha256": args.plan_sha256})
            raise


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError) as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)
