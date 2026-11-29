#!/usr/bin/env bash
# T-NFR-001 and T-NFR-002 use separate disposable PostgreSQL clusters.
set -euo pipefail

suite=${1:-all}
if [[ $# -gt 2 || ( "$suite" != all && "$suite" != admission && "$suite" != scheduler ) ]]; then
  echo 'Usage: pnpm test:nfr [all|admission|scheduler] [new-report-directory]' >&2
  exit 2
fi
if (( $# == 2 )); then
  mkdir -- "$2"
  reports=$(cd -- "$2" && pwd)
else
  reports=$(mktemp -d "${TMPDIR:-/tmp}/blobbus-nfr.XXXXXXXX")
fi
printf 'Performance reports: %s\n' "$reports"
pnpm --silent --filter '@blobbus/publisher...' run build
status=0
if [[ "$suite" != scheduler ]]; then
  BB_TEST_PG_PROFILE=1 BB_NFR_OUTPUT="$reports/admission.json" \
    bash packages/db/test/postgres.sh ../../apps/publisher/test/admission-profile.mjs || status=1
fi
if [[ "$suite" != admission ]]; then
  BB_NFR_OUTPUT="$reports/scheduler.json" \
    bash packages/db/test/postgres.sh ../../apps/publisher/test/full-tick-profile.mjs || status=1
fi
exit "$status"
