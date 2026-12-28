// vall update [--version x.y.z] [--check]: the latest vall. Installed with npm or bun (https://vall.fyi/cli/install.sh, or
// npm i -g @vall.fyi/cli): through that package manager, version from the npm registry. A standalone binary
// (https://vall.fyi/install.sh): replaced with the latest release, checksum verified.
// Releases (scripts/build.sh output): <base>/latest/download/{VERSION,SHA256SUMS,vall-<os>-<arch>[.exe]}, and
// <base>/download/v<version>/… for one version. Base: VALL_DOWNLOAD_URL or https://github.com/vall-fyi/cli/releases.
import { spawnSync } from "node:child_process";
import { chmodSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, has, str } from "../core/args";
import { die, info, log } from "../core/out";
import { VERSION } from "../version";

export const DOWNLOADS = () => (process.env.VALL_DOWNLOAD_URL ?? "https://github.com/vall-fyi/cli/releases").replace(/\/+$/, "");
export const asset = () => {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  return `vall-${os}-${arch}${os === "windows" ? ".exe" : ""}`;
};
const get = async (url: string) => {
  const r = await fetch(url, { headers: { "user-agent": `vall/${VERSION}` } }).catch((e) => die(`Can't reach ${url}: ${e.message}`));
  if (!r.ok) return die(`${url}: HTTP ${r.status}`);
  return r;
};
const newer = (a: string, b: string) => { // a > b, semver-ish
  const x = a.split(/[.-]/).map(Number), y = b.split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

export async function update(argv: string[]) {
  const p = parse(argv, { bool: ["check", "force"], cmds: { "": "check force version" } });
  if (has(p, "help")) return log("vall update [--check] [--version x.y.z] [--force]\n\nInstalled with npm or bun: updates the global @vall.fyi/cli package. A standalone binary: replaced with the release's.");
  const exe = process.execPath;
  if (/node_modules[\\/]@vall\.fyi[\\/]cli-/.test(exe)) return viaPackageManager(exe, str(p, "version")?.replace(/^v/, ""), has(p, "check"), has(p, "force"));
  if (VERSION === "dev" && !has(p, "force")) return die("Running from source (version dev): nothing to update. `git pull` instead.", 2);
  const want = str(p, "version")?.replace(/^v/, "");
  const base = want ? `${DOWNLOADS()}/download/v${want}` : `${DOWNLOADS()}/latest/download`;
  const latest = want ?? (await (await get(`${base}/VERSION`)).text()).trim();
  if (!want && !newer(latest, VERSION) && !has(p, "force")) return info(`vall ${VERSION} is the latest.`);
  if (has(p, "check")) return log(`vall ${latest} is available (you have ${VERSION}). Run \`vall update\`.`);
  const name = asset();
  const sums = await (await get(`${base}/SHA256SUMS`)).text();
  const expected = sums.split("\n").map((l) => l.trim().split(/\s+\*?/)).find(([, f]) => f === name)?.[0];
  if (!expected) return die(`No ${name} in that release.`);
  const bin = new Uint8Array(await (await get(`${base}/${name}`)).arrayBuffer());
  const got = new Bun.CryptoHasher("sha256").update(bin).digest("hex");
  if (got !== expected) return die(`Checksum mismatch for ${name}: refusing to install it.`);
  const tmp = join(dirname(exe), `.vall-update-${process.pid}`);
  try {
    writeFileSync(tmp, bin, { mode: 0o755 });
    chmodSync(tmp, 0o755);
    if (process.platform === "win32") { rmSync(`${exe}.old`, { force: true }); renameSync(exe, `${exe}.old`); }
    renameSync(tmp, exe);
  } catch (e) {
    rmSync(tmp, { force: true });
    return die(`Can't replace ${exe}: ${(e as Error).message}${(e as any).code === "EACCES" ? " (try sudo vall update)" : ""}`);
  }
  info(`Updated vall ${VERSION} → ${latest}.`);
}

const NPM_REGISTRY = () => (process.env.VALL_NPM_REGISTRY ?? "https://registry.npmjs.org").replace(/\/+$/, "");
/** npm / bun global install: ask the registry, then let the package manager that installed vall replace it. */
async function viaPackageManager(exe: string, want: string | undefined, check: boolean, force: boolean) {
  const latest = want ?? String(((await (await get(`${NPM_REGISTRY()}/@vall.fyi/cli/latest`)).json()) as any).version ?? "");
  if (!latest) return die("The npm registry didn't say which version is the latest.");
  if (!want && !newer(latest, VERSION) && !force) return info(`vall ${VERSION} is the latest.`);
  if (check) return log(`vall ${latest} is available (you have ${VERSION}). Run \`vall update\`.`);
  const bun = /[\\/]\.bun[\\/]/.test(exe);
  const cmd = bun ? ["bun", "add", "-g", `@vall.fyi/cli@${latest}`] : ["npm", "i", "-g", `@vall.fyi/cli@${latest}`];
  if (exe.includes("_npx")) return die(`This vall runs through npx: use npx @vall.fyi/cli@${latest} (or install it: npm i -g @vall.fyi/cli).`, 2);
  info(`$ ${cmd.join(" ")}`);
  const r = spawnSync(cmd[0]!, cmd.slice(1), { stdio: "inherit", shell: process.platform === "win32" });
  if (r.error || r.status !== 0) return die(`${cmd.join(" ")} failed${r.error ? `: ${r.error.message}` : ""}${!bun && process.platform !== "win32" ? " (a root-owned npm prefix needs sudo)" : ""}.`);
  info(`Updated vall ${VERSION} → ${latest}.`);
}
