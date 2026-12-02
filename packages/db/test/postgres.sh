#!/usr/bin/env bash
# One private cluster per invocation. TCP is explicit, loopback-only and SCRAM.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
bin=$(pg_config --bindir)
transport=${BB_TEST_PG_TRANSPORT:-unix}
[[ $transport == unix || $transport == tcp ]] || { echo 'INVALID_TEST_PG_TRANSPORT' >&2; exit 2; }
run_dir=$(mktemp -d)
export BB_TEST_PG_RUN_DIR="$run_dir" BB_TEST_PG_DATA_DIR="$run_dir/data"
export BB_TEST_PG_CREDENTIAL_FILE="$run_dir/password"
cleanup() {
  if [[ -f "$run_dir/data/postmaster.pid" ]]; then "$bin/pg_ctl" -D "$run_dir/data" -m fast -w stop >/dev/null; fi
  rm -r -- "$run_dir"
}
trap cleanup EXIT
openssl rand -hex 32 > "$BB_TEST_PG_CREDENTIAL_FILE"
"$bin/initdb" -D "$run_dir/data" -U bb_test_admin --no-locale --encoding=UTF8 --auth-local=trust --auth-host=scram-sha-256 --pwfile="$BB_TEST_PG_CREDENTIAL_FILE" >/dev/null
if [[ ${BB_TEST_PG_PROFILE:-0} == 1 ]]; then
  cat >> "$run_dir/data/postgresql.conf" <<'PROFILE'
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.track = 'all'
pg_stat_statements.track_planning = on
PROFILE
fi
listen_addresses=''
export PGPORT=5432
if [[ $transport == tcp ]]; then
  listen_addresses=127.0.0.1
  export PGPORT=$(node --input-type=module -e "import net from 'node:net'; const s=net.createServer(); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
fi
if [[ ${BB_TEST_CLOUD_TLS:-0} == 1 ]]; then source test/cloud-tls.sh; fi
socket_directory="$run_dir"
if [[ $transport == tcp ]]; then socket_directory=''; fi
"$bin/pg_ctl" -D "$run_dir/data" -l "$run_dir/postgres.log" -o "-k '$socket_directory' -p $PGPORT -c listen_addresses=$listen_addresses -c unix_socket_permissions=0700" -w start >/dev/null
export PGHOST="$run_dir" PGDATABASE=postgres PGUSER=bb_test_admin PGPASSFILE="$run_dir/pgpass"
unset PGPASSWORD PGSSLMODE PGSSLROOTCERT PGSSLCERT PGSSLKEY PGSERVICE PGSERVICEFILE PGREQUIREAUTH
fixture_password=$(cat "$BB_TEST_PG_CREDENTIAL_FILE")
printf 'localhost:%s:*:*:%s\n127.0.0.1:%s:*:*:%s\n' "$PGPORT" "$fixture_password" "$PGPORT" "$fixture_password" > "$PGPASSFILE"
if [[ $transport == tcp ]]; then
  export PGHOST=127.0.0.1 PGREQUIREAUTH=scram-sha-256 BB_PG_RESTORE_TRANSPORT=tcp
fi
psql -Xq -v ON_ERROR_STOP=1 -f ../../infra/postgres/bootstrap.sql
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE bb_test_migrator LOGIN IN ROLE bb_migrator;
CREATE ROLE bb_test_reader LOGIN IN ROLE bb_reader;
CREATE ROLE bb_test_publisher LOGIN IN ROLE bb_publisher;
CREATE ROLE bb_test_control LOGIN IN ROLE bb_control;
CREATE ROLE bb_test_intake_auth LOGIN IN ROLE bb_intake_auth;
CREATE ROLE bb_test_job_auth LOGIN IN ROLE bb_job_auth;
SQL
# Every test LOGIN can authenticate over the explicit TCP path; no trust rule is added.
psql -Xq -v ON_ERROR_STOP=1 <<SQL
ALTER ROLE bb_test_migrator PASSWORD '$fixture_password';
ALTER ROLE bb_test_reader PASSWORD '$fixture_password';
ALTER ROLE bb_test_publisher PASSWORD '$fixture_password';
ALTER ROLE bb_test_control PASSWORD '$fixture_password';
ALTER ROLE bb_test_intake_auth PASSWORD '$fixture_password';
ALTER ROLE bb_test_job_auth PASSWORD '$fixture_password';
SQL
unset fixture_password
if (($#)); then
  node --test "$@"
else
  node --test test/*.test.mjs
fi
