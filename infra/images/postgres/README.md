# BlobBus PostgreSQL 17 image

This image runs Docker Official Image PostgreSQL 17.12 on Alpine 3.24 as the Compose UID/GID 999:999. The manifest digest pins the upstream server and tools. Each architecture has SHA-256 pins for the signed Alpine APKs used to update the base and replace the bundled Go privilege-drop utility with Alpine's su-exec. PostgreSQL uses its standard upstream entrypoint for cluster creation and SCRAM authentication.

Build with the postgres directory as the Docker context. Run both checks from a BlobBus checkout. They use isolated volumes and private containers.

```sh
docker build -t blobbus-postgres:local infra/images/postgres
infra/images/postgres/smoke.sh blobbus-postgres:local
infra/images/postgres/legacy-smoke.sh blobbus-postgres:local
```

The first check applies BlobBus installation SQL twice, checks SCRAM authentication, verifies pg_dump/pg_restore and restarts the cluster. The migration check uses the pinned legacy Debian image and verifies data and index restoration, refusal of the old physical volume and reopening the original with the old image. Linux amd64 and arm64 APKs are pinned. Run the tests on each native platform before publishing its manifest.

## Migrating an existing Debian cluster

PostgreSQL 17 on glibc records collation versions that differ from musl. An existing cluster may start with a warning and read text indexes under different ordering rules. The entrypoint accepts an empty volume or a volume stamped by this image's initialization. It refuses to open an unmarked physical cluster. Never create the marker manually. Stop writes and record a verified independent backup before migrating.

1. Keep the old image and volume together. Using the old image, export cluster globals with pg_dumpall --globals-only and each application database with pg_dump --format=custom. Protect these files as credentials and business data.
2. Initialize a separate, empty volume with the candidate. Verify required extensions, encodings, collations, locales and tablespaces. Restore roles and grants, resolving the existing bootstrap role explicitly, then recreate each database with its intended owner and restore the logical dumps using pg_restore --exit-on-error.
3. Check expected schema, ownership, runtime access, row counts, application receipts/cursors, unique constraints and text/index ordering on the new cluster. Investigate collation-dependent differences before redirecting writes. Preserve the old volume read-only for recovery. A rollback after new writes requires reconciling those writes.

Physical restores use matching PostgreSQL, libc and locale data. The migration smoke covers a representative Unicode indexed table. A deployment with custom collations or extensions needs validation against its own data.
