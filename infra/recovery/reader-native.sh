#!/usr/bin/env bash
# REQ-OPS-041 / RB-11. A new reader-only cluster; no source DB connection,
# publisher schema, payer material or producer signer is inherited by the worker.
set -euo pipefail
umask 077
stage=$1
[[ $stage = /* && -d $stage && ! -L $stage && -O $stage && $(stat -c %a "$stage") == 700 ]]
[[ -f "$stage/input.json" && ! -L "$stage/input.json" && ! -e "$stage/data" ]]
transport=${BB_PG_RESTORE_TRANSPORT:-unix}
[[ $transport == unix || $transport == tcp ]]
script_dir=$(cd "$(dirname "$0")" && pwd)
bin=$(pg_config --bindir)
target_env=(env -i PATH="$PATH" HOME="$stage" LC_ALL=C PGHOST="$stage/data" PGPORT=5432 PGUSER=bb_rebuild_admin PGDATABASE=postgres PGCONNECT_TIMEOUT=5)
sql=("$bin/psql" -XqAtw -v ON_ERROR_STOP=1)
# The destination can exceed sockaddr_un.sun_path. Keep only the temporary
# listener at a short private path, outside the restored data directory.
socket_dir=''
socket_args=()
stop_cluster(){
  if [[ -f "$stage/data/postmaster.pid" ]]; then
    "${target_env[@]}" "$bin/pg_ctl" -D "$stage/data" -m fast -w stop >/dev/null
  fi
}
cleanup(){
  stop_cluster
  if [[ -d "$stage/data" ]]; then
    cat > "$stage/data/pg_hba.conf" <<'HBA'
local all all reject
host all all 0.0.0.0/0 reject
host all all ::0/0 reject
HBA
  fi
  rm -f -- "$stage/admin.password" "$stage/admin.pgpass" "$stage/input.json" "$stage/postgres.log"
  if [[ -n $socket_dir ]]; then rmdir -- "$socket_dir"; socket_dir=''; fi
}
trap cleanup EXIT
init_flags=(--auth-local=trust --auth-host=scram-sha-256)
if [[ $transport == tcp ]]; then
  openssl rand -hex 32 > "$stage/admin.password"
  target_port=$(node --input-type=module -e "import net from 'node:net'; const server=net.createServer(); server.listen(0,'127.0.0.1',()=>{console.log(server.address().port);server.close()})")
  printf '127.0.0.1:%s:*:bb_rebuild_admin:%s\n' "$target_port" "$(cat "$stage/admin.password")" > "$stage/admin.pgpass"
  target_env+=(PGHOST=127.0.0.1 PGPORT="$target_port" PGPASSFILE="$stage/admin.pgpass" PGREQUIREAUTH=scram-sha-256 PGSSLMODE=disable PGGSSENCMODE=disable)
  init_flags+=(--pwfile="$stage/admin.password")
fi
"${target_env[@]}" "$bin/initdb" -D "$stage/data" -U bb_rebuild_admin --no-locale --encoding=UTF8 "${init_flags[@]}" >/dev/null
if [[ $transport == tcp ]]; then
  cat >> "$stage/data/postgresql.conf" <<CONF
listen_addresses='127.0.0.1'
unix_socket_directories=''
port=$target_port
CONF
  cat > "$stage/data/pg_hba.conf" <<'HBA'
local all all reject
host all bb_rebuild_admin,bb_rebuild_runtime 127.0.0.1/32 scram-sha-256
host all all 0.0.0.0/0 reject
host all all ::0/0 reject
HBA
else
  socket_dir=$(mktemp -d /tmp/blobbus-pg.XXXXXXXX)
  target_env+=(PGHOST="$socket_dir")
  socket_args=(-o "-k $socket_dir")
  cat >> "$stage/data/postgresql.conf" <<'CONF'
listen_addresses=''
unix_socket_directories='.'
unix_socket_permissions=0700
port=5432
CONF
fi
"${target_env[@]}" "$bin/pg_ctl" -D "$stage/data" -l "$stage/postgres.log" "${socket_args[@]}" -w start >/dev/null
"${target_env[@]}" "${sql[@]}" <<'SQL'
CREATE ROLE bb_migrator NOLOGIN;
CREATE ROLE bb_reader NOLOGIN;
SQL
"${target_env[@]}" "$bin/createdb" -w --template=template0 --owner=bb_migrator bb_rebuild
target_env+=(PGDATABASE=bb_rebuild)
"${target_env[@]}" "${sql[@]}" <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA reader AUTHORIZATION bb_migrator;
GRANT USAGE ON SCHEMA reader TO bb_reader;
SQL
"${target_env[@]}" BB_READER_REBUILD_INPUT="$stage/input.json" node --experimental-strip-types "$script_dir/../../packages/ops/src/reader-rebuild-worker.ts"
# A terminal FAILED/INCOMPLETE observation is retained too, but no outcome leaves
# a running cluster or reusable administrative credential behind.
"${target_env[@]}" "${sql[@]}" -c 'ALTER ROLE bb_rebuild_admin PASSWORD NULL NOLOGIN' >/dev/null
stop_cluster
cleanup
trap - EXIT
[[ -f "$stage/result.json" && ! -L "$stage/result.json" ]]
printf '{"state":"STOPPED","networkAccess":"DENY_ALL","publisherDatabaseAccess":false}\n'
