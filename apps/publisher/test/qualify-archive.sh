#!/usr/bin/env bash
# Run through packages/archive/test/with-minio.mjs, after the qualified A2 publisher and reader have exited.
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${BB_DEVNET_DIR:?}" "${BB_ARCHIVE_CONFIG_FILE:?}" "${BB_ARCHIVE_CREDENTIAL_FILE:?}" "${BB_ARCHIVE_WRITER_KEY_FILE:?}"
test -s "$BB_DEVNET_DIR/publisher-a2.json" && test -s "$BB_DEVNET_DIR/consumer-a2.json"
pnpm --filter @blobbus/reader build
bin=$(pg_config --bindir)
source_data="$BB_DEVNET_DIR/dispatch-pg"
if "$bin/pg_ctl" -D "$source_data" status >/dev/null; then echo 'Publisher journal must be stopped before this qualification' >&2; exit 1; fi
# Each run targets a fresh bucket. Replay a cold copy of the original journal
# so prior archive receipts can never be mistaken for writes to this bucket.
archive_run=$(mktemp -d)
data="$archive_run/data"
cleanup(){
  if [[ -f "$data/postmaster.pid" ]]; then "$bin/pg_ctl" -D "$data" -m fast -w stop >/dev/null; fi
  rm -r -- "$archive_run"
}
trap cleanup EXIT
cp -a --reflink=auto "$source_data" "$data"
export PGHOST="$archive_run" PGPORT=5432 PGUSER=bb_qual_admin PGDATABASE=postgres
"$bin/pg_ctl" -D "$data" -l "$archive_run/pg.log" -o "-k $PGHOST -c listen_addresses='' -c unix_socket_permissions=0700" -w start >/dev/null
export BB_CONTEXT_ID=$(psql -AtXqc 'SELECT id FROM publisher.contexts')
export BB_PUBLISHER_DB_URL_FILE="$archive_run/pg-url"
printf 'postgresql://bb_qual_publisher@localhost/postgres?host=%s' "$PGHOST" >"$BB_PUBLISHER_DB_URL_FILE"
export BB_APP_MANIFEST_FILE="$BB_DEVNET_DIR/dispatch-app.json"
export BB_DEPLOYMENT_MANIFEST_FILE="$BB_DEVNET_DIR/manifest.json"
export BB_DEPLOYMENT_MANIFEST_SHA256=$(sha256sum "$BB_DEPLOYMENT_MANIFEST_FILE" | cut -d' ' -f1)
export BB_APP_MANIFEST_SHA256=$(sha256sum "$BB_APP_MANIFEST_FILE" | cut -d' ' -f1)
export BB_SCHEMA_DIR="$PWD/packages/config/schemas"
cli=apps/publisher/dist/cli.js
# All captured blobs must survive an unavailable writer and a later process restart.
BB_ARCHIVE_WRITER_KEY_FILE="$BB_ARCHIVE_CREDENTIAL_FILE" node "$cli" archive-tick | jq -e '.state=="RETRY"' >/dev/null
for ((i=0;i<90;i++)); do
  node "$cli" archive-tick > "$BB_DEVNET_DIR/last-archive-tick.json"
  if [[ $(psql -AtXqc "SELECT count(*) FROM publisher.archive_jobs WHERE state<>'AVAILABLE'") == 0 ]]; then break; fi
  sleep 1
done
psql -AtXqc "SELECT json_agg(json_build_object('batchId',content_id,'state',state,'attempts',attempts::text,'sha256',encode(object_sha256,'hex'),'verifiedAt',verified_at) ORDER BY content_id) FROM publisher.archive_jobs" > "$BB_DEVNET_DIR/publisher-archive.json"
jq -e 'length>0 and all(.[];.state=="AVAILABLE") and any(.[];(.attempts|tonumber)>1)' "$BB_DEVNET_DIR/publisher-archive.json" >/dev/null
"$bin/pg_ctl" -D "$data" -m fast -w stop >/dev/null
BB_QUALIFY_SCENARIO=A8 bash packages/db/test/postgres.sh ../../apps/reader/test/qualify-consumer.mjs
