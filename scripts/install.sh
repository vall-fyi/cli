#!/bin/sh
# Installs vall, the vAll command line: https://vall.fyi/docs/platform/cli
#   curl -fsSL https://vall.fyi/install.sh | sh
#   curl -fsSL https://vall.fyi/install.sh | sh -s -- --env-only    just vall-env (`vall env` alone, for CI and servers)
# Downloads the binary for this OS and CPU from the release, checks it against the release's SHA256SUMS, and puts it in
# /usr/local/bin when that's writable, else ~/.local/bin. Settings (environment):
#   VALL_VERSION=1.2.3       a specific version (default: the latest)
#   VALL_INSTALL_DIR=/path   where to put it
#   VALL_DOWNLOAD_URL=…      release base (default https://github.com/vall-fyi/cli/releases)
set -eu

name=vall
for a in "$@"; do
  case "$a" in
    --env-only) name=vall-env ;;
    *) printf 'vall install: unknown option %s (use --env-only for vall-env)\n' "$a" >&2; exit 2 ;;
  esac
done
[ "${VALL_INSTALL_ENV_ONLY:-}" = 1 ] && name=vall-env

say() { printf '%s\n' "$*" >&2; }
fail() { say "vall install: $*"; exit 1; }

case "$(uname -s)" in
  Linux) os=linux ;;
  Darwin) os=darwin ;;
  MINGW* | MSYS* | CYGWIN*) fail "on Windows, use npm (npm i -g @vall.fyi/cli) or download vall-windows-x64.exe from the release page." ;;
  *) fail "unsupported OS $(uname -s). Try npm i -g @vall.fyi/cli" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch=x64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) fail "unsupported CPU $(uname -m)" ;;
esac
# Apple silicon running this shell under Rosetta: take the native build.
if [ "$os" = darwin ] && [ "$arch" = x64 ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = 1 ]; then arch=arm64; fi

base=${VALL_DOWNLOAD_URL:-https://github.com/vall-fyi/cli/releases}
if [ -n "${VALL_VERSION:-}" ]; then url="$base/download/v${VALL_VERSION#v}"; else url="$base/latest/download"; fi
asset="$name-$os-$arch"

if command -v curl >/dev/null 2>&1; then get() { curl -fsSL --retry 2 -o "$2" "$1"; }
elif command -v wget >/dev/null 2>&1; then get() { wget -q -O "$2" "$1"; }
else fail "needs curl or wget"; fi
if command -v sha256sum >/dev/null 2>&1; then sum() { sha256sum "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then sum() { shasum -a 256 "$1" | cut -d' ' -f1; }
else fail "needs sha256sum or shasum to check the download"; fi

tmp=$(mktemp -d 2>/dev/null || mktemp -d -t vall)
trap 'rm -rf "$tmp"' EXIT INT TERM
say "Downloading $asset…"
get "$url/$asset" "$tmp/$name" || fail "couldn't download $url/$asset"
get "$url/SHA256SUMS" "$tmp/SHA256SUMS" || fail "couldn't download $url/SHA256SUMS"
want=$(awk -v f="$asset" '$2 == f || $2 == "*" f { print $1 }' "$tmp/SHA256SUMS")
[ -n "$want" ] || fail "$asset isn't in SHA256SUMS"
[ "$(sum "$tmp/$name")" = "$want" ] || fail "checksum mismatch for $asset: not installing it"
chmod 755 "$tmp/$name"

dir=${VALL_INSTALL_DIR:-}
if [ -z "$dir" ]; then
  if [ -w /usr/local/bin ]; then dir=/usr/local/bin; else dir="$HOME/.local/bin"; fi
fi
mkdir -p "$dir" || fail "can't create $dir"
mv -f "$tmp/$name" "$dir/$name" || fail "can't write $dir/$name (set VALL_INSTALL_DIR, or run with sudo)"
v=$("$dir/$name" --version 2>/dev/null) || { rm -f "$dir/$name"; fail "$asset doesn't run on this system (musl-based Linux such as Alpine isn't supported yet: use a glibc image)"; }
say "Installed $name $v to $dir/$name"
case ":$PATH:" in
  *":$dir:"*) ;;
  *) say "Add $dir to your PATH:  export PATH=\"$dir:\$PATH\"" ;;
esac
if [ "$name" = vall ]; then say "Next: vall login"; else say "Next: export VALL_ENV_API_KEY=… and vall-env run -- <command>"; fi
