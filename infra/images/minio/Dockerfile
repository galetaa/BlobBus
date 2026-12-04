FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS extract

FROM extract AS artifacts-amd64
ADD --checksum=sha256:232f59133179547a9dce6844dfbe41f222b5fe3eb53ba1d0a3904bb88c3eabcf https://github.com/pgsty/silo/releases/download/RELEASE.2026-11-12T00-00-00Z/silo_20261112000000.0.0-1PGSTY_amd64.deb /server.deb
ADD --checksum=sha256:28663f8d54d2b01b451053b2e851b8775a91bd1e2c2a3bcc9ce5d1a45c494d82 https://github.com/pgsty/mc/releases/download/RELEASE.2026-11-12T00-00-00Z/mcli_20261112000000.0.0_amd64.deb /client.deb

FROM extract AS artifacts-arm64
ADD --checksum=sha256:690943d08f8ce863a4c9569dc58b139945d6a33e2eae8a1907420ac003b456ae https://github.com/pgsty/silo/releases/download/RELEASE.2026-11-12T00-00-00Z/silo_20261112000000.0.0-1PGSTY_arm64.deb /server.deb
ADD --checksum=sha256:2d03974597d05da274ca47cd8a42f2c2375e2f46f66a265150cb5faf4f603ef8 https://github.com/pgsty/mc/releases/download/RELEASE.2026-11-12T00-00-00Z/mcli_20261112000000.0.0_arm64.deb /client.deb

FROM artifacts-${TARGETARCH} AS binaries
RUN dpkg-deb -x /server.deb /upstream && dpkg-deb -x /client.deb /upstream

FROM alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
RUN --mount=type=bind,source=apks,target=/build/apks \
    set -eu; arch="$(apk --print-arch)"; pins="/build/apks/$arch.sha256"; test -s "$pins"; \
    mkdir /tmp/apks; cd /tmp/apks; \
    while read -r hash file; do \
      wget -q "https://dl-cdn.alpinelinux.org/alpine/v3.24/main/$arch/$file" -O "$file"; \
    done < "$pins"; \
    sha256sum -c "$pins"; apk add --no-network ./*.apk; cd /; rm -r /tmp/apks
COPY --from=binaries /upstream/usr/bin/silo /usr/local/bin/silo
COPY --from=binaries /upstream/usr/local/bin/mcli /usr/local/bin/mc
COPY --from=binaries /upstream/usr/share/doc/silo /usr/share/doc/silo
COPY --from=binaries /upstream/usr/share/doc/mcli /usr/share/doc/mcli
COPY --from=binaries /upstream/usr/share/licenses/mcli /usr/share/licenses/mcli
RUN mkdir -p /opt/bitnami/minio/bin /bitnami/minio/data \
    && ln -s /usr/local/bin/silo /opt/bitnami/minio/bin/minio \
    && chown 1001:0 /bitnami/minio/data
USER 1001:0
ENTRYPOINT ["/opt/bitnami/minio/bin/minio"]
CMD ["server", "/bitnami/minio/data", "--address", ":9000", "--console-address", "127.0.0.1:9001"]
