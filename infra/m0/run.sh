#!/usr/bin/env bash
# Start a fresh, disposable EL/CL network. Keep evidence outside the enclave.
set -euo pipefail
cd "$(dirname "$0")"
if [[ $# == 0 ]]; then
  run_dir=$(node prepare-devnet.mts)
elif [[ $# == 1 && ( $1 == --applications || $1 == --sender-recovery || $1 == --release ) ]]; then
  run_dir=$(node prepare-devnet.mts --second-publisher)
else
  echo "Usage: run.sh [--applications|--sender-recovery|--release]" >&2
  exit 2
fi
enclave=$(basename "$run_dir" | tr '[:upper:]' '[:lower:]')
echo "Qualification directory: $run_dir" >&2
echo "Devnet: $enclave" >&2
cleanup() {
  rm -f -- "$run_dir/payer" "$run_dir/second-payer" "$run_dir/config.yaml"
  kurtosis enclave stop "$enclave" >&2 || true
}
trap cleanup EXIT
trap 'exit 143' TERM
trap 'exit 130' INT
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
if [[ $# == 1 ]]; then
  export BB_DEVNET_DIR="$run_dir"
  BB_GENESIS_HASH=$(curl -fsS --max-time 8 -H 'Content-Type: application/json' --data '{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["0x0",false]}' "$M0_EL" | jq -er '.result.hash')
  export BB_GENESIS_HASH
  artifact=../../contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json
  if [[ -n ${BB_TEST_INSTALLED_ROOT:-} ]]; then
    artifact="$BB_TEST_INSTALLED_ROOT/contracts/out/BlobBusRegistry.sol/BlobBusRegistry.json"
  else
    pnpm --dir ../.. --filter @blobbus/contracts build >&2
    pnpm --dir ../.. --filter @blobbus/chain... run build >&2
  fi
  node ../../contracts/scripts/deploy.mts "$artifact" >"$run_dir/deployment.json"
  node ../../contracts/scripts/verify.mts "$run_dir/deployment.json" "$run_dir/registry-observation.json" >&2
  export BB_DEPLOYMENT_MANIFEST_FILE="$run_dir/deployment.json"
  BB_DEPLOYMENT_MANIFEST_SHA256=$(sha256sum "$BB_DEPLOYMENT_MANIFEST_FILE" | cut -d ' ' -f 1)
  export BB_DEPLOYMENT_MANIFEST_SHA256
  export BB_TEST_LOCAL_PAYER_KEY_FILE="$run_dir/second-payer"
  BB_TEST_LOCAL_PAYER_ADDRESS=$(<"$run_dir/second-payer.address")
  export BB_TEST_LOCAL_PAYER_ADDRESS
  export BB_EL_URL_FILE="$run_dir/el" BB_CL_URL_FILE="$run_dir/cl"
  printf '%s' "$M0_EL" >"$BB_EL_URL_FILE"
  printf '%s' "$M0_CL" >"$BB_CL_URL_FILE"
  export BB_TEST_LOCAL_ELECTRA_RESULT="$run_dir/application.json"
  if [[ $1 == --release || -n ${BB_TEST_INSTALLED_ROOT:-} ]]; then
    node qualify.mts >"$run_dir/capabilities.json"
    cp "$artifact" "$run_dir/deployment-artifact.json"
  fi
  node ../../packages/ops/test/qualify-deployment.mjs "$1" >"$run_dir/result.tmp"
  if [[ -n ${BB_TEST_INSTALLED_ROOT:-} && $1 == --applications ]]; then
    tx=$(jq -er '.publication.occurrence.transactionHash' "$run_dir/application.json")
    python3 -B ../../scripts/release/capture-electra.py "$run_dir" "$tx" "$run_dir/publication.json.gz"
  fi
  if [[ $1 == --release ]]; then
    echo "Release profile: $run_dir/release-profile.json"
  else
    echo "Application evidence: $BB_TEST_LOCAL_ELECTRA_RESULT"
  fi
else
  node qualify.mts >"$run_dir/result.tmp"
fi
mv "$run_dir/result.tmp" "$run_dir/result.json"
echo "Evidence: $run_dir/result.json"
