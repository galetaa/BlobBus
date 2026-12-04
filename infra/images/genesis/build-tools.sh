#!/bin/sh
set -eu

checkout() {
    dir=$1
    url=$2
    commit=$3
    git init -q "$dir"
    git -C "$dir" fetch --quiet --depth 1 "$url" "$commit"
    git -C "$dir" checkout --quiet --detach FETCH_HEAD
    test "$(git -C "$dir" rev-parse HEAD)" = "$commit"
}

build_tool() (
    dir=$1
    binary=$2
    target=$3
    cd "$dir"
    git apply "../$dir-dependencies.patch"
    go mod verify
    go build -mod=readonly -p 2 -trimpath -o "/out/bin/$binary" "$target"
    go version -m "/out/bin/$binary"
    # Preserve the upstream copyright and redistribution notices of linked modules.
    go list -mod=readonly -deps -f '{{with .Module}}{{.Path}} {{.Dir}}{{end}}' "$target" > /tmp/linked-modules
    sort -u /tmp/linked-modules | while read -r module directory; do
        if [ -n "$module" ]; then
            dest="/out/licenses/$module"
            mkdir -p "$dest"
            find "$directory" -maxdepth 1 -type f \( -iname 'license*' -o -iname 'licence*' \
                -o -iname 'copying*' -o -iname 'notice*' -o -iname 'copyright*' \) -exec cp '{}' "$dest/" \;
        fi
    done
)

checkout generator https://github.com/ethpandaops/ethereum-genesis-generator 6fc96087650ab3aacc502766ec0b718313444496
checkout beacon https://github.com/ethpandaops/eth-beacon-genesis 72e77c804a25431efc19a33a611d63acbc9a5568
checkout wallet https://github.com/miguelmota/go-ethereum-hdwallet 1272eb35a7374e63311596c2cfcb77106b779d9c
checkout validator https://github.com/protolambda/eth2-val-tools 94c925fd250ea31d95cbbb7e6cfe92d444c17df4
mkdir -p /out/bin /out/licenses/ethereum-genesis-generator /out/licenses/go
cp generator/LICENSE /out/licenses/ethereum-genesis-generator/
cp "$(go env GOROOT)/LICENSE" /out/licenses/go/
build_tool beacon eth-beacon-genesis ./cmd/eth-genesis-state-generator
build_tool wallet geth-hdwallet ./cmd/geth-hdwallet
build_tool validator eth2-val-tools .
