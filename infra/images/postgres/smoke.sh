#!/usr/bin/env bash
# Validate only fresh, uniquely named disposable volumes. No external ports.
set -euo pipefail
image=${1:?Supply the local PostgreSQL image}
repo=$(cd "$(dirname "$0")/../../.." && pwd)
scratch=$(mktemp -d)
name="bb-pg-$(basename "$scratch" | tr '[:upper:]' '[:lower:]')"
volume="$name-data"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
mkdir "$scratch/roles"
chmod 755 "$scratch/roles"
for f in admin roles/{reader,publisher,migrator,control,intake_auth,job_auth}; do
  openssl rand -hex 32 > "$scratch/$f"
  chmod 444 "$scratch/$f"
done
docker volume create "$volume" >/dev/null
docker run -d --name "$name" --user 999:999 --read-only --cap-drop ALL \
  --security-opt no-new-privileges --network none \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m,mode=1777 \
  --tmpfs /var/run/postgresql:rw,nosuid,nodev,uid=999,gid=999,mode=0770 \
  -v "$volume:/var/lib/postgresql/data" -v "$scratch/admin:/run/secrets/db_admin:ro" \
  -v "$scratch/roles:/run/roles:ro" -v "$repo/infra/compose/installation.sql:/init/installation.sql:ro" \
  -v "$repo/infra/postgres:/init/bootstrap:ro" \
  -e POSTGRES_USER=bb_admin -e POSTGRES_DB=blobbus -e POSTGRES_PASSWORD_FILE=/run/secrets/db_admin \
  -e 'POSTGRES_INITDB_ARGS=--auth-local=scram-sha-256 --auth-host=scram-sha-256' \
  "$image" postgres -c unix_socket_permissions=0770 >/dev/null

# Use TCP, which only becomes available when the entrypoint finishes bootstrap.
admin() {
  docker exec "$name" sh -ec 'export PGPASSWORD="$(cat /run/secrets/db_admin)" PGUSER=bb_admin PGHOST=127.0.0.1 PGDATABASE=blobbus; exec "$@"' sh "$@"
}
ready() {
  for _ in {1..60}; do
    if admin psql -XqtAc 'SELECT 1' 2>/dev/null | grep -qx 1; then return; fi
    sleep 1
  done
  echo 'PostgreSQL readiness timeout' >&2
  return 1
}
ready
for _ in 1 2; do admin psql -Xq -v ON_ERROR_STOP=1 -f /init/installation.sql >/dev/null; done
admin psql -XqtAc "SELECT rolpassword LIKE 'SCRAM-SHA-256%' FROM pg_authid WHERE rolname='bb_admin'" | grep -qx t
if docker exec -e PGPASSWORD=wrong "$name" psql -w -h 127.0.0.1 -U bb_admin -d blobbus -c 'SELECT 1' >/dev/null 2>&1; then
  echo 'Invalid SCRAM credential accepted' >&2; exit 1
fi
admin psql -Xq -v ON_ERROR_STOP=1 -c "CREATE TABLE public.smoke(id integer PRIMARY KEY); INSERT INTO public.smoke VALUES(197);"
admin sh -ec 'pg_dump -Fc -f /tmp/blobbus.dump; createdb blobbus_restore; pg_restore --exit-on-error -d blobbus_restore /tmp/blobbus.dump'
admin psql -d blobbus_restore -XqtAc 'SELECT id FROM public.smoke' | grep -qx 197
docker restart -t 15 "$name" >/dev/null
ready
admin psql -XqtAc 'SELECT id FROM public.smoke' | grep -qx 197
echo 'PostgreSQL SCRAM, SQL installation, dump/restore and restart passed'
