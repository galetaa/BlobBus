"""Build an atomic, reproducible, research ZIP from one terminal core run."""

import argparse
import fcntl
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import zipfile

from bundle_report import reports
from bundle_fixture import project_cohort, encoded, json_lines
from paired import PROTOCOL, require, sha256_file

ROOT = PROTOCOL.parents[2]
HERE = Path(__file__).resolve().parent
RELEASES = {
    "benchmark-core": "4638010c3d04a6db92d0944ac7e26bc47bf8ad5aaeb91fcd7c9f81e8c8e4cf82",
    "benchmark-preflight": "8d03db3b505bafe26ef0c851bd95e366e23a9dc13babce1ad5a173212d3fec05",
    "benchmark-stop": "d6cef1f9b378fe3fb1da3625c36a6910a556fea798c3dd288743d1fc662e7598",
}
HEX = re.compile("[a-f0-9]{64}")
NAME = re.compile("[a-z0-9_]+(?:\\.(?:[0-9]+|fixed|selected)){0,2}")
TRACE_KEYS = set(
    """kind at eventId cohort producer lane sequence marginalBytes deadline retries action reason trigger
batchHash eventIds bytes head minimumDeadline costs service budget nonce transport gasEstimate gasLimit
tipWei upperWei block blockHash gasUsed actualWei includedBlock finalityAnchor id parent serviceClass
payloadBytes offered accepted rpc included finalized lastRefusal outboxCommitted firstSubmit verifiedAvailable
consumerApplied rpcCensoredMs applicationCensoredMs retry calldata blob selected feasible estimatedWei
source selectionMode balance totalBudget finalizedDebits activeUpperReservations""".split()
)
TRACE_KINDS = set(
    "OFFER ACCEPTED REFUSAL DECISION PREPARED RPC_ACCEPTED INCLUDED FINALIZED EVENT STOPPING".split()
)
LEGACY_EXPORT_ARCHIVE_SHA256 = "f8b5efc287aa1b2805fb11f7c1ce2ba30c3a35bb53a5e282b66280c5891707ce"


def digest(data):
    return hashlib.sha256(data).hexdigest()


def pinned(path, expected, maximum=4 * 1024 * 1024):
    with path.open("rb") as src:
        data = src.read(maximum + 1)
    require(
        len(data) <= maximum and digest(data) == expected,
        f"content digest mismatch: {path.name}",
    )
    return data


def provenance(run, result_sha):
    for name, pin in RELEASES.items():
        path = ROOT / "infra/evidence" / name / "verification.json"
        if not path.exists():
            continue
        index = json.loads(pinned(path, pin))
        if name == "benchmark-core":
            if any(
                r["verified"] and r["resultSha256"] == result_sha
                for r in index["verifiedRuns"]
            ):
                return index["runtimeCommit"], "release-replay"
        elif (
            index["cleanReplay"]["verified"]
            and index["cleanReplay"]["resultSha256"] == result_sha
        ):
            return index["implementationCommit"], "release-replay"
    proof = json.loads(
        subprocess.check_output(
            ["node", str(PROTOCOL.parent / "dist/cli.js"), "verify", "core", str(run)]
        )
    )
    require(
        proof["verified"] and proof["resultSha256"] == result_sha, "run replay mismatch"
    )
    # A working build can be identified by its byte fingerprint even without Git.
    commit = None
    tracked = [
        "apps/benchmark-runner/src",
        "apps/benchmark-runner/protocol",
        "packages/chain",
        "packages/protocol",
        "packages/config",
        "packages/scheduler",
        "pnpm-lock.yaml",
    ]
    if shutil.which("git") is None:
        return commit, "local-replay"
    status = subprocess.run(
        ["git", "status", "--porcelain", "--", *tracked], cwd=ROOT, capture_output=True
    )
    if status.returncode == 0 and not status.stdout:
        commit = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip()
    return commit, "local-replay"


def allowed_keys(value, keys):
    if isinstance(value, dict):
        require(value.keys() <= keys, "unrecognized journal field")
        for item in value.values():
            allowed_keys(item, keys)
    elif isinstance(value, list):
        for item in value:
            allowed_keys(item, keys)


def cache_journal(run, entry, cache):
    sha = entry["sha256"]
    require(HEX.fullmatch(sha), "invalid journal digest")
    target = cache / (sha + ".gz")
    # Cached content remains bound to the verified run across interruptions.
    if target.is_file() and not target.is_symlink() and sha256_file(target) == sha:
        return target
    temp = cache / "journal.tmp"
    with temp.open("xb") as out:
        try:
            with (run / entry["file"]).open("rb") as src:
                shutil.copyfileobj(src, out, 1024 * 1024)
            out.flush()
            os.fsync(out.fileno())
            require(
                sha256_file(temp) == sha, "journal digest mismatch: " + entry["file"]
            )
            temp.replace(target)
        finally:
            temp.unlink(missing_ok=True)
    return target


class HashingReader:
    def __init__(self, raw):
        self.raw = raw
        self.hash = hashlib.sha256()

    def read(self, n=-1):
        block = self.raw.read(n)
        self.hash.update(block)
        return block


def offered_metadata(run, entry, result, output):
    with (run / "cohort.jsonl.gz").open("rb") as raw, output.open("wb") as out:
        reader = HashingReader(raw)
        with gzip.GzipFile(fileobj=reader) as src:
            domain = project_cohort(src, out, result)
        require(reader.hash.hexdigest() == entry["sha256"], "cohort digest mismatch")
    return domain


def release_lockfile(expected, commit):
    path = ROOT / "pnpm-lock.yaml"
    if sha256_file(path) == expected:
        return pinned(path, expected)
    # An archived run belongs to its verified source revision. Changing workspace
    # dependencies must not change the lockfile shipped with that run.
    # Source archives can be distributed without Git history. Published bundles
    # already contain the original bytes. Validate them against this run's manifest.
    for archive in sorted((ROOT / "infra/evidence/benchmark-export").glob("*.zip")):
        with zipfile.ZipFile(archive) as bundle:
            member = bundle.getinfo("pnpm-lock.yaml")
            if member.file_size <= 4 * 1024 * 1024:
                data = bundle.read(member)
                if digest(data) == expected:
                    return data
    require(
        commit and re.fullmatch(r"[a-f0-9]{40}", commit) and shutil.which("git"),
        "release lockfile unavailable",
    )
    source = subprocess.run(
        ["git", "show", commit + ":pnpm-lock.yaml"],
        cwd=ROOT,
        capture_output=True,
        check=False,
    )
    require(
        source.returncode == 0 and digest(source.stdout) == expected,
        "release lockfile mismatch",
    )
    return source.stdout


def protocol_members(m, commit):
    items = {
        "pnpm-lock.yaml": release_lockfile(m["lockfileSha256"], commit),
        "protocol/core-replay.json": pinned(
            PROTOCOL / "core-replay.json", m["modelSha256"]
        ),
    }
    index = pinned(PROTOCOL / "SHA256SUMS", m["designSha256"])
    items["study/SHA256SUMS"] = index
    for line in index.decode().splitlines():
        sha, name = line.split("  ")
        path = (ROOT / name).resolve()
        require(path.is_relative_to(ROOT) and HEX.fullmatch(sha), "invalid study path")
        items["study/" + name] = pinned(path, sha)
    trace = items["study/apps/benchmark-runner/protocol/" + m["fee"] + ".jsonl"]
    require(digest(trace) == m["traceSha256"], "fee trace mismatch")
    # The manifest hashes compact JSON. Keep the measured calibration report in that encoding.
    calibration = json.loads(
        (ROOT / "infra/evidence/benchmark-gas-electra.json").read_bytes()
    )
    data = encoded(calibration).rstrip(b"\n")
    require(digest(data) == m["calibrationSha256"], "calibration mismatch")
    items["protocol/calibration.json"] = data
    return items


def write_zip(path, members, expected):
    sums = {}
    with zipfile.ZipFile(path, "w", allowZip64=True) as arc:

        def put(name, source):
            info = zipfile.ZipInfo(name)  # fixed timestamp and permissions
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            info.compress_type = (
                zipfile.ZIP_STORED if name.endswith(".gz") else zipfile.ZIP_DEFLATED
            )
            checksum = hashlib.sha256()
            with source, arc.open(info, "w", force_zip64=True) as output:
                while chunk := source.read(1024 * 1024):
                    output.write(chunk)
                    checksum.update(chunk)
            return checksum.hexdigest()

        for name, data in sorted(members.items()):
            sums[name] = put(
                name, data.open("rb") if isinstance(data, Path) else io.BytesIO(data)
            )
            if name in expected:
                require(sums[name] == expected[name], "cached journal changed")
        put(
            "SHA256SUMS",
            io.BytesIO("".join(f"{v}  {k}\n" for k, v in sums.items()).encode()),
        )
    return sums


def write_payloads(run, entry, output):
    with (run / "cohort.jsonl.gz").open("rb") as raw, output.open("wb") as out:
        reader = HashingReader(raw)
        with gzip.GzipFile(fileobj=reader) as src:
            for row in json_lines(src):
                if row["kind"] == "offered":
                    event = row["envelope"]
                    payload = event["payload"]
                    require(
                        re.fullmatch(r"0x(?:[a-f0-9]{2}){0,8192}", payload),
                        "invalid fixture payload",
                    )
                    out.write(
                        encoded(
                            {"eventId": event["expectedEventId"], "payload": payload}
                        )
                    )
        require(reader.hash.hexdigest() == entry["sha256"], "cohort digest mismatch")


def assemble(run, output, cache, include_payload):
    # Authenticate terminal metrics before using any names or metadata from the run.
    result_sha = sha256_file(run / "result.json")
    commit, verification = provenance(run, result_sha)
    result_bytes = pinned(run / "result.json", result_sha)
    result = json.loads(result_bytes)
    manifest = pinned(run / "manifest.json", result["manifestSha256"])
    m = json.loads(manifest)
    require(
        result["status"] in ("STOPPED", "COMPLETED")
        and result["source"] == m["source"] == "SIMULATED_EXOGENOUS",
        "unsupported result",
    )
    labels = [
        p.get("configuration", {}).get("journal", p["preset"])
        for p in result["results"]
    ]
    require(
        labels
        and all(NAME.fullmatch(n) for n in labels)
        and len(set(labels)) == len(labels),
        "unexpected configuration",
    )
    files = {f["file"]: f for f in result["files"]}
    require(
        len(files) == len(result["files"])
        and set(files) == {"cohort.jsonl.gz", *(n + ".jsonl.gz" for n in labels)},
        "unexpected input files",
    )
    members = protocol_members(m, commit)
    members.update(
        {"manifest.json": manifest, "result.json": result_bytes, **reports(m, result)}
    )
    if m.get("mode") == "held-out-selected":
        members["training-selection.json"] = pinned(run / "training-selection.json", m["selectionSha256"], 2 * 1024 * 1024)
    if "stop" in result:
        stop = encoded(result["stop"])
        members["stop.json"] = pinned(run / "stop.json", digest(stop))
    if "reviewSha256" in result:
        # The approval binds the compact report without its trailing digest field.
        with (run / "dry-run.json").open("rb") as src:
            raw = src.read(131073)
        require(len(raw) <= 131072, "oversized dry run")
        review = json.loads(raw)
        pin = review.pop("reviewSha256")
        require(
            pin == result["reviewSha256"] == digest(encoded(review)[:-1]),
            "review digest mismatch",
        )
        require(raw == encoded({**review, "reviewSha256": pin}), "noncanonical dry run")
        members["dry-run.json"] = raw
    scripts = ("bundle_report.py", "bundle_fixture.py", "reproduce_core.py")
    if verification == "release-replay":
        # Published reference ZIPs have external digest pins. Preserve their
        # original replay tools even when the current exporter learns a new
        # run mode. Never silently regenerate historical artifact bytes with
        # today's scripts or replace the published checksums.
        historical = pinned(ROOT / "infra/evidence/benchmark-export/stopped.zip", LEGACY_EXPORT_ARCHIVE_SHA256, 64 * 1024 * 1024)
        with zipfile.ZipFile(io.BytesIO(historical)) as source:
            for script in scripts:
                members["analysis/" + script] = source.read("analysis/" + script)
    else:
        for script in scripts:
            members["analysis/" + script] = (HERE / script).read_bytes()
    expected = {}
    for name in labels:
        file = name + ".jsonl.gz"
        entry = files[file]
        path = cache_journal(run, entry, cache)
        # Refuse new fields until their export contract has been reviewed.
        with gzip.open(path, "rb") as src:
            for row in json_lines(src):
                require(row["kind"] in TRACE_KINDS, "unexpected trace record")
                allowed_keys(row, TRACE_KEYS)
        key = "traces/" + file
        members[key] = path
        expected[key] = entry["sha256"]
    projected = cache / "offers.tmp"
    domain = offered_metadata(run, files["cohort.jsonl.gz"], result, projected)
    if include_payload:
        payloads = cache / "payloads.tmp"
        write_payloads(run, files["cohort.jsonl.gz"], payloads)
        members["fixtures/payloads.jsonl"] = payloads
    members["fixtures/offers.jsonl"] = projected
    members["fixtures/application.json"] = encoded(domain)
    (schema,) = domain["schemas"]
    require(schema["file"] == "BenchmarkOctets.v1.json", "unsupported fixture schema")
    members["fixtures/" + schema["file"]] = pinned(
        ROOT / "packages/config/schemas" / schema["file"], schema["sha256"]
    )

    members["bundle.json"] = encoded(
        {
            "format": "bb1-core-research-v1",
            "environment": "LOCAL_SIMULATION",
            "fork": "Prague/Electra",
            "sourceCommit": commit,
            "inputVerification": verification,
            "resultSha256": result_sha,
            "includesPayload": include_payload,
            "includesSignatures": False,
            "replications": 1,
            "externalReceipts": "NOT_APPLICABLE_SIMULATION",
            "archiveVerification": "NOT_MEASURED",
            "faultSeries": "NONE",
            "containerImages": "NOT_USED_NATIVE_NODE",
        }
    )
    members["README.md"] = (
        "# Повторение симуляции BlobBus\n\n"
        f"Используйте Node {m['node']} и pnpm из package.json. Исходная ревизия "
        f"{commit or 'определяется по runtimeSha256 в manifest.json'}. Распакуйте архив и выполните\n\n"
        "```sh\npython3 analysis/reproduce_core.py /path/to/BlobBus\n```\n\n"
        "Нужны Python 3.11+, checkout исходной версии и зависимости из закреплённого lockfile. "
        "Скрипт сверяет SHA-256, пересобирает runner, генерирует подписанный синтетический вход, "
        "проверяет все журналы и повторно сводит денежный учёт. Тестовые подписи создаёт генератор этой ревизии. "
        "Файл fixtures/offers.jsonl содержит метаданные предложений. "
        "Полные параметры и сумма подписанного входного файла сохранены в manifest.json и result.json. "
        "Замороженная матрица и профили комиссий находятся в study/apps/benchmark-runner/protocol/. "
        "В traces/ сохранены решения, хеши пакетов, модельные включения и финальность. "
        "Строки EVENT позволяют восстановить выборки задержек. В этой серии внешние клиенты Ethereum и архив объектов не участвовали.\n"
    ).encode()
    archive = cache / "bundle.tmp"
    sums = write_zip(archive, members, expected)
    archive.chmod(0o600)
    sha = sha256_file(archive)
    with archive.open("rb") as f:
        os.fsync(f.fileno())
    try:
        os.link(archive, output)
    except FileExistsError:
        require(
            not output.is_symlink() and sha256_file(output) == sha,
            "existing export differs",
        )
    fd = os.open(output.parent, os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    return {
        "usedParts": [sha + ".gz" for sha in expected.values()],
        "sha256": sha,
        "byteLength": str(archive.stat().st_size),
        "members": len(sums) + 1,
        "resultSha256": result_sha,
        "status": result["status"],
        "requiresPayloadScope": include_payload,
    }


def export_core(run, output, include_payload=False):
    run = run.resolve()
    require(
        not output.resolve().is_relative_to(run),
        "choose an output outside the immutable run",
    )
    cache = output.parent / ("." + output.name + ".parts")
    cache.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(cache, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        # Fixed private scratch names allow a process killed during ZIP writing
        # to resume without retaining a second, unreachable partial archive.
        scratch = [
            cache / name
            for name in ("journal.tmp", "offers.tmp", "bundle.tmp", "payloads.tmp")
        ]
        for path in scratch:
            path.unlink(missing_ok=True)
        try:
            result = assemble(run, output, cache, include_payload)
        finally:
            for path in scratch:
                path.unlink(missing_ok=True)
        # Keep the lock inode for simultaneous callers. Clean only this run's parts.
        for part in result.pop("usedParts"):
            (cache / part).unlink(missing_ok=True)
        return result
    finally:
        os.close(fd)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--include-payload", action="store_true")
    args = parser.parse_args()
    try:
        print(json.dumps(export_core(args.run, args.output, args.include_payload)))
    except (
        OSError,
        ValueError,
        KeyError,
        subprocess.CalledProcessError,
        EOFError,
    ) as exc:
        parser.exit(1, f"{exc}\n")
