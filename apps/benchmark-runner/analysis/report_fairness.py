"""Derive dynamic producer fairness from a digest-pinned core replay journal."""

import argparse
from collections import Counter
import gzip
import hashlib
import json
from pathlib import Path
import sys

from bundle_fixture import encoded
from export_core import HashingReader, NAME, digest, pinned
from fairness_windows import Demand, Series, WEIGHTED, WINDOW
from paired import PROTOCOL, require


def journal_rows(run, entry):
    raw_hash = hashlib.sha256()
    count = 0
    with (run / entry["file"]).open("rb") as file:
        reader = HashingReader(file)
        with gzip.GzipFile(fileobj=reader) as src:
            while line := src.readline(1024 * 1024 + 1):
                require(
                    len(line) <= 1024 * 1024 and line.endswith(b"\n"),
                    "invalid journal line",
                )
                count += 1
                raw_hash.update(line)
                yield json.loads(line)
        require(
            reader.hash.hexdigest() == entry["sha256"],
            "compressed journal digest mismatch",
        )
    require(
        count == entry["lines"] and raw_hash.hexdigest() == entry["rawSha256"],
        "journal mismatch",
    )


def read_cohort(rows, manifest, result):
    header = next(rows)
    app = header["application"]
    require(
        header["kind"] == "manifest"
        and header["source"] == "SYNTHETIC_OFFERED"
        and digest(encoded(app)) == header["manifestSha256"]
        and all(header[k] == manifest[k] for k in ("scenario", "seed", "content")),
        "incompatible cohort",
    )
    grants = {
        (r["producer"], r["streamId"], r["producerEpoch"]): r["serviceClasses"]
        for r in app["allowedProducerEpochs"]
    }
    producers = dict.fromkeys(p for p, _, _ in grants)
    events = {}
    footer = None
    for row in rows:
        require(footer is None, "cohort data after footer")
        if row["kind"] in ("complete", "stopped"):
            footer = row
            continue
        require(row["kind"] == "offered", "unexpected cohort row")
        e = row["envelope"]
        key = e["producer"], e["streamId"], e["producerEpoch"]
        event_id = e["expectedEventId"]
        require(
            e["serviceClass"] in grants.get(key, []) and event_id not in events,
            "invalid core grant or duplicate event",
        )
        payload_bytes = (len(e["payload"]) - 2) // 2
        events[event_id] = {
            "id": event_id,
            "producer": e["producer"],
            "sequence": e["sequence"],
            "serviceClass": e["serviceClass"],
            "marginalBytes": 544 + (payload_bytes + 31) // 32 * 32,
            "accepted": None,
            "finalized": None,
        }
    require(
        footer
        and footer["offered"] == len(events) == result["offered"]
        and footer["offeredRowsSha256"] == result["inputDigest"],
        "invalid core cohort footer",
    )
    return producers, events


def weights_for(manifest, producers):
    sums = pinned(PROTOCOL / "SHA256SUMS", manifest["designSha256"])
    name = "apps/benchmark-runner/protocol/workloads.json"
    index = dict(line.split("  ")[::-1] for line in sums.decode().splitlines())
    design = json.loads(pinned(PROTOCOL / "workloads.json", index[name]))
    row = next(r for r in design["core"] if r["id"] == manifest["scenario"])
    weights = row.get("producerWeights", [1])
    require(
        weights and all(type(w) is int and w > 0 for w in weights), "invalid weights"
    )
    return {p: weights[i % len(weights)] for i, p in enumerate(producers)}


def selection_series(allocation, event, weighted):
    if not weighted:
        return "BASELINE", ("all",)
    require(
        allocation["producer"] == event["producer"]
        and allocation["bytes"] == event["marginalBytes"],
        "invalid selection attribution",
    )
    source, mode = allocation["source"], allocation.get("selectionMode")
    if source == "EDF":
        require(mode in (None, "EDF"), "invalid EDF mode")
        return "EDF", ("all",)
    require(
        source == "DRR" and mode in (None, "DRR_RESERVED", "DRR_REMAINDER"),
        "invalid DRR mode",
    )
    if mode == "DRR_RESERVED":
        return mode, ("all", "drr", "reserved")
    return mode or "DRR_UNCLASSIFIED", ("all", "drr")


def replay(rows, manifest, preset, weights, events):
    horizon = manifest["horizonMs"]
    resources = manifest["resources"]
    demand = Demand(weights, resources["guardMs"])
    weighted = preset in WEIGHTED
    series = {
        k: Series(weights, horizon)
        for k in (("all", "drr", "reserved") if weighted else ("all",))
    }
    pending = None
    batches = {}
    terminal = set()
    missing_mode = False
    class_bytes = Counter()
    last_time = 0
    stop = None
    blocked = [Counter() for _ in range(series["all"].count)]
    infeasible = [{"calldata": Counter(), "blob": Counter()} for _ in blocked]
    for row in rows:
        kind = row["kind"]
        if kind == "EVENT":
            e = events[row["id"]]
            require(
                e["id"] not in terminal
                and all(
                    e[k] == row[k]
                    for k in (
                        "producer",
                        "sequence",
                        "lane",
                        "serviceClass",
                        "marginalBytes",
                        "accepted",
                        "finalized",
                    )
                ),
                "terminal event mismatch",
            )
            terminal.add(e["id"])
            continue
        at = row["at"]
        require(not terminal and last_time <= at <= horizon, "invalid journal order")
        last_time = at
        if stop is None:
            demand.advance(at)
        if kind == "OFFER":
            e = events[row["eventId"]]
            require(
                "lane" not in e
                and all(
                    e[k] == row[k] for k in ("producer", "sequence", "marginalBytes")
                ),
                "offered event mismatch",
            )
            e["lane"] = row["lane"]
        elif kind == "ACCEPTED":
            e = events[row["eventId"]]
            require(stop is None and e["accepted"] is None, "invalid admission")
            e["accepted"] = at
            e["deadline"] = row["deadline"]
            require(
                e["deadline"] == at + resources["deadlineMs"][e["serviceClass"] - 1],
                "deadline mismatch",
            )
            demand.admit(e, at)
        elif kind == "DECISION":
            if row["action"] == "PUBLISH":
                require(pending is None and stop is None, "unexpected publish")
                pending = row
            elif row["action"] == "BLOCKED":
                w = series["all"].window(at)
                blocked[w][row["reason"]] += 1
                for transport in infeasible[w]:
                    quote = (row.get("costs") or {}).get(transport)
                    if quote and not quote["feasible"]:
                        infeasible[w][transport][quote["reason"]] += 1
        elif kind == "PREPARED":
            ids = row["eventIds"]
            require(
                pending
                and all(pending[k] == row[k] for k in ("at", "eventIds", "batchHash"))
                and row["nonce"] not in batches,
                "unmatched PREPARED",
            )
            allocations = (
                pending.get("service") if weighted else [{"eventId": i} for i in ids]
            )
            require(
                allocations
                and len(ids) == len(allocations)
                and set(ids) == {a["eventId"] for a in allocations},
                "service ledger mismatch",
            )
            require(
                pending["bytes"] == 224 + sum(events[i]["marginalBytes"] for i in ids),
                "batch size mismatch",
            )
            for a in allocations:
                e = events[a["eventId"]]
                require("series" not in e, "duplicate PREPARED event")
                mode, names = selection_series(a, e, weighted)
                missing_mode |= mode == "DRR_UNCLASSIFIED"
                class_bytes[e["serviceClass"], mode] += e["marginalBytes"]
                for name in names:
                    series[name].charge(
                        at, e, demand.active["all" if name == "all" else "normal"]
                    )
                demand.reserve(e, at)
                e["series"] = names
            batches[row["nonce"]] = ids
            pending = None
        elif kind == "FINALIZED":
            for event_id in batches.pop(row["nonce"]):
                e = events[event_id]
                require(e["finalized"] is None, "duplicate finality")
                e["finalized"] = at
                for name in e["series"]:
                    series[name].observe("finalized", at, e)
        elif kind == "STOPPING":
            require(stop is None and pending is None, "invalid stop")
            stop = at
            demand.finish(at)
        else:
            require(
                kind in ("REFUSAL", "RPC_ACCEPTED", "INCLUDED"),
                "unsupported core journal kind",
            )
    require(pending is None and len(terminal) == len(events), "incomplete core journal")
    if stop is None:
        demand.finish(horizon)
    reports = {}
    for name in ("all", "drr", "reserved"):
        if name not in series:
            reports[name] = {"status": "NOT_APPLICABLE", "reason": "PRESET_WITHOUT_DRR"}
        elif name == "reserved" and missing_mode:
            reports[name] = {
                "status": "UNAVAILABLE",
                "reason": "DRR_PHASE_ABSENT_FROM_JOURNAL",
            }
        else:
            spans = demand.spans["all" if name == "all" else "normal"]
            reports[name] = series[name].report(
                spans, horizon if stop is None else stop, demand.spans["all"]
            )
    return {
        "stopMs": stop,
        "series": reports,
        "blockedDecisionsByWindow": blocked,
        "infeasibleQuotesOnBlockedDecisionsByWindow": infeasible,
        "preparedBySignedClassAndMode": [
            {"serviceClass": c, "selectionMode": m, "bytes": n}
            for (c, m), n in sorted(class_bytes.items())
        ],
    }


def report(run, sha, journal):
    require(NAME.fullmatch(journal), "invalid journal name")
    result = json.loads(pinned(run / "result.json", sha))
    manifest = json.loads(pinned(run / "manifest.json", result["manifestSha256"]))
    require(
        result["status"] in ("COMPLETED", "STOPPED")
        and result["source"] == manifest["source"] == "SIMULATED_EXOGENOUS"
        and manifest["version"] == "bb1-core-sender-v1",
        "unsupported run",
    )
    (policy,) = [
        r
        for r in result["results"]
        if r.get("configuration", {}).get("journal", r["preset"]) == journal
    ]
    files = {e["file"]: e for e in result["files"]}
    producers, events = read_cohort(
        journal_rows(run, files["cohort.jsonl.gz"]), manifest, result
    )
    weights = weights_for(manifest, producers)
    entry = files[journal + ".jsonl.gz"]
    return {
        "version": "core-fairness-windows-v1",
        "source": manifest["source"],
        "resultSha256": sha,
        "journalSha256": entry["sha256"],
        "journal": journal,
        "scenario": manifest["scenario"],
        "fee": manifest["fee"],
        "seed": manifest["seed"],
        "windowMs": WINDOW,
        "horizonMs": manifest["horizonMs"],
        "weights": weights,
        **replay(journal_rows(run, entry), manifest, policy["preset"], weights, events),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("result_sha256")
    parser.add_argument("journal")
    parser.add_argument(
        "--summary",
        action="store_true",
        help="omit per-producer details inside each window",
    )
    args = parser.parse_args()
    try:
        data = report(args.run, args.result_sha256, args.journal)
        if args.summary:
            for series in data["series"].values():
                for window in series.get("windows", []):
                    del window["producers"]
    except (ValueError, KeyError, TypeError, OSError, EOFError, StopIteration) as err:
        parser.exit(1, f"Invalid fairness input ({err})\n")
    json.dump(data, sys.stdout, separators=(",", ":"), allow_nan=False)
    print()


if __name__ == "__main__":
    main()
