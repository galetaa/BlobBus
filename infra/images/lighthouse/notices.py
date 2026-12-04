"""Keep package license declarations and the notices distributed in their sources."""
import json
import shutil
import sys
from pathlib import Path

metadata = json.loads(Path(sys.argv[1]).read_text())
destination = Path(sys.argv[2])
destination.mkdir(parents=True, exist_ok=True)
packages = []
for package in sorted(metadata["packages"], key=lambda item: (item["name"], item["version"])):
    directory = Path(package["manifest_path"]).parent
    records = {
        file for file in directory.iterdir()
        if file.is_file() and file.name.lower().startswith(
            ("licence", "license", "copying", "notice", "copyright", "unlicense")
        )
    }
    if package.get("license_file"):
        records.add((directory / package["license_file"]).resolve(strict=True))
    for file in records:
        target = destination / package["name"] / package["version"]
        target.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file, target / file.name)
    packages.append({key: package[key] for key in ("name", "version", "license", "repository", "source")})
(destination / "packages.json").write_text(json.dumps(packages, sort_keys=True, indent=2) + "\n")
