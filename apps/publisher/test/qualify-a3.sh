#!/usr/bin/env bash
# Start the second publisher only after this reader applied the blob batch.
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${BB_DEVNET_DIR:?}" "${M0_EL:?}" "${M0_CL:?}"
test -s "$BB_DEVNET_DIR/second-payer" && test -s "$BB_DEVNET_DIR/manifest.json"
# The two installations need separate PostgreSQL clusters, receipts, leases and payer nonces.
subdir="$BB_DEVNET_DIR/second"
mkdir -p -m 700 "$subdir"
cp "$BB_DEVNET_DIR/second-payer" "$subdir/payer"
cp "$BB_DEVNET_DIR/manifest.json" "$subdir/manifest.json"
export BB_QUALIFY_SCENARIO=A3
# A fresh reader must keep the same runtime and SQLite across both phases.
# A previous completed run can be verified from its public artifacts offline.
if [[ -e "$BB_DEVNET_DIR/consumer-a2.json" ]]; then echo 'A3 requires a fresh combined A2/A3 run' >&2; exit 1; fi
bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs >"$BB_DEVNET_DIR/a3-observer.log" 2>&1 &
observer=$!
trap 'kill "$observer" 2>/dev/null || true' EXIT
for ((i=0; i<1200; i++)); do
  kill -0 "$observer" || { wait "$observer"; exit 1; }
  if [[ -s "$BB_DEVNET_DIR/publisher-a2.json" && -s "$BB_DEVNET_DIR/consumer-a2.json" ]]; then break; fi
  sleep 1
done
test -s "$BB_DEVNET_DIR/consumer-a2.json"
cp "$BB_DEVNET_DIR/publisher-a2.json" "$subdir/source-a2.json"
cp "$BB_DEVNET_DIR/signed-envelopes.json" "$subdir/source-envelopes.json"
BB_DEVNET_DIR="$subdir" bash apps/publisher/test/qualify-dispatch.sh
wait "$observer"
trap - EXIT
