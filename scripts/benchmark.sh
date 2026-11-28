#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
if [ "${1:-}" = '--' ]; then shift; fi
case "${1:-}/${2:-}" in
    report/fairness) script=report_fairness.py ;;
    export/core) script=export_core.py ;;
    verify/bundle) script=verify_bundle.py ;;
    *) exec node "$root/apps/benchmark-runner/dist/cli.js" "$@" ;;
esac
shift 2
exec python3 -B "$root/apps/benchmark-runner/analysis/$script" "$@"
