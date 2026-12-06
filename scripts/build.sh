#!/usr/bin/env bash
# Builds vall for every platform with `bun build --compile` (one self-contained binary each), vall-env (just `vall env`,
# for CI: the same binaries from src/env-main.ts, plus one JS file for Node/Bun), the release files (VERSION, SHA256SUMS)
# and the npm packages. Nothing is uploaded or published.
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
  echo "== vall-env-$t$ext"
  bun build src/env-main.ts --compile --minify --target="bun-$t" --define "VALL_VERSION=\"$VERSION\"" --outfile "$OUT/vall-env-$t$ext" >/dev/null
done
# vall-env as one JS file (Node ≥ 18 or Bun, no dependencies): the npm package @vall.fyi/env, and a release file
mkdir -p dist/env
bun build src/env-main.ts --target=node --format=esm --minify --define "VALL_VERSION=\"$VERSION\"" --outfile dist/env/vall-env.mjs >/dev/null
chmod 755 dist/env/vall-env.mjs
cp dist/env/vall-env.mjs "$OUT/vall-env.mjs"
cp scripts/install.sh "$OUT/install.sh"
echo "$VERSION" > "$OUT/VERSION"
(cd "$OUT" && sha256sum vall-* > SHA256SUMS)
cat "$OUT/SHA256SUMS"
echo "== sizes"
(cd "$OUT" && ls -l vall-* | grep -v "\.mjs$" | awk '{printf "%8.1f MB  %s\n", $5/1048576, $9}')
printf "%8.1f KB  vall-env.mjs (gzip %.1f KB)\n" "$(($(wc -c < dist/env/vall-env.mjs)))e-3" "$(($(gzip -9c dist/env/vall-env.mjs | wc -c)))e-3"
scripts/npm.sh "$VERSION"
