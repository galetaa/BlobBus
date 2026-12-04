FROM rust@sha256:6dcfb310c01d394058c01a3ab1ce8aea6a6c2b837ec4a8d0ce388251d7abcfc5 AS rust
FROM ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391 AS builder
COPY --from=rust /usr/local/rustup /usr/local/rustup
COPY --from=rust /usr/local/cargo /usr/local/cargo
COPY --from=rust /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH
RUN sed -Ei 's#http://[^/]+.ubuntu.com/(ubuntu(-ports)?)/#https://snapshot.ubuntu.com/ubuntu/20261204T120000Z/#g' /etc/apt/sources.list.d/ubuntu.sources \
    && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        build-essential ca-certificates cmake curl git libclang-dev libssl-dev pkg-config protobuf-compiler python3 \
    && rm -rf /var/lib/apt/lists/*
# 8.1.3 retains the pre-Fulu blob publication and retrieval paths used on this stand.
WORKDIR /src
RUN git clone --depth 1 --branch v8.1.3 https://github.com/sigp/lighthouse.git . \
    && test "$(git rev-parse HEAD)" = 176cce585c1ba979a6210ed79b6b6528596cdb8c
ADD --checksum=sha256:4378d202ff965b011c64817db11d5829506d3404edeadb61f190d111da3f231c https://static.crates.io/crates/warp/warp-0.3.7.crate /tmp/warp.crate
ADD --checksum=sha256:f170f4f6ed0e1df52bf43b403899f0081917ecf1500bfe312505cc3b515a8899 https://static.crates.io/crates/discv5/discv5-0.10.2.crate /tmp/discv5.crate
RUN mkdir -p vendor/warp vendor/discv5 \
    && tar xzf /tmp/warp.crate --strip-components=1 -C vendor/warp \
    && tar xzf /tmp/discv5.crate --strip-components=1 -C vendor/discv5
# Keep Electra block processing and PKCS#12 client credentials. The patch updates
# SIGP libp2p, the discovery wrapper, Warp TLS and the workspace dependency lock.
# Reqwest links the distribution's OpenSSL so that its package is visible to Trivy.
COPY upstream.patch /tmp/upstream.patch
RUN git apply /tmp/upstream.patch
ENV CARGO_INCREMENTAL=0 CARGO_PROFILE_RELEASE_OPT_LEVEL=1 CARGO_PROFILE_RELEASE_DEBUG=0
COPY notices.py /tmp/notices.py
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/usr/local/cargo/git --mount=type=cache,target=/src/target \
    cargo build --locked --release --jobs 3 --bin lighthouse --features portable \
    && mkdir -p /out && cp target/release/lighthouse /out/ \
    && cargo metadata --format-version 1 --locked --filter-platform "$(rustc -vV | sed -n 's/^host: //p')" > /tmp/metadata.json \
    && python3 /tmp/notices.py /tmp/metadata.json /out/notices
FROM ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
LABEL org.opencontainers.image.title="BlobBus Lighthouse" \
      org.opencontainers.image.source="https://github.com/galetaa/BlobBus" \
      org.opencontainers.image.version="8.1.3-blobbus.1" \
      org.opencontainers.image.licenses="Apache-2.0"
COPY --from=builder /out/lighthouse /usr/local/bin/lighthouse
COPY --from=builder /src/Cargo.lock /usr/share/lighthouse/Cargo.lock
COPY --from=builder /src/LICENSE /usr/share/doc/lighthouse/LICENSE
COPY --from=builder /out/notices /usr/share/doc/lighthouse/dependencies
COPY --from=builder /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
RUN lighthouse --version | grep -Fx 'Lighthouse v8.1.3-176cce5'
CMD ["/bin/bash"]
