"""Issue a separate candidate manifest for a verified build and deployment profile."""
import argparse
import json
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from bundle import file_index, read, require, save, sha, trusted_node
from prepare import publish
from verify import verify_candidate


def configure(base, pin, config, dest):
    require(not dest.exists() and not dest.is_symlink(), "output already exists")
    require(not dest.resolve().is_relative_to(base), "output inside source bundle")
    checked = verify_candidate(base, pin)
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".candidate-config-", dir=dest.parent) as tmp:
        stage = Path(tmp)
        candidate = stage / "bundle"
        candidate.mkdir()
        for name in ("source", "build", "inventory"):
            shutil.copytree(base / name, candidate / name)
        shutil.copy2(base / "migrations.json", candidate / "migrations.json")
        snapshot = json.loads(trusted_node("packages/ops/src/config-snapshot-cli.ts", "create",
                                           "--config", config, "--output", stage))
        Path(snapshot.pop("path")).rename(candidate / "configuration")
        manifest = read(base / "release.json")
        require(sha(base / "release.json") == pin, "original manifest changed")
        files = file_index(candidate)
        def immutable(index):
            return {name: digest for name, digest in index.items() if not name.startswith("configuration/")}
        require(immutable(files) == immutable(manifest["files"]), "non-configuration members changed")
        manifest.update(configuration=snapshot, files=files)
        save(candidate / "release.json", manifest)
        new_pin = sha(candidate / "release.json")
        result = verify_candidate(candidate, new_pin)
        require(result["buildSha256"] == checked["buildSha256"], "build changed")
        publish(candidate, dest)
        return {"state": "PREPARED", "bundle": str(dest), "sourceManifestSha256": pin, **result}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bundle", type=Path, required=True)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args(sys.argv[2:] if sys.argv[1:2] == ["--"] else None)
    try:
        print(json.dumps(configure(args.bundle.resolve(), args.sha256, args.config.resolve(), args.output.absolute())))
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
