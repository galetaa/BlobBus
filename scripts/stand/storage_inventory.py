#!/usr/bin/env python3
"""Survey Linux storage for a LOCAL_150GB profile or a private engineering workspace."""

import argparse
import json
import os
import re
import stat
import sys
from datetime import datetime, timezone
from pathlib import Path


HARD_LIMITS = {"research": 150_000_000_000, "environment": 50_000_000_000}
QUOTA_FLAGS = {"quota", "usrquota", "grpquota", "prjquota", "pquota", "uquota", "gquota"}


def mount_table():
    """Only retain public accounting fields from the caller's mount namespace."""
    mounts = {}
    for entry in Path("/proc/self/mountinfo").read_text().splitlines():
        left, right = entry.split(" - ", 1)
        fields, filesystem = left.split(), right.split()
        flags = set(fields[5].split(",")) | set(filesystem[2].split(","))
        point = re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), fields[4])
        mounts[int(fields[0])] = {
            "device": fields[2],
            "filesystemType": filesystem[0],
            "mountPoint": point,
            "readOnly": "ro" in flags,
            "quotaMountFlags": sorted(flags & QUOTA_FLAGS),
        }
    return mounts


def sample(path, mounts):
    """For an absent proposed directory, measure its nearest existing ancestor."""
    if not isinstance(path, str) or not Path(path).is_absolute():
        raise ValueError(f"Expected an absolute directory path: {path!r}")
    canonical = Path(path).resolve()
    probe = canonical
    while True:
        try:
            fd = os.open(probe, os.O_DIRECTORY | os.O_RDONLY | os.O_CLOEXEC)
            break
        except FileNotFoundError:
            if probe.parent == probe:
                raise
            probe = probe.parent
    try:
        # Use the same open directory for mount identity and free-space observations.
        info = Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines()
        mount_id = int(next(line.split()[1] for line in info if line.startswith("mnt_id:")))
        stats = os.fstatvfs(fd)
        directory = os.fstat(fd)
    finally:
        os.close(fd)
    device = f"{os.major(directory.st_dev)}:{os.minor(directory.st_dev)}"
    mount = mounts.get(mount_id)
    if not mount or mount["device"] != device:
        raise ValueError("Mount changed during the survey. Repeat the inventory.")
    return {
        "path": path, "canonicalPath": str(canonical), "observedDirectory": str(probe),
        "exists": canonical == probe, "ownerUidOfObservedDirectory": directory.st_uid,
        "modeOfObservedDirectory": stat.S_IMODE(directory.st_mode),
        "inodeOfObservedDirectory": directory.st_ino,
        "mountId": mount_id, **mount,
        "filesystemTotalBytes": stats.f_blocks * stats.f_frsize,
        "physicalFreeBytes": stats.f_bavail * stats.f_frsize,
        "freeInodes": stats.f_favail,
    }


def capacity_by_device(roots, budgets=None):
    pools = {}
    for category, root in roots.items():
        key = root["device"]
        pool = pools.setdefault(key, {
            "device": key, "categories": [],
            "physicalFreeBytes": root["physicalFreeBytes"], "freeInodes": root["freeInodes"],
        })
        pool["categories"].append(category)
        if budgets is not None:
            pool["requiredFreshCapacityBytes"] = pool.get("requiredFreshCapacityBytes", 0) + budgets[category]
        # Multiple observations of the same pool can differ as other processes write.
        pool["physicalFreeBytes"] = min(pool["physicalFreeBytes"], root["physicalFreeBytes"])
        pool["freeInodes"] = min(pool["freeInodes"], root["freeInodes"])
    if budgets is not None:
        for pool in pools.values():
            pool["freeSpaceMeetsFreshBudget"] = pool["physicalFreeBytes"] >= pool["requiredFreshCapacityBytes"]
    return list(pools.values())


def inventory(profile):
    if (profile["format"] != "blobbus-local-stand-profile-v1" or
        profile["profileId"] != "local-150gb-plus-50gb-v1" or
        profile["accounting"]["units"] != "decimal_bytes" or
        profile["accounting"]["combinedHardLimitBytes"] != sum(HARD_LIMITS.values())):
        raise ValueError("Expected the LOCAL_150GB profile with the 200 GB combined decimal budget")
    mounts = mount_table()
    roots = {}
    blockers = []
    for category, path_field in [("research", "studyRoot"), ("environment", "environmentRoot")]:
        budget = profile[category]
        limit = HARD_LIMITS[category]
        envelopes = budget["envelopes"]
        if (budget["hardLimitBytes"] != limit or
            any(type(n) is not int or n < 0 for n in envelopes.values()) or
            sum(envelopes.values()) != limit or envelopes["emergencyReserveBytes"] != 5_000_000_000 or
            budget["normalNonReserveLimitBytes"] != limit - envelopes["emergencyReserveBytes"]):
            raise ValueError(f"Invalid {category} budget or reserve")
        root = sample(profile["paths"][path_field], mounts)
        roots[category] = root
        root.update({
            "hardLimitBytes": limit, "reserveBytes": envelopes["emergencyReserveBytes"],
            "declaredEnvelopes": envelopes, "effectiveQuotaLimitBytes": None,
        })
        if not root["exists"]:
            blockers.append(f"{category}: proposed root does not exist")
        if root["readOnly"]:
            blockers.append(f"{category}: backing mount is read-only")
        blockers.append(f"{category}: effective hard limit and writer isolation are unverified")

    study_path = Path(roots["research"]["canonicalPath"])
    env_path = Path(roots["environment"]["canonicalPath"])
    if study_path.is_relative_to(env_path) or env_path.is_relative_to(study_path):
        blockers.append("Research and environment roots overlap")

    owned = {}
    for name, path in profile["environment"]["ownedPaths"].items():
        observation = sample(path, mounts)
        owned[name] = observation
        if not Path(observation["canonicalPath"]).is_relative_to(env_path):
            blockers.append(f"{name}: canonical path escapes the environment root")
        elif observation["mountId"] != roots["environment"]["mountId"]:
            blockers.append(f"{name}: separate mount requires its own accounting evidence")

    pools = capacity_by_device(roots, HARD_LIMITS)
    for pool in pools:
        if not pool["freeSpaceMeetsFreshBudget"]:
            blockers.append(f"Device {pool['device']}: insufficient free bytes for fresh budgets")
        if pool["freeInodes"] <= 0:
            blockers.append(f"Device {pool['device']}: no confirmed free inodes")

    return {
        "format": "blobbus-stand-storage-survey-v1", "task": "LS-37",
        "observedAt": datetime.now(timezone.utc).isoformat(),
        "status": "BLOCKED_STORAGE_ISOLATION", "units": "decimal_bytes",
        "roots": roots, "declaredEnvironmentPaths": owned, "filesystemPools": pools,
        "blockers": blockers,
    }


def workspace_inventory(directory):
    """Check a private engineering workspace without allocating or reserving any space."""
    workspace = directory.absolute()
    mounts = mount_table()
    roots = {}
    blockers = []
    for name, path in (("workspace", workspace), ("study", workspace / "study"),
                       ("environment", workspace / "environment")):
        row = sample(str(path), mounts)
        roots[name] = row
        if not row["exists"]:
            blockers.append(f"{name}: directory does not exist")
            continue
        if path.is_symlink() or (name != "workspace" and Path(row["canonicalPath"]).parent != workspace.resolve()):
            blockers.append(f"{name}: expected a direct workspace directory")
        if row["ownerUidOfObservedDirectory"] != os.geteuid() or row["modeOfObservedDirectory"] & 0o077:
            blockers.append(f"{name}: expected a private directory owned by the current operator")
        if row["readOnly"] or not os.access(path, os.W_OK | os.X_OK, effective_ids=True):
            blockers.append(f"{name}: directory is not writable")
    identities = [(row["device"], row["inodeOfObservedDirectory"]) for row in roots.values() if row["exists"]]
    if len(identities) != len(set(identities)):
        blockers.append("Workspace, study and environment directories must be distinct")
    pools = capacity_by_device({key: roots[key] for key in ("study", "environment")})
    for pool in pools:
        if pool["freeInodes"] <= 0 or pool["physicalFreeBytes"] <= 0:
            blockers.append(f"Device {pool['device']}: no confirmed free bytes or inodes")
    return {
        "format": "blobbus-engineering-storage-survey-v1",
        "observedAt": datetime.now(timezone.utc).isoformat(),
        "status": "BLOCKED_ENGINEERING" if blockers else "READY_ENGINEERING",
        "quotaQualified": False, "units": "decimal_bytes",
        "roots": roots, "filesystemPools": pools, "blockers": blockers,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--profile", type=Path, help="Survey declared LOCAL_150GB paths and effective isolation evidence")
    source.add_argument("--workspace", type=Path, help="Check existing private study and environment directories for engineering work")
    args = parser.parse_args()
    try:
        if args.workspace is not None:
            report = workspace_inventory(args.workspace)
        else:
            report = inventory(json.loads(args.profile.read_text()))
    except (OSError, KeyError, TypeError, AttributeError, RuntimeError, StopIteration, ValueError) as error:
        print(f"Storage inventory failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(report, indent=2))
    # A mount flag or self-reported profile assertion does not prove a hard quota.
    return 2 if report["blockers"] else 0


if __name__ == "__main__":
    sys.exit(main())
