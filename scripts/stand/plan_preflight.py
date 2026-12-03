#!/usr/bin/env python3
"""Read the pinned R1 simulation sizing estimate and survey a local engineering workspace."""

import argparse
from collections import Counter
import hashlib
import json
from pathlib import Path
import sys

if __name__ == "__main__":
    sys.dont_write_bytecode = True
from storage_inventory import workspace_inventory


ROOT = Path(__file__).resolve().parents[2]
PLAN_PATH = ROOT / "infra/evidence/r1-completion-2026-12-03/resource-preflight/plan.json"
# Pin recorded in research-full-create.json for the delivered 5,024-group plan.
PLAN_BYTES = 1_758_038
PLAN_SHA256 = "0dab05c5f2967e8777b6199739f2076fea08b4679e10cab1bc062eccdecc6a3b"


def plan_sizing(plan_path, workspace):
    with plan_path.open("rb") as source:
        raw = source.read(PLAN_BYTES + 1)
    if hashlib.sha256(raw).hexdigest() != PLAN_SHA256:
        raise ValueError("Plan bytes do not match the delivered R1 full simulation plan")
    plan = json.loads(raw)
    group_counts = Counter((task["kind"], task["split"]) for task in plan["tasks"])
    # Use the frozen planner's resourceEstimate. Executing validate_plan here
    # would load the current Node runtime and regenerate historical matrices.
    estimate = plan["resourceEstimate"]
    survey = workspace_inventory(workspace)
    return {
        "format": "blobbus-engineering-plan-sizing-v1",
        "status": survey["status"],
        "observedAt": survey["observedAt"],
        "planSha256": PLAN_SHA256,
        "scope": plan["scope"],
        "groups": len(plan["tasks"]),
        "groupsByKindAndSplit": [
            {"kind": kind, "split": split, "groups": count}
            for (kind, split), count in sorted(group_counts.items())
        ],
        "logicalOutputEstimateBytes": estimate["retainedOutputBytes"],
        "legacyLargestTaskEstimateBytes": estimate["largestTaskBytes"],
        "legacyEstimateWithReplayAndSafetyBytes": estimate["withOneReplayAndSafetyBytes"],
        "estimateIsBound": False,
        "retainedCompactForecastBytes": None,
        "compactForecastStatus": "UNKNOWN_PENDING_CAPACITY_PILOTS",
        "nextUnitPeakBytes": None,
        "filesystemPools": survey["filesystemPools"],
        "workspaceBlockers": survey["blockers"],
        "fullCampaignCapacityQualified": False,
    }


def main():
    parser = argparse.ArgumentParser(
        description=__doc__,
        epilog="Example: python3 -B scripts/stand/plan_preflight.py --workspace /path/to/.blobbus-stand",
    )
    parser.add_argument("--workspace", type=Path, required=True,
                        help="Existing private workspace containing study and environment directories")
    parser.add_argument("--plan", type=Path, default=PLAN_PATH,
                        help="Path to a byte-identical copy of the delivered 5,024-group plan")
    args = parser.parse_args()
    try:
        report = plan_sizing(args.plan, args.workspace)
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Plan sizing failed: {error}", file=sys.stderr)
        return 1
    print(json.dumps(report, indent=2))
    return 2 if report["workspaceBlockers"] else 0


if __name__ == "__main__":
    sys.exit(main())
