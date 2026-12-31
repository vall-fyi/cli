#!/usr/bin/env node
// @vall.fyi/cli launcher: runs the prebuilt vall binary from the platform package npm installed next to it
// (optionalDependencies with os/cpu, like esbuild). No postinstall script, no download at install time.
"use strict";
const { spawnSync } = require("child_process");
const os = { win32: "windows", darwin: "darwin", linux: "linux" }[process.platform];
const arch = { x64: "x64", arm64: "arm64" }[process.arch];
const pkg = `@vall.fyi/cli-${os}-${arch}`;
let bin = process.env.VALL_BINARY_PATH;
if (!bin) {
  try {
    bin = require.resolve(`${pkg}/bin/vall${os === "windows" ? ".exe" : ""}`);
  } catch {
    console.error(`vall: no binary for ${process.platform}-${process.arch}: ${os && arch ? `${pkg} wasn't installed (npm skipped optional dependencies, or this version was published minutes ago and npm doesn't have the file yet). Reinstall without --omit=optional, try again in a few minutes,` : "this platform isn't supported yet;"} or use: curl -fsSL https://vall.fyi/install.sh | sh`);
    process.exit(1);
  }
}
const r = spawnSync(bin, process.argv.slice(2), { stdio: "inherit" });
if (r.error) {
  // The Linux binary needs glibc: without it the kernel answers ENOENT for a file that is there.
  const musl = os === "linux" && r.error.code === "ENOENT" && require("fs").existsSync(bin);
  console.error(musl ? "vall: this binary needs glibc and doesn't run on Alpine (musl). Use a Debian or Ubuntu based image, or for Env only: npx @vall.fyi/env"
    : `vall: couldn't start ${bin}: ${r.error.message}`);
  process.exit(1);
}
if (r.signal) process.kill(process.pid, r.signal);
process.exit(r.status === null ? 1 : r.status);
