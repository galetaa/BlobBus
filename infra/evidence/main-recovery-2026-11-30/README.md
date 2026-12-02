# Native recovery verification on main

`qualification-2/result.json` records the complete successful run and hashes of
its raw logs, exact working-tree sources and migration chain. The base commit is
provenance, not a claim that uncommitted source bytes belong to that commit.

The eight checks cover real PostgreSQL migration/grants, TLS verification and
negative cases, cloud RLS, encrypted PostgreSQL/cloud backup and isolated restore,
complete policy browser workflow including its recovery and role-revocation
tail, release integrity and document checksum completeness. The native backup
check also rejects an unsafe password-file mode and a deliberately misconfigured
trust listener in its disposable fixture. Restored targets are stopped, deny all
logins and retain no temporary plaintext restore credential.

`qualification-1` is retained as a failed iteration: a concurrently added
publisher migration 21 exposed a stale hard-coded test target 20. The corrected
test verifies the complete declared migration ledger and the upgrade from the
retained v11 backup. It does not pin recovery to an obsolete latest version.

Reproduce after building the workspace and installing the pinned `infra/m0`
dependencies:

```bash
BB_CHROMIUM_PATH=/path/to/chromium python3 -B scripts/test/native-recovery.py \
  --transport tcp --output /new/private/qualification-directory
```

This run used Chromium 143.0.7499.0 as recorded in the result, not the repository's
Playwright browser pin. It qualifies the complete native application workflow
on that browser, not the pinned-browser release gate. Docker deployment, remote
provider qualification, a full-system RPO/RTO and independent G8 acceptance remain
separate evidence requirements.
