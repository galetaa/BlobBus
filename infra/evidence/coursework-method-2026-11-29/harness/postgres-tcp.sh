#!/usr/bin/env bash
# Audit-only transport adaptation of packages/db/test/postgres.sh.
# One disposable cluster per invocation, listening only on loopback TCP.
# The audited repository, bootstrap roles, migrations and runtime grants stay unchanged.
set -euo pipefail
umask 077

audit_tools=/workspace/scratch/988189d51dc5/audit/tools
audit_repo=/workspace/scratch/988189d51dc5/audit/project/BlobBus-unlib
export PATH="$audit_tools/bin:$PATH"
cd "$audit_repo/packages/db"
bin=$(pg_config --bindir)
run_dir=$(mktemp -d "$audit_tools/pg-tcp.XXXXXXXX")

cleanup() {
  status=$?
  trap - EXIT
  if [[ -f "$run_dir/data/postmaster.pid" ]]; then
    "$bin/pg_ctl" -D "$run_dir/data" -m fast -w stop >/dev/null 2>&1 || true
  fi
  if [[ $status != 0 && -f "$run_dir/postgres.log" ]]; then
    cp -- "$run_dir/postgres.log" "$audit_tools/postgres-tcp-last-failure.log"
  fi
  rm -r -- "$run_dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

"$bin/initdb" -D "$run_dir/data" -U bb_test_admin --no-locale --encoding=UTF8 \
  --auth-local=trust --auth-host=trust >/dev/null

if [[ ${BB_TEST_PG_PROFILE:-0} == 1 ]]; then
  cat >> "$run_dir/data/postgresql.conf" <<'PROFILE'
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.track = 'all'
pg_stat_statements.track_planning = on
PROFILE
fi

listen_addresses=127.0.0.1
if [[ ${BB_TEST_CLOUD_TLS:-0} == 1 ]]; then
  # The original helper creates a one-day CA/certificate for localhost and
  # chooses a random available TCP port. No product TLS options are weakened.
  source test/cloud-tls.sh
else
  PGPORT=$(node --input-type=module -e "import net from 'node:net'; const s=net.createServer(); s.once('error',e=>{console.error(e.message);process.exitCode=1}); s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")
  export PGPORT
fi

"$bin/pg_ctl" -D "$run_dir/data" -l "$run_dir/postgres.log" \
  -o "-p $PGPORT -c listen_addresses=$listen_addresses -c unix_socket_directories=" \
  -t 20 -w start >/dev/null

export PGHOST=127.0.0.1 PGDATABASE=postgres PGUSER=bb_test_admin
export BB_AUDIT_PG_RUN_DIR="$run_dir"
export BB_AUDIT_PG_CA_FILE="$run_dir/ca.pem"
export BB_AUDIT_PG_SERVER_CERT="$run_dir/data/server.crt"

psql -Xq -v ON_ERROR_STOP=1 -f ../../infra/postgres/bootstrap.sql
psql -Xq -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE bb_test_migrator LOGIN IN ROLE bb_migrator;
CREATE ROLE bb_test_reader LOGIN IN ROLE bb_reader;
CREATE ROLE bb_test_publisher LOGIN IN ROLE bb_publisher;
CREATE ROLE bb_test_control LOGIN IN ROLE bb_control;
CREATE ROLE bb_test_intake_auth LOGIN IN ROLE bb_intake_auth;
CREATE ROLE bb_test_job_auth LOGIN IN ROLE bb_job_auth;
SQL

# IMPORTANT: original TLS cloud tests use PGHOST both as a connection host and
# as the directory containing ca.pem. They need an audit-only test copy that
# reads BB_AUDIT_PG_CA_FILE/BB_AUDIT_PG_SERVER_CERT, or the specialist cloud
# harness. Ordinary original SQL tests work with PGHOST=127.0.0.1 unchanged.
if (($#)); then
  node --test "$@"
else
  node --test test/*.test.mjs
fi
