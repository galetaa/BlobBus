#!/bin/sh
set -eu
umask 077
printf '%s\n' postgres-17-alpine-musl-v1 > "$PGDATA/.blobbus-storage-format"
