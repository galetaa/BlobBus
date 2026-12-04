#!/bin/sh
set -eu
image=${1:?expected a local genesis generator image}
# Docker removes the fresh anonymous data/config volumes together with the container.
docker run --rm --network none \
    -e NUMBER_OF_VALIDATORS=64 -e MIN_GENESIS_ACTIVE_VALIDATOR_COUNT=64 \
    -e ELECTRA_FORK_EPOCH=0 -e GENESIS_TIMESTAMP=1730000000 \
    -e CHAIN_ID=4311928 -e SLOT_DURATION_IN_SECONDS=6 \
    --entrypoint /bin/bash "$image" -euo pipefail -c '
        ./entrypoint.sh all > /tmp/genesis.log
        cd /data/metadata
        jq -e ".config.chainId == 4311928 and .config.pragueTime == 0 and
            .config.blobSchedule.prague.max == 9" genesis.json >/dev/null
        echo "e13067a32d7ff1ac330d0ede43f9af25a33ee59d97bcba36576535f4f33631d3  genesis.ssz" | sha256sum -c -
        [[ $(cat genesis_validators_root.txt) == 0xe38f0731f47307d936c408de9d38a0706247d1652b2f712a5b2a4e85fc54dff1 ]]
        [[ $(cat deposit_contract_block_hash.txt) == 0xfd85d667a770a159885b1f16cef6bf099388b79f00f42b61ec3184f7aa634789 ]]
        state=/data/parsed/parsedConsensusGenesis.json
        jq -e --arg block "$(cat deposit_contract_block_hash.txt)" \
            "(.validators | length) == 64 and .latest_execution_payload_header.block_hash == \$block" "$state" >/dev/null
        # Independently derive the first validator using the bundled validator CLI.
        source /defaults/defaults.env
        first=$(eth2-val-tools pubkeys --validators-mnemonic "$EL_AND_CL_MNEMONIC" --source-min 0 --source-max 1)
        [[ ${first#0x} == $(jq -r ".validators[0].pubkey | ltrimstr(\"0x\")" "$state") ]]
        [[ $(wc -c < /data/jwt/jwtsecret) == 66 ]]
        test -s besu.json && test -s chainspec.json
        echo "Electra genesis verified with 64 validators."
    '
