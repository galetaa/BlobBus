#!/usr/bin/env bash
# The outer MinIO harness supplied a new isolated destination. Launch a second
# server and a socket-only PostgreSQL for the reader's source inventory.
set -euo pipefail
export BB_ARCHIVE_SECONDARY_CONFIG_FILE="$BB_ARCHIVE_CONFIG_FILE"
export BB_ARCHIVE_BACKUP_WRITER_KEY_FILE="$BB_ARCHIVE_WRITER_KEY_FILE"
export BB_TEST_BACKUP_READER_KEY_FILE="$BB_ARCHIVE_CREDENTIAL_FILE"
node packages/archive/test/with-minio.mjs bash packages/db/test/postgres.sh ../../apps/reader/test/dr/backup-range.mjs
