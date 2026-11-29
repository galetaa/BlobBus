#!/usr/bin/env bash
# Emit LCOV against the TypeScript source maps of the protocol and consumer path.
set -euo pipefail
cd "$(dirname "$0")/../.."
pnpm --filter @blobbus/demo-consumer run build >&2
node --enable-source-maps --experimental-test-coverage --test-reporter=lcov \
  '--test-coverage-include=**/packages/protocol/{src,node,dist}/**/*' \
  '--test-coverage-include=**/packages/config/{src,dist}/{envelope,node-envelopes}.*' \
  '--test-coverage-include=**/packages/sdk/{src,dist}/{consumer,consumer-transaction,deliveries}.*' \
  '--test-coverage-include=**/apps/demo-consumer/{src,dist}/*' \
  --test packages/protocol/test/*.test.mjs packages/config/test/manifest.test.mjs \
  apps/demo-consumer/test/*.test.mjs
