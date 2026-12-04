"""Pack or restore the exact historical modules used by the native transition test."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import tarfile

SOURCE_SHA = "2280dbd5525cf7c5a587f8f6545fd25d6e8dddce534f1b30753fbd2803e765e2"
MANIFEST_SHA = "9d2de3f1ec05543f18e879b9bd087aaa5e54c790fe8357ef0da7d1f00afa55b5"
COMMIT = "78ee25a045712d1d5334f5e93a2c5436db013a1f"
FIXTURE_SHA = "941d8e39e1ad872859166f2fcf538bfbc6e83191d53a51f320994583a5da3147"


def runtime_member(name):
    if not name.startswith(("source/packages/", "source/apps/publisher/",
                            "build/packages/", "build/apps/publisher/")):
        return False
    if name.startswith("build/"):
        return "/dist/" in name
    return name.endswith("/package.json") or "/migrations/" in name or "/schemas/" in name


def verified_members(source, expected_sha):
    with source.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != expected_sha:
            raise ValueError("historical archive checksum mismatch")
        f.seek(0)
        with tarfile.open(fileobj=f, mode="r:gz") as archive:
            manifest = archive.extractfile("./release.json").read()
            if hashlib.sha256(manifest).hexdigest() != MANIFEST_SHA:
                raise ValueError("historical manifest checksum mismatch")
            document = json.loads(manifest)
            if document["commit"] != COMMIT:
                raise ValueError("historical commit mismatch")
            expected = {name: sha for name, sha in document["files"].items() if runtime_member(name)}
            yield "release.json", manifest
            seen = set()
            for item in archive:
                name = item.name.removeprefix("./")
                if item.isdir() or not runtime_member(name):
                    continue
                path = PurePosixPath(name)
                if (not item.isfile() or path.as_posix() != name or ".." in path.parts
                        or not 0 <= item.size <= 32 * 1024**2 or name in seen):
                    raise ValueError("invalid historical member")
                data = archive.extractfile(item).read()
                if hashlib.sha256(data).hexdigest() != expected.get(name):
                    raise ValueError("historical member checksum mismatch")
                seen.add(name)
                yield name, data
            if seen != expected.keys():
                raise ValueError("incomplete historical workspace modules")


def pack(source, destination):
    with destination.open("xb") as file, gzip.GzipFile(filename="", fileobj=file, mode="wb", mtime=0) as stream:
        with tarfile.open(fileobj=stream, mode="w|", format=tarfile.GNU_FORMAT) as archive:
            for name, data in verified_members(source, SOURCE_SHA):
                member = tarfile.TarInfo("./" + name)
                member.size, member.mode = len(data), 0o600
                archive.addfile(member, io.BytesIO(data))


def restore(source, directory):
    files = {}
    for name, data in verified_members(source, FIXTURE_SHA):
        if name == "release.json":
            continue
        target = directory.joinpath(*PurePosixPath(name).parts[1:])
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with target.open("xb") as f:
            f.write(data)
        target.chmod(0o600)
        files[name] = hashlib.sha256(data).hexdigest()
    print(json.dumps({"format": "blobbus-historical-module-runtime-v1", "commit": COMMIT,
                      "archiveSha256": SOURCE_SHA, "moduleFixtureSha256": FIXTURE_SHA,
                      "manifestSha256": MANIFEST_SHA, "files": files,
                      "scope": "Exact retained publisher/database/workspace modules with current patched external dependencies"}))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["pack", "restore"])
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    args = parser.parse_args()
    (pack if args.action == "pack" else restore)(args.source, args.destination)
