#!/usr/bin/env bash
# Builds vall for every platform with `bun build --compile` (one self-contained binary each), the release files
# (VERSION, SHA256SUMS) and the npm packages. Nothing is uploaded or published.
#   scripts/build.sh                  all platforms → dist/release/, dist/npm/
#   TARGETS=linux-x64 scripts/build.sh   just one (quick local build)
#   VERSION=0.2.0 scripts/build.sh    override package.json's version
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=${VERSION:-$(jq -r .version package.json)}
TARGETS=${TARGETS:-"linux-x64 linux-arm64 darwin-x64 darwin-arm64 windows-x64"}
OUT=dist/release
rm -rf dist && mkdir -p "$OUT"
bunx tsc --noEmit -p .
for t in $TARGETS; do
  ext=""; [[ $t == windows-* ]] && ext=.exe
  echo "== vall-$t$ext"
  bun build src/main.ts --compile --minify --target="bun-$t" --define "VALL_VERSION=\"$VERSION\"" --outfile "$OUT/vall-$t$ext" >/dev/null
done
cp scripts/install.sh "$OUT/install.sh"
echo "$VERSION" > "$OUT/VERSION"
(cd "$OUT" && sha256sum vall-* > SHA256SUMS)
cat "$OUT/SHA256SUMS"
scripts/npm.sh "$VERSION"
