FROM sigp/lighthouse@sha256:53f9063d98c3d3a2d290207873f019ea2298cfc02f8cd58d87c33b04aab856d1 AS upstream
FROM ubuntu@sha256:168a88cc61bdd95c8f871e3903d4e0a525e340c2b28a70dadd6d1503ecc7c391
LABEL org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.title="BlobBus Lighthouse" \
      org.opencontainers.image.version="8.3.3" \
      org.opencontainers.image.source="https://github.com/galetaa/BlobBus"
COPY --from=upstream /usr/local/bin/lighthouse /usr/local/bin/lighthouse
COPY --from=upstream /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ADD --checksum=sha256:f7cd7e46d9a9aeb574068015e522d017aa5f4c28cda206f0a589de361ed78d60 https://raw.githubusercontent.com/sigp/lighthouse/57c2abc13078bf949e4d19df6178a644b064c32c/Cargo.lock /usr/share/lighthouse/Cargo.lock
ADD --chmod=0644 --checksum=sha256:91d7b651aa6c6ffe6c36445f2652b49ff86134f6dc558a8bf35a8d407dfe2578 https://raw.githubusercontent.com/sigp/lighthouse/57c2abc13078bf949e4d19df6178a644b064c32c/LICENSE /usr/share/doc/lighthouse/LICENSE
RUN echo '520e51f34f0adfda2a95870275d5d5ee3b6741704e5eefa1c322bfddcafe5f90  /usr/local/bin/lighthouse' | sha256sum -c - \
    && chmod 0644 /usr/share/lighthouse/Cargo.lock \
    && lighthouse --version | grep -Fx 'Lighthouse v8.3.3-57c2abc'
CMD ["/bin/bash"]
