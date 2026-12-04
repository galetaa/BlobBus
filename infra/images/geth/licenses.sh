#!/bin/sh
# Preserve the notices of the modules linked into this CGO-disabled executable.
set -eu
dest=/out/notices
mkdir -p "$dest/golang"
cp "$(go env GOROOT)/LICENSE" "$(go env GOROOT)/PATENTS" "$dest/golang/"
go list -mod=readonly -deps -f '{{with .Module}}{{.Path}} {{.Dir}}{{end}}' ./cmd/geth > /tmp/linked-modules
sort -u /tmp/linked-modules | while read -r module directory; do
    [ -n "$module" ] || continue
    target="$dest/$module"
    mkdir -p "$target"
    find "$directory" -maxdepth 1 -type f \( -iname 'licen[cs]e*' -o -iname 'copying*' \
        -o -iname 'notice*' -o -iname 'copyright*' -o -name AUTHORS -o -name PATENTS \) \
        -exec cp '{}' "$target/" \;
    # This module declares the MIT license and its copyright holders in its source.
    if [ "$module" = github.com/holiman/bloomfilter/v2 ]; then
        cp "$directory/bloomfilter.go" "$target/"
    fi
    [ -n "$(ls -A "$target")" ]
done
