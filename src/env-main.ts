#!/usr/bin/env node
// vall-env: just `vall env`, as a small separate program for CI and deployments. Same source as `vall env`
// (src/apps/env.ts and src/core/); built two ways by scripts/build.sh:
//   dist/env/vall-env.mjs         one JS file for Node ≥ 18 or Bun (npm @vall.fyi/env: npx @vall.fyi/env run -- …)
//   dist/release/vall-env-<os>-<arch>   a compiled binary (bun build --compile) next to vall's
// Credentials: --oidc in CI (no secret at all), VALL_ENV_API_KEY or VALL_API_KEY (no login, no keychain needed), else the session `vall login` left.
import { env } from "./apps/env";
import { takeOidcFlag, UsageError } from "./core/args";
import { CliError, info, log } from "./core/out";
import { VERSION } from "./version";

export async function main(argv: string[]) {
  const i = argv.findIndex((a) => a === "--org" || a.startsWith("--org="));
  if (i >= 0) {
    const v = argv[i]!.includes("=") ? argv[i]!.split("=")[1] : argv[i + 1];
    if (!v) { info("--org needs a handle"); return 2; }
    process.env.VALL_ORG = v;
    argv = [...argv.slice(0, i), ...argv.slice(i + (argv[i]!.includes("=") ? 1 : 2))];
  }
  argv = takeOidcFlag(argv);
  if (argv[0] === "-v" || argv[0] === "--version" || argv[0] === "version") { log(VERSION); return 0; }
  if (argv[0] === "help") argv = ["--help"];
  try {
    await env(argv, "vall-env");
    return typeof process.exitCode === "number" ? process.exitCode : 0;
  } catch (e) {
    if (e instanceof CliError) { info(`vall-env: ${e.message}`); return e.code; }
    if (e instanceof UsageError) { info(`vall-env: ${e.message}`); return 2; }
    throw e;
  }
}

// import.meta.main is Bun's; under Node the bundle is always the entry point.
if ((import.meta as any).main !== false) main(process.argv.slice(2)).then((code) => process.exit(code));
