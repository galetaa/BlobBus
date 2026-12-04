#!/usr/bin/env bash
# Exercise a logical migration and the physical-volume interlock on disposable clusters.
set -euo pipefail
candidate=${1:?Supply the local PostgreSQL image}
legacy=postgres:17.12-bookworm@sha256:1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7
scratch=$(mktemp -d)
name="bb-pg-migrate-$(basename "$scratch" | tr '[:upper:]' '[:lower:]')"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$name-old" "$name-new" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
openssl rand -hex 32 > "$scratch/admin"
chmod 444 "$scratch/admin"
docker volume create "$name-old" >/dev/null
docker volume create "$name-new" >/dev/null
start() {
  docker run -d --name "$name" --network none --user 999:999 --read-only --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:rw,mode=1777 \
    --tmpfs /var/run/postgresql:rw,uid=999,gid=999,mode=0770 \
    -v "$2:/var/lib/postgresql/data" -v "$scratch/admin:/run/admin:ro" \
    -e POSTGRES_USER=bb_admin -e POSTGRES_DB=blobbus -e POSTGRES_PASSWORD_FILE=/run/admin \
    -e 'POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256' \
    "$1" postgres >/dev/null
}
stop() {
  docker stop -t 15 "$name" >/dev/null
  docker rm "$name" >/dev/null
}
db() {
  docker exec -i "$name" sh -ec 'export PGPASSWORD="$(cat /run/admin)" PGHOST=127.0.0.1 PGUSER=bb_admin PGDATABASE=blobbus; exec "$@"' sh "$@"
}
ready() {
  for _ in {1..60}; do
    if db psql -XqtAc 'SELECT 1' 2>/dev/null | grep -qx 1; then return; fi
    sleep 1
  done
  echo 'PostgreSQL readiness timeout' >&2
  return 1
}
verify() {
  db psql -XqtAc "SELECT string_agg(label, ',' ORDER BY id) FROM archive" | grep -qx 'ä,B,a,z'
  db psql -XqtAc "SELECT indisvalid FROM pg_index WHERE indexrelid='archive_label_key'::regclass" | grep -qx t
}
start "$legacy" "$name-old"
ready
db psql -Xq -v ON_ERROR_STOP=1 -c "CREATE TABLE archive(id integer PRIMARY KEY, label text UNIQUE); INSERT INTO archive VALUES (1,'ä'),(2,'B'),(3,'a'),(4,'z');"
db pg_dump -Fc > "$scratch/database.dump"
stop
start "$candidate" "$name-old"
test "$(docker wait "$name")" = 1
docker logs "$name" 2>&1 | grep -Fq 'requires a verified logical migration'
docker rm "$name" >/dev/null
start "$candidate" "$name-new"
ready
db pg_restore --exit-on-error -d blobbus < "$scratch/database.dump"
verify
stop
start "$legacy" "$name-old"
ready
verify
echo 'PostgreSQL old volume refused, logical migration verified, original reopened'
