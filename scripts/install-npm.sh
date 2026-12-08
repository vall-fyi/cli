#!/bin/sh
# Installs or updates vall, the vAll command line, with npm (or bun): https://vall.fyi/docs/platform/cli
#   curl -fsSL https://vall.fyi/cli/install.sh | sh
# Run it again any time: it updates to the latest (or does nothing when vall is already the latest). `vall update` does the
# same afterwards. Needs Node.js >= 18 with npm, or Bun >= 1.1; with neither it installs the standalone binary instead
# (https://vall.fyi/install.sh). Settings (environment):
#   VALL_VERSION=1.2.3          a specific version (default: the latest)
#   VALL_INSTALLER=npm|bun      pick the package manager (default: npm when Node is there, else bun)
set -eu

say() { printf '%s\n' "$*" >&2; }
fail() { say "vall install: $*"; exit 1; }
has() { command -v "$1" >/dev/null 2>&1; }
major() { printf '%s' "$1" | sed 's/^v//' | cut -d. -f1; }
minor() { printf '%s' "$1" | sed 's/^v//' | cut -d. -f2; }

want=${VALL_VERSION:-latest}
want=${want#v}
pm=${VALL_INSTALLER:-}
node_ok=0
if has node && has npm; then
  nv=$(node --version 2>/dev/null || echo v0)
  if [ "$(major "$nv")" -ge 18 ] 2>/dev/null; then node_ok=1; else say "Node $nv is too old for npm installs (need >= 18)."; fi
fi
bun_ok=0
if has bun; then
  bv=$(bun --version 2>/dev/null || echo 0)
  if [ "$(major "$bv")" -gt 1 ] 2>/dev/null || { [ "$(major "$bv")" -eq 1 ] && [ "$(minor "$bv")" -ge 1 ]; } 2>/dev/null; then bun_ok=1; else say "Bun $bv is too old (need >= 1.1)."; fi
fi
if [ -z "$pm" ]; then
  if [ $node_ok = 1 ]; then pm=npm; elif [ $bun_ok = 1 ]; then pm=bun; fi
fi

if [ -z "$pm" ]; then
  say "No Node.js >= 18 or Bun >= 1.1 here: installing the standalone binary instead."
  if has curl; then curl -fsSL https://vall.fyi/install.sh | sh; else wget -qO- https://vall.fyi/install.sh | sh; fi
  exit $?
fi

# Already there and current? Nothing to do.
if has vall; then
  have=$(vall --version 2>/dev/null || echo none)
  if [ "$want" = latest ]; then
    latest=$(npm view @vall.fyi/cli version 2>/dev/null || curl -fsSL https://registry.npmjs.org/@vall.fyi/cli/latest 2>/dev/null | sed -n 's/.*"version":"\([^"]*\)".*/\1/p' || true)
  else latest=$want; fi
  if [ -n "$latest" ] && [ "$have" = "$latest" ]; then
    say "vall $have is already installed and up to date ($(command -v vall))."
    vall --version
    exit 0
  fi
fi

case "$pm" in
  npm)
    [ $node_ok = 1 ] || fail "VALL_INSTALLER=npm needs Node.js >= 18 and npm."
    prefix=$(npm prefix -g 2>/dev/null || echo /usr/local)
    if [ -w "$prefix/lib" ] || [ -w "$prefix/lib/node_modules" ] || [ "$(id -u)" = 0 ] || { [ ! -d "$prefix/lib" ] && [ -w "$prefix" ]; }; then
      say "npm i -g @vall.fyi/cli@$want"
      npm i -g "@vall.fyi/cli@$want" >&2 || fail "npm install failed"
      bindir="$prefix/bin"
    else
      # The global prefix belongs to root: install for this user instead of asking for sudo.
      say "npm's global prefix ($prefix) isn't writable: installing into ~/.local"
      npm i -g --prefix "$HOME/.local" "@vall.fyi/cli@$want" >&2 || fail "npm install failed"
      bindir="$HOME/.local/bin"
    fi
    ;;
  bun)
    [ $bun_ok = 1 ] || fail "VALL_INSTALLER=bun needs Bun >= 1.1."
    say "bun add -g @vall.fyi/cli@$want"
    bun add -g "@vall.fyi/cli@$want" >&2 || fail "bun install failed"
    bindir="${BUN_INSTALL:-$HOME/.bun}/bin"
    ;;
  *) fail "VALL_INSTALLER must be npm or bun" ;;
esac

vall="$bindir/vall"
[ -x "$vall" ] || vall=$(command -v vall || true)
[ -n "$vall" ] || fail "installed, but can't find the vall command (looked in $bindir)"
if ! v=$("$vall" --version 2>/dev/null); then
  # bun without Node: the package's launcher is a Node script. Fall back to the binary.
  if [ "$pm" = bun ] && [ $node_ok = 0 ]; then
    say "The npm package needs Node.js to start; installing the standalone binary instead."
    bun remove -g @vall.fyi/cli >/dev/null 2>&1 || true
    if has curl; then curl -fsSL https://vall.fyi/install.sh | sh; else wget -qO- https://vall.fyi/install.sh | sh; fi
    exit $?
  fi
  fail "installed, but $vall doesn't start"
fi
say "Installed vall $v ($vall)."
vdir=$(dirname "$vall")
case ":$PATH:" in
  *":$vdir:"*) ;;
  *) say "Add $vdir to your PATH:  export PATH=\"$vdir:\$PATH\"" ;;
esac
say "Next: vall login, then connect your agent: claude mcp add vall -- vall mcp"
"$vall" --version
