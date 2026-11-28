#!/usr/bin/env bash
# One private cluster per test invocation. No TCP listener, existing DB or shared volumes.
set -euo pipefail
cd "$(dirname "$0")/.."
bin=$(pg_config --bindir)
run_dir=$(mktemp -d)
cleanup() {
  if [[ -f "$run_dir/data/postmaster.pid" ]]; then "$bin/pg_ctl" -D "$run_dir/data" -m fast -w stop >/dev/null; fi
  rm -r -- "$run_dir"
}
trap cleanup EXIT
"$bin/initdb" -D "$run_dir/data" -U bb_test_admin --no-locale --encoding=UTF8 --auth-local=trust --auth-host=scram-sha-256 >/dev/null
if [[ ${BB_TEST_PG_PROFILE:-0} == 1 ]]; then
  cat >> "$run_dir/data/postgresql.conf" <<'PROFILE'
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.track = 'all'
pg_stat_statements.track_planning = on
PROFILE
fi
listen_addresses=''
export PGPORT=5432
if [[ ${BB_TEST_CLOUD_TLS:-0} == 1 ]]; then source test/cloud-tls.sh; fi
"$bin/pg_ctl" -D "$run_dir/data" -l "$run_dir/postgres.log" -o "-k $run_dir -p $PGPORT -c listen_addresses=$listen_addresses -c unix_socket_permissions=0700" -w start >/dev/null
export PGHOST="$run_dir" PGDATABASE=postgres PGUSER=bb_test_admin
psql -Xq -v ON_ERROR_STOP=1 -f ../../infra/postgres/bootstrap.sql
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE bb_test_migrator LOGIN IN ROLE bb_migrator;
CREATE ROLE bb_test_reader LOGIN IN ROLE bb_reader;
CREATE ROLE bb_test_publisher LOGIN IN ROLE bb_publisher;
CREATE ROLE bb_test_control LOGIN IN ROLE bb_control;
CREATE ROLE bb_test_intake_auth LOGIN IN ROLE bb_intake_auth;
CREATE ROLE bb_test_job_auth LOGIN IN ROLE bb_job_auth;
SQL
if (($#)); then
  node --test "$@"
else
  node --test test/*.test.mjs
fi
