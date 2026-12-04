"""Resolve a checksum-pinned Trivy release for the native Linux runner."""
import json
from pathlib import Path
import platform

LOCK = json.loads(Path(__file__).with_name("trivy.lock.json").read_text())


def native_platform():
    arch = {"x86_64": "amd64", "amd64": "amd64", "aarch64": "arm64", "arm64": "arm64"}.get(platform.machine())
    if platform.system() != "Linux" or arch is None:
        raise ValueError("PINNED_SCANNER_PLATFORM_UNAVAILABLE")
    return "linux/" + arch


def native_scanner():
    target = native_platform()
    return {**{k: v for k, v in LOCK.items() if k != "platforms"}, **LOCK["platforms"][target],
            "scannerPlatform": target}
