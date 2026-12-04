#!/usr/bin/env python3
"""Start, inspect and pause the full local simulation without touching application services."""
import argparse
from collections import Counter
from datetime import datetime
import fcntl
import gzip
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import time
import threading
import uuid

from campaign_eta import duration, estimate_remaining

ROOT = Path(__file__).resolve().parents[2]
ANALYSIS = Path("apps/benchmark-runner/analysis")
GROUPS = 5024
FREE_RESERVE = 2 * 1024**3


def fsync_dir(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def atomic_json(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        tmp = Path(out.name)
        try:
            out.write((json.dumps(value, sort_keys=True) + "\n").encode())
            out.flush()
            os.fsync(out.fileno())
            os.replace(tmp, path)
            fsync_dir(path.parent)
        finally:
            tmp.unlink(missing_ok=True)


def read(path):
    return json.loads(path.read_bytes())


def optional(path):
    try:
        return read(path)
    except FileNotFoundError:
        return {}


def digest(path):
    with path.open("rb") as src:
        return hashlib.file_digest(src, "sha256").hexdigest()


def private_directory(path):
    try:
        path.mkdir(mode=0o700)
    except FileExistsError:
        pass
    else:
        fsync_dir(path.parent)
    st = path.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise ValueError(f"Expected a private directory owned by this operator: {path}")


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def model_phase_progress(sample, design):
    """Fraction of the frozen model clock window for the sampled phase."""
    phase = sample.get("phase")
    if phase not in ("GENERATING", "DRAINING") or "modelTimeMs" not in sample:
        return None
    timeline = design["timelineMs"]
    last_offer_ms = timeline["warmup"] + timeline["steady"]
    start, end = (
        (0, last_offer_ms)
        if phase == "GENERATING"
        else (last_offer_ms, design["analysis"]["censorAtMs"])
    )
    if end <= start:
        return None
    position = min(end, max(start, sample["modelTimeMs"]))
    return {
        "phase": phase,
        "modelTimeMs": sample["modelTimeMs"],
        "windowStartMs": start,
        "windowEndMs": end,
        "modelTimePercent": round(100 * (position - start) / (end - start), 2),
    }


def generation_speed(directory, sample):
    """Measure a short contiguous window from this generator invocation only."""
    if sample.get("phase") != "GENERATING" or not sample.get("elapsedMs"):
        return {}
    history = directory / "progress-history.sqlite"
    try:
        db = sqlite3.connect(history.as_uri() + "?mode=ro", uri=True, timeout=0)
        try:
            rows = db.execute("SELECT json_gzip FROM samples ORDER BY id DESC LIMIT 32").fetchall()
        finally:
            db.close()
    except sqlite3.OperationalError:
        # The group may just be opening or closing the progress database.
        return {}
    oldest = sample
    for (blob,) in rows:
        previous = json.loads(gzip.decompress(blob))
        if previous["startedAt"] != sample["startedAt"] or previous["phase"] != sample["phase"]:
            break
        elapsed = sample["elapsedMs"] - previous["elapsedMs"]
        if elapsed < 0:
            continue
        if elapsed > 30000:
            break
        oldest = previous
    seconds = (sample["elapsedMs"] - oldest["elapsedMs"]) / 1000
    if seconds <= 0 or oldest["offered"] > sample["offered"]:
        return {}
    return {
        "offeredEventsPerSecond": round((sample["offered"] - oldest["offered"]) / seconds, 2),
        "sampleSeconds": round(seconds, 3),
        "sampledAt": sample["sampledAt"],
    }


def replay_sample(study, source):
    manifest = optional(source / "manifest.json")
    if manifest:
        for folder in (study / "replay-tmp").glob("*/run"):
            if optional(folder / "manifest.json") == manifest:
                return optional(folder / "progress.json")
    return {}


class Campaign:
    def __init__(self, workspace):
        self.workspace = workspace.absolute()
        self.study = self.workspace / "study" / "full-r1"
        self.runtime = self.workspace / "environment" / "full-r1-runtime"
        self.control = self.study / "control"
        self.installation = self.control / "installation.json"
        self.pause_request = self.control / "pause.request"
        self.worker_log = self.control / "worker.log"
        self.lock = self.control / "worker.lock"

    def directories(self):
        for path in (
            self.workspace,
            self.runtime.parent,
            self.study.parent,
            self.study,
            self.control,
        ):
            private_directory(path)
        # A workspace under the working tree must never add run evidence to the index.
        ignore = self.workspace / ".gitignore"
        if not ignore.exists():
            with ignore.open("x") as stream:
                stream.write("*\n")

    def initialize(self):
        if self.installation.exists():
            return read(self.installation)
        if not self.runtime.exists():
            pin = git("rev-parse", "HEAD")
            if git("status", "--porcelain"):
                raise ValueError(
                    "Commit or move source changes before freezing the first campaign runtime"
                )
            pnpm = os.environ.get("PNPM", "pnpm")
            if not (ROOT / "node_modules").is_dir():
                subprocess.run([pnpm, "install", "--frozen-lockfile"], cwd=ROOT, check=True)
            subprocess.run(
                [pnpm, "--filter", "@blobbus/benchmark-runner...", "run", "build"],
                cwd=ROOT,
                check=True,
            )
            with tempfile.TemporaryDirectory(prefix=".capture-", dir=self.runtime.parent) as tmp:
                stage = Path(tmp) / "runtime"
                subprocess.run(
                    [sys.executable, "-B", ROOT / ANALYSIS / "capture_runtime.py", stage],
                    cwd=ROOT,
                    check=True,
                    stdout=subprocess.DEVNULL,
                )
                if git("rev-parse", "HEAD") != pin or git("status", "--porcelain"):
                    raise ValueError("Source changed during runtime capture")
                atomic_json(
                    stage / "source.json",
                    {"commit": pin, "runtimeIndexSha256": digest(stage / "runtime-index.json")},
                )
                # Persist the capture before any plan or worker can refer to it.
                for folder, _, names in os.walk(stage, topdown=False):
                    for name in names:
                        entry = Path(folder) / name
                        if not entry.is_symlink():
                            with entry.open("rb") as f:
                                os.fsync(f.fileno())
                    fsync_dir(folder)
                stage.rename(self.runtime)
                fsync_dir(self.runtime.parent)
        source = read(self.runtime / "source.json")
        self.verify_runtime(source)
        # create and validate before publishing the plan. A retry regenerates the same pinned bytes.
        with tempfile.TemporaryDirectory(prefix=".plan-", dir=self.study) as tmp:
            candidate = Path(tmp) / "candidate"
            result = json.loads(
                subprocess.check_output(
                    [
                        sys.executable,
                        "-B",
                        self.runtime / ANALYSIS / "campaign.py",
                        "create",
                        candidate,
                    ],
                    cwd=self.runtime,
                )
            )
            plan = read(candidate / "plan.json")
            counts = Counter((t["kind"], t["split"]) for t in plan["tasks"])
            if (
                plan["scope"] != "FULL_SIMULATION"
                or len(plan["tasks"]) != GROUPS
                or counts["core", "training"] != 750
                or counts["core", "held-out"] != 3000
                or len({t["id"] for t in plan["tasks"]}) != GROUPS
            ):
                raise ValueError("Expected the complete 5024-group R1 simulation matrix")
            plan_file = self.study / "plan.json"
            if not plan_file.exists():
                os.link(candidate / "plan.json", plan_file)
                fsync_dir(self.study)
            if result["planSha256"] != digest(plan_file):
                raise ValueError("Existing plan differs from the frozen simulation identity")
        config = {
            **source,
            "scope": "FULL_SIMULATION",
            "groups": GROUPS,
            "planSha256": result["planSha256"],
        }
        atomic_json(self.installation, config)
        return config

    def verify_runtime(self, config):
        index = self.runtime / "runtime-index.json"
        if digest(index) != config["runtimeIndexSha256"]:
            raise ValueError("Frozen runtime index has changed")
        for name, expected in read(index)["files"].items():
            if digest(self.runtime / name) != expected:
                raise ValueError(f"Frozen runtime file has changed: {name}")

    def busy(self):
        if not self.lock.exists():
            return False
        with self.lock.open("rb") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            return False

    def status(self):
        if not self.installation.exists():
            return {"state": "NOT_STARTED", "verified": 0, "total": GROUPS, "overallPercent": 0.0}
        plan = read(self.study / "plan.json")
        try:
            with (self.study / "status.json").open() as stream:
                runner = json.load(stream)
                phase_started = os.fstat(stream.fileno()).st_mtime
        except FileNotFoundError:
            runner, phase_started = {}, 0
        service = optional(self.control / "service.json")
        receipts = self.study / "receipts"
        done = {
            p.relative_to(receipts).with_suffix("").as_posix(): p.stat().st_mtime
            for p in receipts.rglob("*.json")
        }
        tasks = plan["tasks"]
        done = {t["id"]: done[t["id"]] for t in tasks if t["id"] in done}
        next_task = next((t for t in tasks if t["id"] not in done), None)
        active = next_task["id"] if next_task else None
        busy = self.busy()
        if busy:
            state = "PAUSING" if self.pause_request.exists() else "RUNNING"
        elif service.get("state") == "EXITED":
            state = runner.get("status", "INTERRUPTED")
            if service["exitCode"] not in (0, 2):
                state = "FAILED"
            elif state in ("RUNNING", "PAUSING"):
                state = "INTERRUPTED"
        elif service:
            state = "INTERRUPTED"
        else:
            state = "READY"
        view = {
            "state": state,
            "verified": len(done),
            "total": len(plan["tasks"]),
            "workerActive": busy,
            "directory": str(self.study),
            "planSha256": read(self.installation)["planSha256"],
        }
        view["overallPercent"] = round(100 * len(done) / len(tasks), 2)
        now = time.time()
        view["speed"] = {
            "verifiedGroupsLastHour": sum(now - 3600 < stamp <= now for stamp in done.values())
        }
        if next_task:
            stage = (next_task["kind"], next_task["split"])
            members = [t["id"] for t in tasks if (t["kind"], t["split"]) == stage]
            verified = sum(member in done for member in members)
            view["stage"] = {
                "kind": stage[0],
                "split": stage[1],
                "verified": verified,
                "total": len(members),
                "percent": round(100 * verified / len(members), 2),
            }
        if runner.get("phase") and runner.get("task") == active:
            view["phase"] = runner["phase"]
        completed_fraction = 0
        if active:
            view["nextUnverifiedGroup"] = active
            directory = self.study / "runs" / active
            progress = optional(directory / "progress.json")
            if progress:
                view["progress"] = {
                    k: progress[k] for k in ("phase", "offered", "modelTimeMs") if k in progress
                }
            sample = {}
            phase = view.get("phase")
            if (
                phase == "RUN"
                and busy
                and progress.get("startedAt")
                and service.get("state") == "RUNNING"
                and datetime.fromisoformat(progress["startedAt"]).timestamp()
                >= service["startedAt"]
            ):
                sample = progress
                view["speed"].update(generation_speed(directory, sample))
            elif phase == "VERIFY" and busy:
                sample = replay_sample(self.study, directory)
            checkpoint = directory / "checkpoint.json"
            try:
                saved = read(checkpoint)
            except FileNotFoundError:
                pass
            else:
                view["checkpoint"] = str(checkpoint)
                view["saved"] = {k: saved[k] for k in ("offered", "phase") if k in saved}
                if not busy and phase == "RUN":
                    sample = saved
            if sample:
                design = read(self.runtime / "apps/benchmark-runner/protocol/design.json")
                if phase == "RUN":
                    completed_fraction = min(
                        1, sample["modelTimeMs"] / design["analysis"]["censorAtMs"]
                    )
                measured = model_phase_progress(sample, design)
                if measured:
                    view["phaseProgress"] = {"operation": phase, **measured}
        phase = view.get("phase")
        elapsed = 0
        if (
            phase in ("RUN", "VERIFY")
            and runner.get("status") == "RUNNING"
            and state == "RUNNING"
            and phase_started >= service.get("startedAt", 0)
        ):
            elapsed = max(0, now - phase_started)
        view["eta"] = estimate_remaining(tasks, done, receipts, phase, elapsed, completed_fraction)
        if not active and state != "COMPLETE":
            view["eta"]["campaignSeconds"] = None
        if not busy and runner.get("reason") is not None:
            view["reason"] = runner["reason"]
        if not busy and runner.get("reasons"):
            view["reasons"] = runner["reasons"]
        return view

    def start(self):
        self.directories()
        with (self.control / "commands.lock").open("a+b") as commands:
            fcntl.flock(commands, fcntl.LOCK_EX)
            config = self.initialize()
            with self.lock.open("a+b") as lock:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return self.status(), 0
                if optional(self.study / "status.json").get("status") == "COMPLETE":
                    return {
                        "state": "COMPLETE",
                        "verified": GROUPS,
                        "total": GROUPS,
                        "overallPercent": 100.0,
                    }, 0
                self.verify_runtime(config)
                if digest(self.study / "plan.json") != config["planSha256"]:
                    raise ValueError("Frozen plan has changed")
                self.pause_request.unlink(missing_ok=True)
                fsync_dir(self.control)
                launch_id = uuid.uuid4().hex
                atomic_json(
                    self.control / "service.json", {"state": "STARTING", "launchId": launch_id}
                )
                with self.worker_log.open("ab", buffering=0) as log:
                    process = subprocess.Popen(
                        [
                            sys.executable,
                            "-B",
                            __file__,
                            "worker",
                            "--workspace",
                            str(self.workspace),
                            "--lock-fd",
                            str(lock.fileno()),
                            "--launch-id",
                            launch_id,
                        ],
                        stdin=subprocess.DEVNULL,
                        stdout=log,
                        stderr=log,
                        start_new_session=True,
                        pass_fds=(lock.fileno(),),
                        cwd=ROOT,
                    )
            # Child has inherited the lock. Report an immediate startup failure accurately.
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if (
                    process.poll() is not None
                    or optional(self.control / "service.json").get("state") != "STARTING"
                ):
                    break
                time.sleep(0.05)
            if process.poll() is None:
                threading.Thread(target=process.wait, daemon=True).start()
            view = self.status()
            return view, 1 if view["state"] in ("INTERRUPTED", "FAILED", "BLOCKED_RESOURCE") else 0

    def pause(self, wait_seconds):
        if not self.control.is_dir():
            return self.status(), 3
        with (self.control / "commands.lock").open("a+b") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not self.installation.exists():
                return self.status(), 3
            if self.busy():
                if not self.pause_request.exists():
                    atomic_json(
                        self.pause_request, {"operation": "pause", "requestedAt": time.time()}
                    )
                deadline = time.monotonic() + wait_seconds
                while self.busy() and time.monotonic() < deadline:
                    time.sleep(0.2)
            result = self.status()
            if result["workerActive"]:
                return result, 2
            return result, 1 if result["state"] in ("FAILED", "INTERRUPTED") else 0

    def worker(self, fd, launch_id):
        if fd is None or not os.path.samestat(os.fstat(fd), self.lock.stat()):
            raise ValueError("Missing inherited campaign lease")
        # Acquiring again on the inherited description also verifies ownership.
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        config = read(self.installation)
        if optional(self.control / "service.json").get("launchId") != launch_id:
            raise ValueError("Stale campaign launch identity")
        record = {"state": "RUNNING", "launchId": launch_id, "startedAt": time.time()}
        atomic_json(self.control / "service.json", record)
        code = 1
        try:
            runner = self.runtime / ANALYSIS / "campaign.py"
            env = dict(
                os.environ, BB_CAMPAIGN_CONTROL_DIR=str(self.control), BB_CAMPAIGN_LOCK_FD=str(fd)
            )
            sys.stdout.flush()
            code = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    runner,
                    "run",
                    self.study,
                    "--rolling",
                    "--plan-sha256",
                    config["planSha256"],
                    "--min-free-bytes",
                    str(FREE_RESERVE),
                ],
                env=env,
                cwd=self.runtime,
                pass_fds=(fd,),
            ).returncode
        finally:
            atomic_json(
                self.control / "service.json",
                {**record, "state": "EXITED", "exitCode": code, "endedAt": time.time()},
            )
        return {}, code


def format_status(view):
    rows = [
        ("Campaign", view["state"]),
        (
            "Overall",
            f"{view['overallPercent']:.2f}%  ({view['verified']:,} / {view['total']:,} groups verified)",
        ),
    ]
    if stage := view.get("stage"):
        rows.append(
            (
                "Stage",
                f"{stage['percent']:.2f}%  ({stage['verified']:,} / {stage['total']:,} verified in {stage['kind']}/{stage['split']})",
            )
        )
    if group := view.get("nextUnverifiedGroup"):
        rows.append(("Next unverified group", group))
    if phase := view.get("phaseProgress"):
        rows.append(
            (
                "Group phase",
                f"{phase['modelTimePercent']:.2f}% of model time  ({phase['operation']} / {phase['phase']})",
            )
        )
    elif view.get("phase"):
        label = view["phase"]
        if label == "RUN" and view.get("progress"):
            label += " / " + view["progress"]["phase"]
        rows.append(("Group phase", label))
    if eta := view.get("eta"):
        if view.get("nextUnverifiedGroup"):
            group_time = duration(eta["groupSeconds"])
            if eta.get("phaseOverEstimate"):
                group_time = (
                    "Verification taking longer than estimated"
                    if view.get("phase") == "VERIFY"
                    else group_time + " for verification + remaining run time"
                )
            rows.append(("Group time left (est.)", group_time))
        total_time = duration(eta["campaignSeconds"])
        if not view.get("nextUnverifiedGroup") and view["state"] != "COMPLETE":
            total_time = "All groups verified, final report pending"
        elif eta.get("phaseOverEstimate") and eta["campaignSeconds"] is None:
            total_time = "Final group taking longer than estimated"
        if eta.get("extrapolatedGroups"):
            total_time += f"  ({eta['extrapolatedGroups']:,} groups extrapolated)"
        rows.append(("Campaign left (est.)", total_time))
    if speed := view.get("speed"):
        rate = speed.get("offeredEventsPerSecond")
        rows.append(
            (
                "Generation speed",
                (
                    "No current sample"
                    if rate is None
                    else f"{rate:,.2f} events/s over {speed['sampleSeconds']:g} s"
                ),
            )
        )
        rows.append(("Groups verified (1h)", f"{speed['verifiedGroupsLastHour']:,}"))
    if saved := view.get("saved"):
        rows.append(
            ("Saved checkpoint", f"{saved['offered']:,} offered events  ({saved['phase']})")
        )
    if view.get("reason"):
        rows.append(("Reason", view["reason"]))
    if view.get("reasons"):
        rows.append(("Reasons", ", ".join(view["reasons"])))
    return "\n".join(f"{label:<23} {value}" for label, value in rows)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["start", "pause", "status", "worker"])
    parser.add_argument("--format", choices=("json", "text"), default="json")
    parser.add_argument("--workspace", type=Path)
    parser.add_argument("--wait-seconds", type=int, default=60)
    parser.add_argument("--lock-fd", type=int, help=argparse.SUPPRESS)
    parser.add_argument("--launch-id", help=argparse.SUPPRESS)
    args = parser.parse_args()
    os.umask(0o077)
    workspace = (
        args.workspace
        or Path(git("rev-parse", "--path-format=absolute", "--git-common-dir")).parent
        / ".blobbus-stand"
    )
    campaign = Campaign(workspace)
    if args.action == "worker":
        _, code = campaign.worker(args.lock_fd, args.launch_id)
        return code
    if args.action == "start":
        result, code = campaign.start()
    elif args.action == "pause":
        result, code = campaign.pause(args.wait_seconds)
    else:
        result, code = campaign.status(), 0
    print(
        format_status(result)
        if args.action == "status" and args.format == "text"
        else json.dumps(result, indent=2)
    )
    return code


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
        print(f"Campaign command failed: {error}", file=sys.stderr)
        sys.exit(1)
