#!/usr/bin/env bash
# Internal helper. The caller creates private scratch directories and verifies
# the authenticated dump before passing it to restore.
set -euo pipefail
umask 077
action=$1
dump_dir=$2
stage=$3
store=${4:-postgres}
case "$store" in
  postgres) owner=bb_migrator; schemas=(control publisher reader); bootstrap=bootstrap.sql ;;
  cloud) owner=bb_cloud_migrator; schemas=(bb_cloud); bootstrap=cloud-roles.sql ;;
  *) exit 2 ;;
esac
schema_list=$(IFS=,; echo "${schemas[*]}")
script_dir=$(cd "$(dirname "$0")" && pwd)
bin=$(pg_config --bindir)
base=(env -i PATH="$PATH" HOME="$stage" LC_ALL=C)
sql=("$bin/psql" -XqAtw -v ON_ERROR_STOP=1)
fingerprint(){
  local source_snapshot=$1
  shift
  {
    echo 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;'
    if [[ -n $source_snapshot ]]; then echo "SET TRANSACTION SNAPSHOT '$source_snapshot';"; fi
    echo "SET LOCAL ROLE $owner;"
    cat "$script_dir/pg-content.sql"
    if [[ $store == cloud ]]; then cat "$script_dir/cloud-policies.sql"; fi
    echo 'COMMIT;'
  } | "$@" "${sql[@]}" -v schema_list="$schema_list" | sha256sum | cut -d ' ' -f1
}
capture(){
  : "${PGHOST:?source host required}" "${PGDATABASE:?source database required}" "${PGUSER:?source login required}"
  [[ $PGDATABASE =~ ^[a-zA-Z0-9_-]+$ && $PGUSER =~ ^[a-zA-Z0-9_.-]+$ ]]
  [[ ${PGPORT:-5432} =~ ^[0-9]{1,5}$ && ${PGPORT:-5432} -ge 1 && ${PGPORT:-5432} -le 65535 ]]
  source_env=("${base[@]}" PGHOST="$PGHOST" PGPORT="${PGPORT:-5432}" PGUSER="$PGUSER" PGDATABASE="$PGDATABASE" PGCONNECT_TIMEOUT=5)
  if [[ $store == cloud ]]; then
    [[ $PGHOST =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ && ${PGSSLROOTCERT:-} = /* && -f $PGSSLROOTCERT && -n ${PGPASSFILE:-} ]]
    source_env+=(PGSSLROOTCERT="$PGSSLROOTCERT" PGSSLMODE=verify-full PGGSSENCMODE=disable)
  elif [[ $PGHOST == 127.0.0.1 ]]; then
    # A native loopback connection is useful on hosts without Unix sockets.
    # Require a private credential and prove SCRAM at the libpq boundary;
    # an accidentally configured host-trust rule must never qualify.
    [[ -n ${PGPASSFILE:-} ]]
    source_env+=(PGREQUIREAUTH=scram-sha-256 PGSSLMODE=disable PGGSSENCMODE=disable)
  else
    [[ $PGHOST = /* ]]
  fi
  if [[ -n ${PGPASSFILE:-} ]]; then
    [[ $PGPASSFILE = /* && -f $PGPASSFILE && ! -L $PGPASSFILE && -O $PGPASSFILE && $(stat -c %a "$PGPASSFILE") =~ ^[46]00$ ]]
    source_env+=(PGPASSFILE="$PGPASSFILE")
  fi
  # Keep the exporting transaction open until pg_dump and the reference digest
  # have both imported the same snapshot. The parent closes stdin on exit.
  coproc SOURCE_TX { "${source_env[@]}" "${sql[@]}"; }
  source_pid=$SOURCE_TX_PID
  read_fd=${SOURCE_TX[0]}
  write_fd=${SOURCE_TX[1]}
  cat >&"$write_fd" <<SQL
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL ROLE $owner;
SELECT pg_export_snapshot() || ' ' || to_char(statement_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
SQL
  read -r snapshot cutoff <&"$read_fd"
  [[ $snapshot =~ ^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$ ]]
  schema_flags=()
  for schema in "${schemas[@]}"; do schema_flags+=("--schema=$schema"); done
  "${source_env[@]}" "$bin/pg_dump" -w --role="$owner" --format=custom --strict-names \
    "${schema_flags[@]}" --snapshot="$snapshot" --file="$dump_dir/store.dump"
  expected=$(fingerprint "$snapshot" "${source_env[@]}")
  echo 'ROLLBACK;' >&"$write_fd"
  exec {write_fd}>&-
  wait "$source_pid"
  printf '{"cutoff":"%s","logicalSha256":"%s"}\n' "$cutoff" "$expected"
}
if [[ $action == capture ]]; then
  capture
  exit 0
fi
[[ $action == restore ]]
transport=${BB_PG_RESTORE_TRANSPORT:-unix}
[[ $transport == unix || $transport == tcp ]]
target_env=("${base[@]}" PGHOST="$stage/data" PGPORT=5432 PGUSER=bb_restore_admin PGDATABASE=postgres)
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
  if [[ -n $socket_dir ]]; then rmdir -- "$socket_dir"; socket_dir=''; fi
  rm -f -- "$stage/restore.password" "$stage/restore.pgpass"
}
trap cleanup EXIT
init_flags=(--auth-local=trust --auth-host=scram-sha-256)
if [[ $transport == tcp ]]; then
  openssl rand -hex 32 > "$stage/restore.password"
  target_port=$(node --input-type=module -e "import net from 'node:net'; const server=net.createServer(); server.listen(0,'127.0.0.1',()=>{console.log(server.address().port);server.close()})")
  printf '127.0.0.1:%s:*:bb_restore_admin:%s\n' "$target_port" "$(cat "$stage/restore.password")" > "$stage/restore.pgpass"
  target_env+=(PGHOST=127.0.0.1 PGPORT="$target_port" PGPASSFILE="$stage/restore.pgpass" PGREQUIREAUTH=scram-sha-256 PGSSLMODE=disable PGGSSENCMODE=disable)
  init_flags+=(--pwfile="$stage/restore.password")
fi
"${target_env[@]}" "$bin/initdb" -D "$stage/data" -U bb_restore_admin --no-locale --encoding=UTF8 "${init_flags[@]}" >/dev/null
if [[ $transport == tcp ]]; then
  cat >> "$stage/data/postgresql.conf" <<CONF
listen_addresses='127.0.0.1'
unix_socket_directories=''
port=$target_port
CONF
  cat > "$stage/data/pg_hba.conf" <<'HBA'
local all all reject
host all bb_restore_admin,bb_restore_probe 127.0.0.1/32 scram-sha-256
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
# Bootstrap cluster roles in the maintenance database. The restored database
# itself starts empty and all restored objects are created as bb_migrator.
"${target_env[@]}" "${sql[@]}" -f "$script_dir/../postgres/$bootstrap" >/dev/null
"${target_env[@]}" "$bin/createdb" -w --template=template0 --owner="$owner" bb_drill
target_env+=(PGDATABASE=bb_drill)
"${target_env[@]}" "$bin/pg_restore" -w --exit-on-error --single-transaction --no-owner --role="$owner" -d bb_drill "$dump_dir/store.dump"
if [[ $store == cloud ]]; then
  "${target_env[@]}" node "$script_dir/../../packages/ops/src/verify-restored-cloud.mjs"
  migration_info='{"publisher":false,"reader":false,"control":false}'
else
  migration_info=$("${target_env[@]}" node "$script_dir/../../packages/ops/src/verify-restored-pg.mjs")
  migration_pattern='^\{"publisher":(true|false),"reader":(true|false),"control":(true|false)\}$'
  [[ $migration_info =~ $migration_pattern ]]
  "${target_env[@]}" "${sql[@]}" -f "$script_dir/pg-identity.sql" >/dev/null
fi
actual=$(fingerprint '' "${target_env[@]}")
if [[ $store == postgres ]]; then
  "${target_env[@]}" BB_RESTORE_EVIDENCE_FILE="$stage/reader-evidence.jsonl" BB_RESTORE_LOGICAL_SHA256="$actual" \
    node "$script_dir/../../packages/ops/src/restore-reader-evidence.mjs"
fi
# The isolated administrator is temporary too. Remove its verifier before
# publishing the offline cluster; provisioning a destination is a separate step.
"${target_env[@]}" "${sql[@]}" -c 'ALTER ROLE bb_restore_admin PASSWORD NULL' >/dev/null
cleanup
trap - EXIT
# The verified offline cluster has no login route until the operator provisions
# the destination. Recovery never copies cluster login passwords from source.
cat > "$stage/data/pg_hba.conf" <<'HBA'
local all all reject
host all all 0.0.0.0/0 reject
host all all ::0/0 reject
HBA
rm -- "$stage/postgres.log"
migration_required=false
if [[ $migration_info == *'"publisher":true'* ]]; then migration_required=true; fi
printf '{"logicalSha256":"%s","publisherMigrationRequired":%s,"migrationRequirements":%s}\n' "$actual" "$migration_required" "$migration_info"
