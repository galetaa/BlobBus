# BlobBus object storage image

The image runs the PGSTY Silo fork of MinIO with PGSTY mcli. The Dockerfile pins the native amd64 and arm64 release packages with SHA-256, preserves their unmodified static Go binaries, licenses, notices and Go build/module inventories, and verifies the Alpine runtime updates against their hashes and Alpine package signatures.

[Server source at 44e848f](https://github.com/pgsty/silo/tree/44e848fedf8cec3d8c0da4b1aa8422390a2b7a8b) · [Client source at a37a9f0](https://github.com/pgsty/mc/tree/a37a9f054fba828a0bbbceb4e9ff247ccf09c28d) · [Server release](https://github.com/pgsty/silo/releases/tag/RELEASE.2026-11-12T00-00-00Z) · [Client release](https://github.com/pgsty/mc/releases/tag/RELEASE.2026-11-12T00-00-00Z)

## Compatibility check

Build with this directory as its own Docker context. The smoke test creates a private volume and starts the pinned legacy Bitnami image with the same entrypoint arguments, UID/GID, password-file mechanism and mount path as Compose. It creates a versioned object with a governance retention policy and stops the server. It reopens that volume with the candidate, checks the original version's contents and protection, a conditional write conflict, a second retained version, rejection of anonymous reads, a presigned URL and reads after restart.

```sh
docker build -t blobbus-silo:local infra/images/minio
infra/images/minio/smoke.sh blobbus-silo:local
```

The check covers the BlobBus single-volume configuration. For existing installations, stop writes, obtain an independently verified backup and first validate the candidate against a writable clone of that backup. Compare object versions, contents, retention and access policy on the clone. Retain the untouched original together with its original image for rollback. The smoke test does not qualify downgrading an upgraded volume or migrating an arbitrary distributed deployment.

## Security review

Trivy 0.76.2 with database updated 2026-12-04T13:10:37Z reports one HIGH finding in the released amd64 server. The canonical module is github.com/minio/minio at v0.0.0-20261112032852-44e848fedf8c. The advisory lists it as affected and supplies no fixed version. The scanner enumerated 268 server Go packages, 108 client Go packages and 25 Alpine packages. The original findings remain available for independent review. This recipe supplies no VEX assertion, ignore rule or policy exception.

PGSTY applied its initial S3 Select record limit, then completed the JSON Lines limit and corrected how errors reach the client. Both commits precede the pinned release. The upstream regression tests TestJSONLinesRejectsOversizedRecord and TestEvaluatePreservesSelectErrorEvents passed on the pinned server checkout. The BlobBus application archive/queue integration tests also passed with the unmodified amd64 server binary, STS-scoped reader/writer credentials and an isolated PostgreSQL cluster. Each architecture needs its own digest, raw scan, review and qualification before publication.

[Advisory GHSA-h749-fxx7-pwpg](https://github.com/advisories/GHSA-h749-fxx7-pwpg) · [Initial downstream fix](https://github.com/pgsty/silo/commit/c5765dcbbe28b2fb001c30ef44e95ff9ca026ca9) · [Complete downstream fix and regression tests](https://github.com/pgsty/silo/commit/fd69c89d05d3205fb237c9603c638668f83c857a)
