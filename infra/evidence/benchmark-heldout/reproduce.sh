#!/bin/sh
# Rebuild the training runtime and replay the seven registered held-out cells.
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
cd "$root"
work=${1:?provide a persistent working directory for the replay}
mkdir -p "$work"
work=$(CDPATH='' cd -- "$work" && pwd)
release=3f7d8751e4ea287013162414e6e3dd0fda3b4c28
sha=b6f84097343f6b1850d41a19eda77ffe51b23c37fd05a1f9203af1cf9c009a5f
study=infra/evidence/benchmark-heldout
analysis=apps/benchmark-runner/analysis
checkout="$work/runtime"
if [ ! -d "$checkout" ]; then
    staging=$(mktemp -d "$work/.runtime-XXXXXX")
    git archive --output="$staging/source.tar" "$release"
    tar -xf "$staging/source.tar" -C "$staging"
    rm "$staging/source.tar"
    mv "$staging" "$checkout"
fi
(
    cd "$checkout"
    pnpm --filter @blobbus/benchmark-runner... install --frozen-lockfile
    pnpm --filter @blobbus/benchmark-runner build
)
mkdir -p "$work/tmp"
export TMPDIR="$work/tmp"
python3 -B "$analysis/heldout_release.py" registry > "$work/registry.json"
cmp "$study/registry.json" "$work/registry.json"
python3 - "$work/registry.json" > "$work/cells.txt" <<'PY'
import json, sys
for row in json.load(open(sys.argv[1]))["cells"]:
    print(row["scenario"], row["content"], row["fee"])
PY
while read -r scenario content fee; do
    python3 -B "$analysis/heldout_release.py" run "$work/registry.json" "$sha" \
        "$checkout" "$work/runs" "$scenario" "$content" "$fee"
done < "$work/cells.txt"
python3 -B "$analysis/pack_heldout.py" "$work/registry.json" "$sha" "$work/runs" "$work/evidence"
cmp "$study/verification.json" "$work/evidence/verification.json"
MPLBACKEND=Agg "${PLOT_PYTHON:-python3}" -B "$analysis/render_heldout.py" \
    "$work/registry.json" "$sha" "$work/runs" "$work/evidence"
cmp "$study/REPORT.md" "$work/evidence/REPORT.md"
