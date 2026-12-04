#!/bin/sh
set -eu
image=${1:?expected an image reference}
docker run --rm --network none "$image" sh -ec '
    lighthouse --version | grep -Fx "Lighthouse v8.1.3-176cce5"
    lighthouse bn --help >/dev/null
    lighthouse vc --help >/dev/null
    test -s /etc/ssl/certs/ca-certificates.crt
    echo "d3cf0a155c6062d81eaec72d827de108f5997d505f9e8c1aa58748b22cbf0c30  /usr/share/lighthouse/Cargo.lock" | sha256sum -c -
'
