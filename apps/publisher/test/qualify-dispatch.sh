#!/usr/bin/env bash
# Keep the journal with the private devnet. A retry must reuse both the chain and its DB.
set -euo pipefail
cd "$(dirname "$0")/../../.."
: "${BB_DEVNET_DIR:?}" "${M0_EL:?}" "${M0_CL:?}"
[[ "$(stat -c %a "$BB_DEVNET_DIR")" == 700 && -f "$BB_DEVNET_DIR/manifest.json" ]]
bin=$(pg_config --bindir)
data="$BB_DEVNET_DIR/dispatch-pg"
export PGHOST="$BB_DEVNET_DIR" PGPORT=5432 PGUSER=bb_qual_admin PGDATABASE=postgres
if [[ ! -d "$data" ]]; then "$bin/initdb" -D "$data" -U "$PGUSER" --no-locale --encoding=UTF8 --auth-local=trust --auth-host=scram-sha-256 >/dev/null; fi
started=false
if ! "$bin/pg_ctl" -D "$data" status >/dev/null; then
  "$bin/pg_ctl" -D "$data" -l "$BB_DEVNET_DIR/dispatch-pg.log" -o "-k $PGHOST -c listen_addresses='' -c unix_socket_permissions=0700" -w start >/dev/null
  started=true
fi
cleanup(){ if "$started"; then "$bin/pg_ctl" -D "$data" -m fast -w stop >/dev/null; fi; }
trap cleanup EXIT
if [[ $(psql -AtXqc "SELECT count(*) FROM pg_roles WHERE rolname='bb_qual_publisher'") == 0 ]]; then
  psql -1 -Xq -v ON_ERROR_STOP=1 -f infra/postgres/bootstrap.sql -c "
    CREATE ROLE bb_qual_migrator LOGIN IN ROLE bb_migrator;
    CREATE ROLE bb_qual_publisher LOGIN IN ROLE bb_publisher;
    CREATE ROLE bb_qual_auth LOGIN IN ROLE bb_intake_auth;"
fi
node apps/publisher/test/qualify-dispatch.mjs
