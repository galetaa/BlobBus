FROM golang:1.27.4-alpine3.24@sha256:70bd7ddea8b6cbe5d6943cde279d6b67feb10cc924fb9100d1d8757c1575b280 AS build
RUN apk add --no-cache git build-base
ENV GOTOOLCHAIN=local CGO_ENABLED=1
WORKDIR /src
COPY build-tools.sh *-dependencies.patch ./
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build sh ./build-tools.sh

FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf
LABEL org.opencontainers.image.title="BlobBus Electra genesis generator" \
      org.opencontainers.image.source="https://github.com/galetaa/BlobBus" \
      org.opencontainers.image.version="4.0.4-blobbus.1"
# Upstream uses the Python jq frontend for YAML conversion and GNU date for timestamps.
ADD --checksum=sha256:4e8b4e54979b26554c72a7e669009017a7fdd3fb00bbae0b26f82a86636c289f https://files.pythonhosted.org/packages/fd/38/cca2b04f284c788ded19a9401e3049fd1f82d0467c1d6bd361915a77c063/yq-4.4.5-py3-none-any.whl /tmp/yq-4.4.5-py3-none-any.whl
RUN apk upgrade --no-cache && apk add --no-cache bash ca-certificates coreutils curl gettext-envsubst grep jq \
      openssl python3 py3-argcomplete py3-tomlkit py3-xmltodict py3-yaml sed wget \
    && apk add --no-cache --virtual .wheel-install py3-installer \
    && python3 -m installer /tmp/yq-4.4.5-py3-none-any.whl \
    && apk del .wheel-install && rm /tmp/yq-4.4.5-py3-none-any.whl
COPY --from=build /out/bin/ /usr/local/bin/
COPY --from=build /out/licenses/ /usr/share/licenses/
COPY --from=build /src/generator/apps/ /apps/
COPY --from=build /src/generator/config-example/ /config/
COPY --from=build /src/generator/defaults/ /defaults/
WORKDIR /work
COPY --from=build /src/generator/entrypoint.sh /work/
# Shell xtrace would expose JWT material and optional private shadow-fork URLs.
RUN sed -i '/^    set -x$/d; /echo "Genesis args: /d' /work/entrypoint.sh
COPY README.md /usr/share/doc/blobbus-genesis/README.md
VOLUME ["/config", "/data"]
EXPOSE 8000/tcp
ENTRYPOINT ["/work/entrypoint.sh"]
