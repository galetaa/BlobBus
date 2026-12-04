FROM postgres:17.12-alpine3.24@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73

# Lock the actual APK bytes and install them through the signed Alpine package manager.
RUN --mount=type=bind,source=apks,target=/build/apks \
    set -eu; arch="$(apk --print-arch)"; pins="/build/apks/$arch.sha256"; test -s "$pins"; mkdir /tmp/apks; cd /tmp/apks; \
    while read -r hash file; do \
      wget -q "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/$arch/$file" -O "$file"; \
    done < "$pins"; \
    sha256sum -c "$pins"; apk add --no-network ./*.apk; cd /; rm -r /tmp/apks

# Preserve the upstream root-to-postgres transition with a packaged C helper.
RUN set -eu; test -x /sbin/su-exec; grep -q 'exec gosu postgres' /usr/local/bin/docker-entrypoint.sh; \
    sed -i 's/exec gosu postgres/exec su-exec postgres/' /usr/local/bin/docker-entrypoint.sh; \
    rm /usr/local/bin/gosu; \
    ! grep -Eq '^[^:]*:[^:]*:60000:' /etc/group; \
    sed -i 's/^ping:x:999:/ping:x:60000:/; s/^postgres:x:70:/postgres:x:999:/' /etc/group; \
    sed -i 's/^postgres:x:70:70:/postgres:x:999:999:/' /etc/passwd; \
    test "$(id -u postgres):$(id -gn postgres)" = 999:postgres; \
    chown -R postgres:postgres /var/lib/postgresql /var/run/postgresql

COPY --chmod=755 entrypoint.sh /usr/local/bin/blobbus-postgres-entrypoint
COPY --chmod=755 initialize-volume.sh /docker-entrypoint-initdb.d/99-blobbus-volume.sh
ENTRYPOINT ["/usr/local/bin/blobbus-postgres-entrypoint"]
CMD ["postgres"]
USER 999:999
