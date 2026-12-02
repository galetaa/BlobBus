#!/usr/bin/env bash
# Each exercise owns a new cluster: full-store snapshots cannot share fixture contexts.
set -euo pipefail
cd "$(dirname "$0")/../.."
pnpm --silent --filter '@blobbus/publisher...' --filter '@blobbus/reader...' --filter '@blobbus/demo-producer...' --filter '@blobbus/demo-consumer...' run build
pnpm --filter @blobbus/dashboard exec tsc -b
bash packages/db/test/postgres.sh ../ops/test/legacy-restore.integration.mjs
bash packages/db/test/postgres.sh ../ops/test/recovery-prefix.integration.mjs
bash packages/db/test/postgres.sh ../ops/test/reader-rebuild.integration.mjs
bash packages/db/test/postgres.sh ../../apps/dashboard/test/reader-recovery.mjs
bash packages/db/test/postgres.sh ../ops/test/release-transition.integration.mjs
