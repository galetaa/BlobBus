"""Common release bundle layout. Paths in a manifest always use POSIX syntax."""

import hashlib
import json
import os
import re
import stat
import subprocess
from pathlib import Path, PurePosixPath

ROOT = Path(__file__).resolve().parents[2]
FORMAT = "blobbus-release-candidate-v1"
SOURCE_ROOTS = [".node-version", ".github", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
             "tsconfig.base.json", "eslint.config.js", "apps", "contracts", "packages", "fixtures",
             "scripts", "docs", "appendices", "AGENTS.md", "SPEC_BASELINE.md",
             "README.md", "CHANGELOG.md"]
BENCHMARK_INPUTS = "scripts/release/benchmark-inputs.txt"
APPS = ["publisher", "reader", "dashboard", "demo-producer", "demo-consumer", "benchmark-runner"]
STORES = {"publisher", "reader", "control", "bb_cloud", "producer", "consumer", "direct"}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def save(path, data):
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def unique(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), "duplicate JSON member")
    return obj


def read(path):
    return json.loads(path.read_bytes(), object_pairs_hook=unique)


def path_name(name):
    require(isinstance(name, str) and bool(name) and "\\" not in name
            and all(c.isprintable() for c in name), "invalid member path")
    path = PurePosixPath(name)
    require(not path.is_absolute() and ".." not in path.parts and str(path) == name and name != ".",
            "invalid member path")
    return name


def members(base):
    require(base.is_dir() and not base.is_symlink(), "expected a bundle directory")
    result = {}
    for current, dirs, files in os.walk(base):
        for name in dirs:
            require(not (Path(current) / name).is_symlink(), "linked directory in bundle")
        for name in files:
            path = Path(current) / name
            require(stat.S_ISREG(path.lstat().st_mode), "non-regular bundle member")
            result[path_name(path.relative_to(base).as_posix())] = path
    return dict(sorted(result.items()))


def git(*args):
    return subprocess.check_output(["git", "-C", str(ROOT), *args])


def source_paths(commit):
    require(re.fullmatch("[0-9a-f]{40}", commit), "invalid source revision")
    infra = git("ls-tree", "-z", "--name-only", commit + ":infra").split(b"\0")
    paths = SOURCE_ROOTS + ["infra/" + path_name(name.decode()) for name in infra if name and name != b"evidence"]
    # Older candidates predate the packaged Benchmark Lab inputs.
    if git("ls-tree", commit, "--", BENCHMARK_INPUTS):
        inputs = git("show", commit + ":" + BENCHMARK_INPUTS).decode().splitlines()
        require(inputs and len(set(inputs)) == len(inputs), "empty or duplicate benchmark input")
        for name in inputs:
            require(re.fullmatch(r"infra/evidence/[A-Za-z0-9._/-]+", name), "invalid benchmark input path")
            paths.append(path_name(name))
    return paths


def source_files(commit):
    require(re.fullmatch("[0-9a-f]{40}", commit) and
            git("cat-file", "-t", commit).strip() == b"commit", "unknown source commit")
    output = git("ls-tree", "-rz", "--full-tree", commit, "--", *source_paths(commit))
    result = {}
    for entry in output.split(b"\0"):
        if not entry:
            continue
        meta, name = entry.split(b"\t", 1)
        path = path_name(name.decode())
        mode, kind, identifier = meta.decode().split()
        require(kind == "blob" and mode in ("100644", "100755"), "unsupported source member")
        result[path] = (identifier, mode == "100755")
    return result


def commit_file(path, oid):
    with path.open("rb") as handle:
        digest = hashlib.sha1(b"blob " + str(os.fstat(handle.fileno()).st_size).encode() + b"\0")
        for chunk in iter(lambda: handle.read(1024*1024), b""):
            digest.update(chunk)
    return digest.hexdigest() == oid


def file_index(base, exclude=()):
    return {name: sha(path) for name, path in members(base).items() if name not in exclude}


def index_hash(index):
    return hashlib.sha256(json.dumps(index, ensure_ascii=False, sort_keys=True,
                          separators=(",", ":")).encode()).hexdigest()


def trusted_node(script, *args):
    proc = subprocess.run(["node", ROOT / script, *args], cwd=ROOT, capture_output=True)
    require(proc.returncode == 0, "verification failed in " + script)
    return proc.stdout
