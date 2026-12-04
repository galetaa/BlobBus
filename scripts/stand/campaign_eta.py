"""Estimate remaining active simulation and replay time from verified group receipts."""

import json
import math
from collections import defaultdict
from statistics import median


def profile(task):
    return (task["kind"], task.get("preset"), task.get("scenario"), task.get("experiment"))


def estimate_remaining(tasks, done, receipts, phase=None, elapsed=0, completed_fraction=0):
    remaining = [task for task in tasks if task["id"] not in done]
    if not remaining:
        return {"groupSeconds": None, "campaignSeconds": 0, "extrapolatedGroups": 0}

    history = defaultdict(list)
    for task in tasks:
        if task["id"] in done:
            history[profile(task)].append(task)

    timings = {}
    for key, candidates in history.items():
        samples = []
        for task in sorted(candidates, key=lambda t: done[t["id"]], reverse=True):
            receipt = json.loads((receipts / (task["id"] + ".json")).read_bytes())
            run = (receipt.get("invocation") or {}).get("elapsedSeconds")
            verify = (receipt.get("verificationExecution") or {}).get("elapsedSeconds")
            if not all(
                isinstance(t, (int, float)) and math.isfinite(t) and t > 0 for t in (run, verify)
            ):
                continue
            samples.append((run, verify, task["estimatedOutputBytes"]))
            if len(samples) == 5:
                break
        if samples:
            timings[key] = tuple(map(median, zip(*samples)))
    if not timings:
        return {"groupSeconds": None, "campaignSeconds": None}

    def predict(task):
        key = profile(task)
        if key in timings:
            return timings[key][:2], False
        # The frozen byte estimate is only a workload proxy for profiles without observations.
        weight = task["estimatedOutputBytes"]
        nearest = min(
            timings, key=lambda k: (k[2] != key[2], abs(math.log(weight / timings[k][2])))
        )
        run, verify, source_weight = timings[nearest]
        scale = weight / source_weight
        return (run * scale, verify * scale), True

    (run, verify), inferred = predict(remaining[0])
    if phase == "VERIFY":
        overdue = elapsed >= verify
        group = max(0, verify - elapsed)
    else:
        used = max(elapsed, run * completed_fraction) if phase == "RUN" else 0
        overdue = used >= run
        group = max(0, run - used) + verify
    total, extrapolated = group, int(inferred)
    estimates = {}
    for task in remaining[1:]:
        key = profile(task), task["estimatedOutputBytes"]
        if key not in estimates:
            estimates[key] = predict(task)
        durations, inferred = estimates[key]
        total += sum(durations)
        extrapolated += int(inferred)
    return {
        "groupSeconds": None if phase == "VERIFY" and overdue else math.ceil(group),
        "campaignSeconds": math.ceil(total) if total > 0 else None,
        "phaseOverEstimate": overdue,
        "extrapolatedGroups": extrapolated,
    }


def duration(seconds):
    if seconds is None:
        return "Waiting for timing samples"
    if seconds < 60:
        return f"{seconds}s"
    if seconds < 3600:
        minutes, sec = divmod(seconds, 60)
        return f"{minutes}m {sec:02d}s"
    if seconds < 86400:
        hours, minutes = divmod(seconds // 60, 60)
        return f"{hours}h {minutes:02d}m"
    days, hours = divmod(seconds // 3600, 24)
    return f"{days}d {hours:02d}h"
