#!/bin/sh
set -eu
image=${1:?expected an image reference}
docker run --rm --network none --entrypoint sh "$image" -ec '
    geth version | grep -F "Version: 1.16.9"
    grep -F "vcs.revision=95665d5703e1023995a0ff93e4ce9eb77e8a59bd" /usr/share/geth/go-buildinfo.txt
    grep -F "github.com/pion/dtls/v3" /usr/share/geth/go-buildinfo.txt | grep -F v3.1.14
    test -s /etc/ssl/certs/ca-certificates.crt
    geth --datadir /tmp/node --dev --exec "eth.getBlock(0).number" console | grep -Fx 0
'
