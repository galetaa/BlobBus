#!/usr/bin/env bash
# Start a fresh, disposable EL/CL network. Keep evidence outside the enclave.
set -euo pipefail
cd "$(dirname "$0")"
run_dir=$(node prepare-devnet.mts)
enclave=$(basename "$run_dir" | tr '[:upper:]' '[:lower:]')
echo "Qualification directory: $run_dir" >&2
echo "Devnet: $enclave" >&2
cleanup() {
  rm -f -- "$run_dir/payer"
  kurtosis enclave stop "$enclave" >&2 || true
}
trap cleanup EXIT
kurtosis run --enclave "$enclave" --args-file "$run_dir/config.yaml" \
  github.com/ethpandaops/ethereum-package@5.0.1 2>&1 |
  # Upstream genesis diagnostics can include credentials. Save only service names.
  sed -nE "s/^Adding service with name '([a-zA-Z0-9_-]+)'.*$/Starting service \1/p" >"$run_dir/devnet.log"
export M0_KEY_FILE="$run_dir/payer"
M0_EL="http://127.0.0.1:$(kurtosis port print --format number "$enclave" el-1-geth-lighthouse rpc)"
M0_CL="http://127.0.0.1:$(kurtosis port print --format number "$enclave" cl-1-lighthouse-geth http)"
export M0_EL M0_CL
# Wait for the first consensus block carrying a live execution payload.
for ((n=0; n<90; n++)); do
  if curl -fsS --max-time 5 "$M0_CL/eth/v2/beacon/blocks/head" 2>/dev/null |
    jq -e '.version == "electra" and (.execution_optimistic == false) and (.data.message.body.execution_payload.block_number | tonumber > 0)' >/dev/null; then
    break
  fi
  sleep 2
done
if (( n == 90 )); then
  echo "Timed out waiting for an Electra execution payload" >&2
  exit 1
fi
node qualify.mts >"$run_dir/result.tmp"
mv "$run_dir/result.tmp" "$run_dir/result.json"
echo "Evidence: $run_dir/result.json"
