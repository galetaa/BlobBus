"""Run or resume all five training seeds and publish a verified selection per cell (Linux)."""

import argparse
import fcntl
import json
import os
import subprocess
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile
from uuid import uuid4

from paired import PROTOCOL, require
from select_training import training_cell


def run_cell(root, scenario, content, fee, seeds):
    cell = root / scenario / content / fee
    cell.mkdir(parents=True, exist_ok=True)
    with (cell / ".training.lock").open("ab") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise ValueError(f"training cell already running: {cell}") from exc
        paths = []
        for seed in seeds:
            path = cell / str(seed)
            paths.append(path)
            result = path / "result.json"
            if result.is_file():
                status = json.loads(result.read_bytes())["status"]
                if status == "COMPLETED":
                    continue
                require(status == "STOPPED", "unexpected training run status")

            if path.exists():
                # Preserve a stopped process's incomplete journals for diagnosis.
                previous = cell / f"{seed}.incomplete.{uuid4().hex}"
                path.rename(previous)
                print(f"Retained {previous}", file=sys.stderr)
            subprocess.run(
                [
                    "node",
                    str(PROTOCOL.parent / "dist/cli.js"),
                    "run",
                    "core",
                    scenario,
                    str(seed),
                    content,
                    fee,
                    "training-grid",
                    str(path),
                ],
                stdout=subprocess.DEVNULL,
                pass_fds=(lock.fileno(),),
                check=True,
            )
            require(
                json.loads(result.read_bytes())["status"] == "COMPLETED",
                f"training stopped at {path}; partial run retained",
            )
        selection = training_cell(paths)
        require(
            all(
                selection["cell"][key] == value
                for key, value in (
                    ("scenario", scenario),
                    ("content", content),
                    ("fee", fee),
                )
            ),
            "existing runs belong to another requested cell",
        )
        encoded = (json.dumps(selection, separators=(",", ":")) + "\n").encode()
        target = cell / "selection.json"
        if target.exists():
            require(
                target.read_bytes() == encoded, f"existing selection differs: {target}"
            )
        else:
            with NamedTemporaryFile(
                dir=cell, prefix=".selection.", delete=False
            ) as staging:
                tmp = Path(staging.name)
                try:
                    staging.write(encoded)
                    staging.flush()
                    os.fsync(staging.fileno())
                    os.link(tmp, target)
                finally:
                    tmp.unlink(missing_ok=True)
            fd = os.open(cell, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        print(target, flush=True)


def main():
    design = json.loads((PROTOCOL / "design.json").read_bytes())
    workloads = json.loads((PROTOCOL / "workloads.json").read_bytes())
    scenarios = [w["id"] for w in workloads["core"]]
    contents = workloads["defaults"]["content"]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--scenario", choices=scenarios, nargs="+", default=scenarios)
    parser.add_argument("--content", choices=contents, nargs="+", default=contents)
    parser.add_argument(
        "--fee", choices=design["feeProfiles"], nargs="+", default=design["feeProfiles"]
    )
    args = parser.parse_args()
    try:
        for scenario in dict.fromkeys(args.scenario):
            for content in dict.fromkeys(args.content):
                for price in dict.fromkeys(args.fee):
                    run_cell(
                        args.output,
                        scenario,
                        content,
                        price,
                        design["seeds"]["training"],
                    )
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f"{exc}\n")


if __name__ == "__main__":
    main()
