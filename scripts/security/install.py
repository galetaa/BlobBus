"""Install one pinned Linux/amd64 scanner without executing a remote install script."""
import argparse
import hashlib
import io
import json
import os
import platform
import tarfile
import urllib.request
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    lock = json.loads(Path(__file__).with_name("trivy.lock.json").read_text())
    if platform.system() != "Linux" or platform.machine() not in ("x86_64", "amd64"):
        raise ValueError("PINNED_SCANNER_PLATFORM_UNAVAILABLE")
    with urllib.request.urlopen(lock["url"], timeout=30) as response:
        archive = response.read(100_000_001)
    if len(archive) > 100_000_000 or hashlib.sha256(archive).hexdigest() != lock["archiveSha256"]:
        raise ValueError("SCANNER_ARCHIVE_CHECKSUM_MISMATCH")
    with tarfile.open(fileobj=io.BytesIO(archive)) as source:
        entry = source.getmember("trivy")
        if not entry.isfile() or entry.size > 250_000_000:
            raise ValueError("INVALID_SCANNER_ARCHIVE")
        executable = source.extractfile(entry).read()
    if hashlib.sha256(executable).hexdigest() != lock["binarySha256"]:
        raise ValueError("SCANNER_BINARY_CHECKSUM_MISMATCH")
    args.output.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o755)
    with os.fdopen(fd, "wb") as destination:
        destination.write(executable)
        destination.flush()
        os.fsync(destination.fileno())
    print(json.dumps({"state": "INSTALLED", "version": lock["version"], "sha256": lock["binarySha256"]}))


if __name__ == "__main__":
    main()
