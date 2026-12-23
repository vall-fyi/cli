#!/usr/bin/env bash
# npm packages from dist/release: @vall.fyi/cli (a small Node launcher) + one @vall.fyi/cli-<os>-<arch> per binary, picked by
# npm through optionalDependencies with os/cpu; and @vall.fyi/env (vall-env as one JS file, no binary, no dependencies).
# Packs them to dist/npm/*.tgz to check; publishing is the owner's step:
#   for d in dist/npm/cli-*/ dist/npm/cli/ dist/npm/env/; do (cd "$d" && npm publish --access public); done
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION=$1
REL=dist/release NPM=dist/npm
rm -rf "$NPM" && mkdir -p "$NPM"
deps="{}"
for f in "$REL"/vall-{linux,darwin,windows}-*; do
  [ -e "$f" ] || continue # built for fewer platforms (TARGETS)
  t=$(basename "$f"); t=${t#vall-}; t=${t%.exe}; os=${t%-*}; arch=${t#*-}
  nos=$([ "$os" = windows ] && echo win32 || echo "$os")
  d="$NPM/cli-$t"; mkdir -p "$d/bin"
  cp "$f" "$d/bin/vall$([ "$os" = windows ] && echo .exe)"; chmod 755 "$d/bin/"*
  cp LICENSE "$d/"
  jq -n --arg n "@vall.fyi/cli-$t" --arg v "$VERSION" --arg os "$nos" --arg cpu "$arch" --arg t "$t" '{
    name: $n, version: $v, description: "The \($t) binary of @vall.fyi/cli. Install @vall.fyi/cli instead.",
    os: [$os], cpu: [$cpu], files: ["bin", "LICENSE"], preferUnplugged: true,
    homepage: "https://vall.fyi/docs/platform/cli", repository: { type: "git", url: "git+https://github.com/vall-fyi/cli.git" },
    bugs: { url: "https://github.com/vall-fyi/cli/issues" },
    author: "vAll (https://vall.fyi)", license: "MIT" }' > "$d/package.json"
  deps=$(jq --arg n "@vall.fyi/cli-$t" --arg v "$VERSION" '. + {($n): $v}' <<<"$deps")
done
mkdir -p "$NPM/cli/bin"
cp npm/cli/bin/vall.js "$NPM/cli/bin/"; cp LICENSE README.md "$NPM/cli/"
jq --arg v "$VERSION" --argjson d "$deps" '.version = $v | .optionalDependencies = $d' npm/cli/package.json > "$NPM/cli/package.json"
mkdir -p "$NPM/env/bin"
cp dist/env/vall-env.mjs "$NPM/env/bin/vall-env.mjs"; cp LICENSE "$NPM/env/"; cp npm/env/README.md "$NPM/env/"
jq --arg v "$VERSION" '.version = $v' npm/env/package.json > "$NPM/env/package.json"
for d in "$NPM"/cli*/ "$NPM"/env/; do (cd "$NPM" && npm pack "./$(basename "$d")" --silent >/dev/null); done
ls -la "$NPM"/*.tgz | awk '{print $5, $9}'
