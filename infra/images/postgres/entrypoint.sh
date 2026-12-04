#!/bin/sh
set -eu
# Existing glibc databases can start on musl while reading indexes with incompatible collations.
case "${1:-}" in
  postgres|-*)
    if [ -f "$PGDATA/PG_VERSION" ] && [ "$(cat "$PGDATA/.blobbus-storage-format" 2>/dev/null || true)" != "postgres-17-alpine-musl-v1" ]; then
      echo 'Existing PostgreSQL volume requires a verified logical migration to a fresh Alpine volume.' >&2
      exit 1
    fi
    ;;
esac
exec /usr/local/bin/docker-entrypoint.sh "$@"
