#!/usr/bin/env bash
# Each run uses its own private, disposable legacy data volume and no published ports.
set -euo pipefail
candidate=${1:?Supply the local Silo image}
legacy=bitnamilegacy/minio:2025.7.23-debian-12-r5@sha256:6dabb4a2088c9a79908de3bc05f4586c23ad2182c8908e7e3acbf61c1467fb20
scratch=$(mktemp -d)
name="bb-s3-$(basename "$scratch" | tr '[:upper:]' '[:lower:]')"
volume="$name-data"
cleanup() {
  docker rm -f "$name" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  rm -rf "$scratch"
}
trap cleanup EXIT
openssl rand -hex 32 > "$scratch/admin"
chmod 444 "$scratch/admin"
docker volume create "$volume" >/dev/null
start() {
  docker run -d --name "$name" --user 1001:0 --read-only --network none --cap-drop ALL \
    --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,size=64m,mode=1777 \
    -v "$volume:/bitnami/minio/data" -v "$scratch/admin:/run/admin:ro" \
    -e MINIO_ROOT_USER=bb_archive_admin -e MINIO_ROOT_PASSWORD_FILE=/run/admin \
    --entrypoint /opt/bitnami/minio/bin/minio "$1" server /bitnami/minio/data \
    --address :9000 --console-address 127.0.0.1:9001 >/dev/null
  for _ in {1..60}; do
    if docker exec "$name" curl -fsSo /dev/null http://127.0.0.1:9000/minio/health/ready 2>/dev/null; then return; fi
    sleep 1
  done
  echo 'Object store readiness timeout' >&2
  return 1
}
stop() {
  docker stop -t 15 "$name" >/dev/null
  docker rm "$name" >/dev/null
}
mc() {
  docker exec -i "$name" sh -ec 'export MC_CONFIG_DIR=/tmp/mc MC_HOST_store="http://bb_archive_admin:$(cat /run/admin)@127.0.0.1:9000"; exec mc "$@"' sh "$@"
}
s3() {
  docker exec "$name" sh -ec 'printf "user = \"bb_archive_admin:%s\"\n" "$(cat /run/admin)" | curl -sS --aws-sigv4 aws:amz:us-east-1:s3 -K - "$@"' sh "$@"
}
url=http://127.0.0.1:9000/blobbus-archive/receipt
create_version() {
  local data=$1
  local digest
  digest=$(printf %s "$data" | sha256sum | cut -d' ' -f1)
  s3 -D - -o /dev/null -X PUT -H "x-amz-content-sha256: $digest" --data-binary "$data" "${@:2}" "$url" |
    tr -d '\r' | awk 'tolower($1)=="x-amz-version-id:" {print $2}'
}
start "$legacy"
mc mb --with-lock store/blobbus-archive >/dev/null
mc retention set --default GOVERNANCE 90d store/blobbus-archive >/dev/null
legacy_version=$(create_version legacy-bytes -H 'If-None-Match: *')
test -n "$legacy_version"
stop
start "$candidate"
test "$(s3 -f "$url?versionId=$legacy_version")" = legacy-bytes
test "$(s3 -o /dev/null -w '%{http_code}' -X PUT -H 'If-None-Match: *' --data-binary conflict "$url")" = 412
new_version=$(create_version candidate-bytes)
test -n "$new_version" && test "$new_version" != "$legacy_version"
for version in "$legacy_version" "$new_version"; do
  test "$(s3 -o /tmp/delete-response.xml -w '%{http_code}' -X DELETE "$url?versionId=$version")" = 400
  docker exec "$name" grep -Fq '<Code>InvalidRequest</Code>' /tmp/delete-response.xml
  docker exec "$name" grep -Fq 'Object is WORM protected' /tmp/delete-response.xml
done
test "$(docker exec "$name" curl -sSo /dev/null -w '%{http_code}' "$url")" = 403
# Pass the temporary signed URL directly to curl on the isolated container's stdin.
mc --json share download --expire=2m store/blobbus-archive/receipt |
  python3 -c 'import json,sys; print("url = " + json.dumps(json.load(sys.stdin)["share"]))' |
  docker exec -i "$name" curl -fsS -K - | grep -qx candidate-bytes
stop
start "$candidate"
test "$(s3 -f "$url?versionId=$legacy_version")" = legacy-bytes
test "$(s3 -f "$url?versionId=$new_version")" = candidate-bytes
mc mb --ignore-existing store/blobbus-archive >/dev/null
echo 'Legacy object versions, retention, conditional writes, signed URL and persistence passed'
