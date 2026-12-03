#!/usr/bin/env python3
"""Create, preflight, resume and independently audit a pinned R1 campaign.

Raw runs and immutable receipts are never edited. An interrupted task can be
resumed from a rolling checkpoint or retried with its original bytes under attempts/.
This runner performs local simulation only, and cannot authorize network spend.
"""

import argparse
import fcntl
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
from campaign_plan import ROOT, RUNNER, analysis_identity, digest, encoded, identity, make_plan, validate_plan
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


def durable_directory(directory):
    if directory.is_dir():
        return
    durable_directory(directory.parent)
    directory.mkdir(exist_ok=True, mode=0o700)
    sync_directory(directory.parent)


def write_once(path, value):
    write_bytes_once(path, encoded(value))


def write_bytes_once(path, body):
    durable_directory(path.parent)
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
        yield lock.fileno()


def used_bytes(root):
    seen, total = set(), 0
    for path in root.rglob("*"):
        try:
            if path.is_file() and not path.is_symlink():
                stat = path.stat()
                key = (stat.st_dev, stat.st_ino)
                if key not in seen:
                    seen.add(key)
                    total += stat.st_blocks * 512
        except FileNotFoundError:
            continue  # transient files in a live child process
    return total


def preflight(root, plan, plan_sha, minimum_free=512 * 2**20, maximum_storage=None, rolling=False, execution=None):
    pending = []
    for task in plan["tasks"]:
        if execution and rolling:
            execution.check()
        if (root / "receipts" / (task["id"] + ".json")).exists():
            if execution and rolling:
                execution.accept_receipt(task)
            else:
                checked_run(root, task, plan, plan_sha)
        else:
            pending.append(task)
    estimate = sum(t["estimatedOutputBytes"] for t in pending)
    largest_replay = max((t["estimatedOutputBytes"] for t in pending), default=0)
    next_estimate = pending[0]["estimatedOutputBytes"] if pending else 0
    used, free = used_bytes(root), shutil.disk_usage(root).free
    working = 2 * next_estimate if rolling else estimate + largest_replay
    required = working + minimum_free
    reasons = []
    if free < required:
        reasons.append("INSUFFICIENT_ESTIMATED_FREE_STORAGE")
    if maximum_storage is not None and used + working > maximum_storage:
        reasons.append("ESTIMATED_OUTPUT_EXCEEDS_DECLARED_CAP")
    return {"status": "BLOCKED_RESOURCE" if reasons else "READY", "reasons": reasons,
            "storagePolicy": "ROLLING_GROUP_AND_REPLAY" if rolling else "WHOLE_CAMPAIGN",
            "planSha256": plan_sha, "remainingTasks": len(pending), "retainedBytes": used,
            "nextTaskEstimatedBytes": next_estimate, "actualFreeBytes": free, "estimatedRemainingBytes": estimate,
            "estimatedLargestReplayBytes": largest_replay, "minimumFreeBytes": minimum_free,
            "estimatedRequiredFreeBytes": required, "maximumStorageBytes": maximum_storage,
            "estimateIsBound": False, "networkSpend": "NONE_LOCAL_SIMULATION"}


class Paused(Exception):
    pass


class Execution:
    def __init__(self, root, plan, plan_sha, args):
        self.root, self.plan, self.plan_sha, self.args = root, plan, plan_sha, args
        self.started = time.monotonic()
        self.executed = 0
        self.rolling = getattr(args, "rolling", False)
        self.accepted = set()
        self.current, self.phase = None, "PREFLIGHT"
        self.release = None
        self.storage_check_at = 0
        self.storage_used = 0
        self.lock_fds = []
        self.env = dict(os.environ)
        if "BB_CAMPAIGN_LOCK_FD" in self.env:
            inherited = int(self.env["BB_CAMPAIGN_LOCK_FD"])
            os.fstat(inherited)
            self.lock_fds.append(inherited)
        self.control = Path(self.env.get("BB_CAMPAIGN_CONTROL_DIR", root)).resolve()
        if self.rolling:
            require(self.control.is_dir(), "missing campaign control directory")
        self.marker = self.control / "pause.request"
        self.env["NODE_OPTIONS"] = f"--max-old-space-size={args.memory_mib}"
        self.env["TMPDIR"] = str(root / "replay-tmp")
        Path(self.env["TMPDIR"]).mkdir(exist_ok=True, mode=0o700)

    def status(self, state, **values):
        mutable_status(self.root, {"status": state, "task": self.current, "phase": self.phase,
                                   "planSha256": self.plan_sha, "verified": len(self.accepted),
                                   "newlyVerified": self.executed, **values})

    def check(self):
        reason = self.reason()
        if reason:
            raise Paused(reason)

    def set_phase(self, phase):
        self.phase = phase
        if self.rolling:
            self.check()
            self.status("RUNNING")

    def reason(self):
        if self.rolling and self.marker.exists():
            return "CHECKPOINT_REQUESTED"
        if STOP:
            return "SIGNAL_REQUESTED"
        if self.args.max_seconds is not None and time.monotonic() - self.started >= self.args.max_seconds:
            return "WALL_TIME_LIMIT"
        if shutil.disk_usage(self.root).free < self.args.min_free_bytes:
            return "FREE_STORAGE_LIMIT"
        if self.rolling:
            space = os.statvfs(self.root)
            if space.f_files and space.f_favail < 1024:
                return "FREE_INODE_LIMIT"
        if self.args.max_storage_bytes is not None:
            now = time.monotonic()
            if now >= self.storage_check_at:
                self.storage_used = used_bytes(self.root)
                self.storage_check_at = now + 0.2
            if self.storage_used >= self.args.max_storage_bytes:
                return "OUTPUT_STORAGE_LIMIT"
        return None

    def execute(self, argv, log_name, run_directory=None):
        self.check()
        logs = self.root / "logs"
        durable_directory(logs)
        stem = log_name.replace("/", "_") + "-" + uuid.uuid4().hex
        started = time.monotonic()
        stdout_path, stderr_path = logs / (stem + ".stdout"), logs / (stem + ".stderr")
        env = self.env.copy()
        env.pop("BB_CAMPAIGN_CONTROL_DIR", None)
        env.pop("BB_CAMPAIGN_RUN_DIR", None)
        if self.rolling and run_directory:
            env.update(BB_CAMPAIGN_CONTROL_DIR=str(self.control), BB_CAMPAIGN_RUN_DIR=str(run_directory))
        requested, terminate_at = None, None
        with stdout_path.open("xb") as stdout, stderr_path.open("xb") as stderr:
            process = subprocess.Popen(argv, cwd=ROOT, env=env, stdout=stdout, stderr=stderr,
                                       pass_fds=tuple(self.lock_fds), start_new_session=True)
            while process.poll() is None:
                reason = self.reason()
                if reason and requested is None:
                    requested = reason
                    if self.rolling:
                        self.status("PAUSING", reason=requested)
                    if self.rolling and run_directory:
                        # Keep polling: the runner publishes an fsynced checkpoint before exit.
                        self.marker.touch(mode=0o600, exist_ok=True)
                        sync_directory(self.control)
                    elif run_directory and (run_directory / "manifest.json").exists():
                        subprocess.run(["node", str(RUNNER), "stop", "core", str(run_directory)],
                                       cwd=ROOT, env=env, stdout=stderr, stderr=stderr, timeout=10,
                                       pass_fds=tuple(self.lock_fds), check=False)
                        terminate_at = time.monotonic() + 30
                    else:
                        # Verification only writes disposable replay data. Its source is durable.
                        self.signal_child(process, signal.SIGTERM)
                        terminate_at = time.monotonic() + 10
                if requested and self.rolling and run_directory and terminate_at is None:
                    if shutil.disk_usage(self.root).free < self.args.min_free_bytes // 2:
                        self.signal_child(process, signal.SIGTERM)
                        terminate_at = time.monotonic() + 5
                if terminate_at is not None and time.monotonic() >= terminate_at:
                    self.signal_child(process, signal.SIGKILL)
                time.sleep(0.2)
            for stream in (stdout, stderr):
                stream.flush()
                os.fsync(stream.fileno())
        sync_directory(logs)
        result = {"argv": [str(a) for a in argv], "exitCode": process.returncode,
                  "elapsedSeconds": time.monotonic() - started,
                  "stdout": str(stdout_path.relative_to(self.root)), "stderr": str(stderr_path.relative_to(self.root)),
                  "stdoutSha256": sha256_file(stdout_path), "stderrSha256": sha256_file(stderr_path)}
        # A fast cooperative child may see the marker and exit between polls.
        if self.rolling and run_directory and process.returncode == 0:
            output = json.loads(stdout_path.read_bytes())
            if output.get("status") == "PAUSED_CHECKPOINTED":
                require((run_directory / "checkpoint.json").is_file(), "missing durable group checkpoint")
                raise Paused(requested or self.reason() or "CHECKPOINT_REQUESTED")
            if output.get("status") == "COMPLETED":
                return output, result
        if requested is not None:
            if self.rolling and run_directory and process.returncode and terminate_at is None:
                raise ValueError(f"group failed while saving checkpoint; retained logs: {result['stderr']}")
            raise Paused(requested)
        require(process.returncode == 0, f"child failed ({process.returncode}); retained logs: {result['stderr']}")
        return json.loads(stdout_path.read_bytes()), result

    @staticmethod
    def signal_child(process, signum):
        try:
            os.killpg(process.pid, signum)
        except ProcessLookupError:
            pass

    def verify(self, directory, task_id):
        verification, execution = self.execute(["node", str(RUNNER), "verify", "core", str(directory)], "verify_" + task_id)
        require(verification.get("verified") is True and verification["resultSha256"] == sha256_file(directory / "result.json"),
                "independent replay result mismatch")
        return verification, execution

    def accept_receipt(self, task):
        directory = self.root / "runs" / task["id"]
        release = self.training_release() if task["kind"] == "core" and task["split"] == "held-out" else None
        run = checked_run(self.root, task, self.plan, self.plan_sha, release=release)
        if self.rolling:
            from campaign_retention import compact_journals
            compact_journals(self.root, directory, run["receipt"]["artifacts"])
        self.accepted.add(task["id"])

    def training_release(self):
        if not self.rolling or self.release is None:
            self.release = checked_training_release(self.root, self.plan, self.plan_sha)
        return self.release

    def clean_replay_scratch(self):
        # Called under the inherited writer lock, after the verifier has exited.
        # These private prefixes are created by the two independent verifiers.
        scratch = Path(self.env["TMPDIR"])
        for prefix in ("blobbus-core-verify-", "bb-research-replay-"):
            for path in scratch.glob(prefix + "*"):
                if path.is_dir() and not path.is_symlink():
                    shutil.rmtree(path)

    def seal_training(self):
        if not self.plan["cells"]:
            return
        if (self.root / "training-release.json").exists():
            self.training_release()
            return
        if getattr(self, "rolling", False):
            self.set_phase("SEAL_TRAINING")
        cells = {}
        for cell in self.plan["cells"]:
            tasks = sorted([t for t in self.plan["tasks"] if t.get("cell") == cell["key"] and t["split"] == "training"], key=lambda t: t["seed"])
            require([t["seed"] for t in tasks] == self.plan["coverageTarget"]["trainingSeeds"], "incomplete training matrix")
            for task in tasks:
                if getattr(self, "rolling", False):
                    self.check()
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
            self.accept_receipt(task)
            return False
        if task["kind"] == "core" and task["split"] == "held-out":
            self.seal_training()
        invocation_path = self.root / "invocations" / (task["id"] + ".json")
        invocation = None
        run_needed = True
        if directory.exists():
            result = read_json(directory / "result.json") if (directory / "result.json").exists() else None
            if result and result["status"] == "COMPLETED":
                run_needed = False
            elif not (self.rolling and result is None and not (directory / "failure.json").exists()
                      and (directory / "checkpoint.json").is_file()):
                require(self.rolling or self.args.retry_incomplete, f"incomplete task retained; use --retry-incomplete: {task['id']}")
                archived = self.root / "attempts" / task["id"] / uuid.uuid4().hex
                durable_directory(archived.parent)
                directory.rename(archived)
                sync_directory(archived.parent)
                sync_directory(directory.parent)
        if run_needed:
            self.set_phase("RUN")
            durable_directory(directory.parent)
            argv = ["node", str(RUNNER), "run", "core", task["scenario"], str(task["seed"]), task["content"], task["fee"], task["preset"], str(directory)]
            if task["kind"] == "research":
                argv += ["--experiment", task["experiment"]]
            elif task["split"] == "held-out":
                release = self.training_release()
                settings = release["cells"][task["cell"]]
                argv += ["--selection-file", str(self.root / settings["file"]), "--selection-sha256", settings["selectionSha256"]]
            outcome, invocation = self.execute(argv, "run_" + task["id"], directory)
            if self.rolling and outcome.get("status") == "COMPLETED":
                write_once(invocation_path, invocation)
        elif self.rolling and invocation_path.exists():
            invocation = read_json(invocation_path)
        self.set_phase("VERIFY")
        verification, verification_execution = self.verify(directory, task["id"])
        require(read_json(directory / "result.json")["status"] == "COMPLETED", "stopped run cannot satisfy a matrix row")
        write_once(receipt_path, {"version": "bb1-campaign-receipt-v1", "planSha256": self.plan_sha,
                   "task": task, "runtime": self.plan["runtime"], "analysis": self.plan["analysis"],
                   **({"artifactCoverage": "GROUP_HISTORY"} if self.rolling else {}),
                   "artifacts": artifact_hashes(directory, with_history=self.rolling), "verification": verification,
                   "invocation": invocation, "verificationExecution": verification_execution})
        self.accept_receipt(task)
        self.executed += 1
        print(json.dumps({"task": task["id"], "status": "VERIFIED", "newlyVerified": self.executed}), flush=True)
        return True


def write_report(root, plan, plan_sha, check=None):
    report = analyze(root, plan, plan_sha, check=check)
    report_sha = digest(report)
    write_once(root / "reports" / (report_sha + ".json"), report)
    path = root / "reports" / (report_sha + ".md")
    body = markdown(report)
    write_bytes_once(path, body.encode())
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
            if action != "verify":
                command.add_argument("--rolling", action="store_true", help="admit one group and its replay at a time")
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
        result = preflight(root, plan, args.plan_sha256, args.min_free_bytes, args.max_storage_bytes, args.rolling)
        print(json.dumps(result))
        return 2 if result["status"] != "READY" else 0
    if args.action == "report":
        result = write_report(root, plan, args.plan_sha256)
        print(json.dumps(result))
        return 1 if result["status"] == "CORRUPTED" else 0
    with writer(root) as lock_fd:
        execution = Execution(root, plan, args.plan_sha256, args)
        execution.lock_fds.append(lock_fd)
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
        try:
            if args.rolling:
                execution.clean_replay_scratch()
                execution.set_phase("PREFLIGHT")
            resources = preflight(root, plan, args.plan_sha256, args.min_free_bytes, args.max_storage_bytes,
                                  rolling=args.rolling, execution=execution)
            if resources["status"] != "READY":
                mutable_status(root, resources)
                print(json.dumps(resources))
                return 2
            for task in plan["tasks"]:
                if task["id"] in execution.accepted:
                    continue
                execution.current, execution.phase = task["id"], "ADMISSION"
                if args.max_runs is not None and execution.executed >= args.max_runs:
                    raise Paused("RUN_COUNT_LIMIT")
                if args.rolling:
                    execution.check()
                    working = task["estimatedOutputBytes"] * 2
                    if shutil.disk_usage(root).free < working + args.min_free_bytes:
                        raise Paused("INSUFFICIENT_ESTIMATED_FREE_STORAGE")
                    if args.max_storage_bytes is not None and used_bytes(root) + working > args.max_storage_bytes:
                        raise Paused("ESTIMATED_OUTPUT_EXCEEDS_DECLARED_CAP")
                    # validate_plan checked the entire immutable in-memory matrix once.
                    require(plan["analysis"] == analysis_identity() and plan["runtime"] == identity(),
                            "pinned analysis or runtime changed")
                else:
                    validate_plan(plan, args.plan_sha256, regenerate=False)
                execution.run_task(task)
            execution.current = None
            execution.seal_training()
            execution.set_phase("REPORT")
            result = write_report(root, plan, args.plan_sha256, check=execution.check if args.rolling else None)
            mutable_status(root, result)
            print(json.dumps(result))
            return 0 if result["status"] == "COMPLETE" else 1
        except Paused as exc:
            if args.rolling:
                execution.clean_replay_scratch()
            status = {"status": "PAUSED", "reason": str(exc), "planSha256": args.plan_sha256,
                      "task": execution.current, "phase": execution.phase, "verified": len(execution.accepted),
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
