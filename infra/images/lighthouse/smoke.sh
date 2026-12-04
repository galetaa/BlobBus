#!/bin/sh
set -eu
image=${1:?expected an image reference}
docker run --rm --network none "$image" sh -ec '
    lighthouse --version | grep -Fx "Lighthouse v8.3.3-57c2abc"
    lighthouse bn --help >/dev/null
    lighthouse vc --help >/dev/null
    test -s /etc/ssl/certs/ca-certificates.crt
    echo "f7cd7e46d9a9aeb574068015e522d017aa5f4c28cda206f0a589de361ed78d60  /usr/share/lighthouse/Cargo.lock" | sha256sum -c -
'
