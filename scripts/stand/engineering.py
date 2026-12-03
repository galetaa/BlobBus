#!/usr/bin/env python3
"""Run the offline engineering preflight in an on-demand private workspace."""

import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
LABEL = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,80}\Z")
SCHEMA = 1


def private_dir(path):
    if not path.exists():
        try:
            path.mkdir(mode=0o700)
        except FileExistsError:
            pass
    entry = path.lstat()
    if not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
        raise ValueError(f"Expected a private directory owned by the operator: {path}")


def stages(workspace):
    python = sys.executable
    return {
        "frozen-inputs": ["sha256sum", "-c", "apps/benchmark-runner/protocol/SHA256SUMS"],
        "specification": [python, "-B", "scripts/spec/build.py", "--check"],
        "storage": [python, "-B", "scripts/stand/storage_inventory.py", "--workspace", str(workspace)],
        "plan-sizing": [python, "-B", "scripts/stand/plan_preflight.py", "--workspace", str(workspace)],
    }


def describe(db, tasks):
    rows = db.execute("SELECT id, stage, code, digest FROM attempts ORDER BY id").fetchall()
    passed = {stage for _, stage, code, _ in rows if code == 0}
    pending = [stage for stage in tasks if stage not in passed]
    return {"mode": "ENGINEERING_PREQUALIFICATION", "releaseCommit": db.execute("SELECT pin FROM installation").fetchone()[0],
            "state": "PREFLIGHT_CHECKED" if not pending else "PENDING", "pending": pending,
            "attempts": [{"id": i, "stage": stage, "exitCode": code, "outputSha256": digest}
                         for i, stage, code, digest in rows]}


def open_state(dbpath, init, pin):
    if dbpath.is_symlink() or (not init and not dbpath.is_file()):
        raise ValueError("Missing or invalid engineering state file")
    db = sqlite3.connect(dbpath, timeout=5)
    try:
        if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
            raise ValueError("WAL mode unavailable")
        db.execute("PRAGMA synchronous=FULL")
        if db.execute("PRAGMA synchronous").fetchone()[0] != 2:
            raise ValueError("FULL synchronization unavailable")
        with db:
            if init:
                db.execute("BEGIN IMMEDIATE")
                db.execute("CREATE TABLE IF NOT EXISTS installation (id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, pin TEXT NOT NULL)")
                db.execute("CREATE TABLE IF NOT EXISTS attempts (id INTEGER PRIMARY KEY, stage TEXT NOT NULL, argv TEXT NOT NULL, started_ns INTEGER NOT NULL, finished_ns INTEGER, code INTEGER, output BLOB, digest TEXT)")
                db.execute("INSERT OR IGNORE INTO installation VALUES(1,?,?)", (SCHEMA, pin))
            identity = db.execute("SELECT version,pin FROM installation WHERE id=1").fetchone()
            if not identity or identity[0] != SCHEMA: raise ValueError("Unsupported engineering state")
            if pin and pin != identity[1]:
                raise ValueError("Source commit differs from the recorded candidate. Choose a new run label.")
        return db
    except BaseException:
        db.close()
        raise


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()


def fsync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def operate(action, workspace, label, max_units):
    if not LABEL.fullmatch(label): raise ValueError("Invalid run label")
    if workspace.is_symlink(): raise ValueError("Workspace cannot be a symbolic link")
    workspace = workspace.resolve()
    run = workspace/"study"/label
    dbpath = run/"engineering.sqlite"
    tasks = stages(workspace)
    if action == "init":
        for path in (workspace, workspace/"environment", workspace/"study", run):
            private_dir(path)
            fsync_dir(path.parent)
        # Keep even a workspace created directly inside a checkout out of Git.
        ignore = workspace/".gitignore"
        if not ignore.exists():
            with ignore.open("x") as stream: stream.write("*\n")
    for path in (workspace, workspace/"environment", workspace/"study", run):
        entry = path.lstat()
        if not stat.S_ISDIR(entry.st_mode) or entry.st_uid != os.getuid() or entry.st_mode & 0o077:
            raise ValueError(f"Unsafe workspace directory: {path}")
    if action in ("init", "run") and git("status", "--porcelain"):
        raise ValueError("A clean candidate checkout is required")
    pin = git("rev-parse","HEAD") if action in ("init","run") else None
    with contextlib.closing(open_state(dbpath, action == "init", pin)) as db:
        if action == "init":
            fsync_dir(run)
        if action == "run":
            # The child retains this lock if the controller dies during a check.
            with (run/"checks.lock").open("a+b") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                for stage in describe(db, tasks)["pending"][:max_units]:
                    argv = tasks[stage]
                    with db:
                        attempt = db.execute("INSERT INTO attempts(stage,argv,started_ns) VALUES(?,?,?)",
                                             (stage, json.dumps(argv), time.time_ns())).lastrowid
                    proc = subprocess.run(argv, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                          pass_fds=(lock.fileno(),))
                    digest = hashlib.sha256(proc.stdout).hexdigest()
                    with db:
                        db.execute("UPDATE attempts SET finished_ns=?,code=?,output=?,digest=? WHERE id=?",
                                   (time.time_ns(),proc.returncode,proc.stdout,digest,attempt))
                    if proc.returncode:
                        return describe(db,tasks), 5
        if action == "verify":
            if db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
                raise ValueError("Engineering state integrity check failed")
            for output, digest in db.execute("SELECT output,digest FROM attempts WHERE code IS NOT NULL"):
                if not digest or hashlib.sha256(output).hexdigest() != digest:
                    raise ValueError("Recorded check output digest mismatch")
        result = describe(db, tasks)
        return result, 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("init", "status", "run", "verify"))
    parser.add_argument("--workspace", type=Path, required=True)
    parser.add_argument("--run-label", required=True)
    parser.add_argument("--max-units", type=int, default=4, help="Maximum number of read-only checks to run this time")
    args = parser.parse_args()
    if args.max_units < 1: parser.error("--max-units must be positive")
    os.umask(0o077)
    try:
        result, code = operate(args.action, args.workspace, args.run_label, args.max_units)
        print(json.dumps(result, indent=2))
        return code
    except (OSError, sqlite3.Error, subprocess.SubprocessError, ValueError) as error:
        print(f"Engineering preflight failed: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
