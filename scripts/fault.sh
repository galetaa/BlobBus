#!/usr/bin/env bash
# Local deterministic failure cases. Network finality and archive drills use their own qualified environments.
set -euo pipefail
cd "$(dirname "$0")/.."
pnpm --filter @blobbus/publisher --filter @blobbus/reader --filter @blobbus/demo-consumer --filter @blobbus/demo-producer run build
node --test apps/demo-producer/test/store.test.mjs apps/demo-consumer/test/consumer.test.mjs apps/demo-consumer/test/handler.test.mjs apps/demo-consumer/test/external-effect.test.mjs
# strace injects a writeback error only on the disposable consumer WAL.
node apps/demo-consumer/test/wal-sync-fault.mjs
# Each service gets a fresh cluster. Independent suites can use the same fixed fixtures and roles.
bash packages/db/test/postgres.sh ../../apps/publisher/test/admission.test.mjs
bash packages/db/test/postgres.sh ../../apps/reader/test/scanner.test.mjs ../../apps/reader/test/projection.test.mjs
# Both restart drills use the same pinned domain with different retained chain histories.
bash packages/db/test/postgres.sh ../../apps/reader/test/consumer-restart.mjs
bash packages/db/test/postgres.sh ../../apps/reader/test/reader-restart.mjs
