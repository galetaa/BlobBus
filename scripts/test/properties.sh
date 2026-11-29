#!/usr/bin/env bash
set -euo pipefail

if (( $# > 1 )); then
  echo 'Usage: pnpm test:property [new-report-directory]' >&2
  exit 2
fi
if (( $# )); then
  mkdir -- "$1"
  reports=$(cd -- "$1" && pwd)
else
  reports=$(mktemp -d "${TMPDIR:-/tmp}/blobbus-properties.XXXXXXXX")
fi
printf 'Property reports: %s\n' "$reports"
pnpm protocol:properties --cases 128 --output "$reports/identity.json"
pnpm bench:fee-prefix-properties --cases 64 --output "$reports/fee-prefix.json"
pnpm scheduler:properties --cases 128 --output "$reports/stream-share.json"
pnpm wire:properties --suite codec --cases 128 --output "$reports/codec.json"
pnpm wire:properties --suite api --cases 128 --output "$reports/api.json"
pnpm consumer:properties --episodes 4 --output "$reports/consumer.json"
