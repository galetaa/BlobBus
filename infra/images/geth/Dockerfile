FROM golang@sha256:0265811751813d84b20ece57dc7af6c2f9832595c5e8dc3d138f05aca9f9bf28 AS builder
WORKDIR /src
RUN git clone --depth 1 --branch v1.16.9 https://github.com/ethereum/go-ethereum.git . \
    && test "$(git rev-parse HEAD)" = 95665d5703e1023995a0ff93e4ce9eb77e8a59bd
COPY upstream.patch /tmp/upstream.patch
RUN git apply /tmp/upstream.patch
ENV CGO_ENABLED=0 GOTOOLCHAIN=local
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go test -mod=readonly -p 2 ./p2p/nat -run '^TestParseStun$' \
    && go build -mod=readonly -p 2 -trimpath -buildvcs=true -o /out/geth ./cmd/geth \
    && go version -m /out/geth > /out/go-buildinfo.txt \
    && grep -F 'vcs.revision=95665d5703e1023995a0ff93e4ce9eb77e8a59bd' /out/go-buildinfo.txt
COPY licenses.sh /tmp/licenses.sh
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    sh /tmp/licenses.sh
FROM ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
LABEL org.opencontainers.image.licenses="GPL-3.0-or-later AND LGPL-3.0-or-later" \
      org.opencontainers.image.title="BlobBus Geth" \
      org.opencontainers.image.version="1.16.9-blobbus.1" \
      org.opencontainers.image.source="https://github.com/galetaa/BlobBus"
COPY --from=builder /out/notices /usr/share/doc/geth/
COPY --from=builder /out/geth /usr/local/bin/geth
COPY --from=builder /out/go-buildinfo.txt /usr/share/geth/go-buildinfo.txt
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
EXPOSE 8545 8546 30303 30303/udp
ENTRYPOINT ["geth"]
