// vall update [--version x.y.z] [--check]: replace this binary with the latest release, checksum verified.
// Releases (scripts/build.sh output): <base>/latest/download/{VERSION,SHA256SUMS,vall-<os>-<arch>[.exe]}, and
// <base>/download/v<version>/… for one version. Base: VALL_DOWNLOAD_URL or https://github.com/vall-fyi/cli/releases.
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
  const p = parse(argv, { bool: ["check", "force"] });
  if (has(p, "help")) return log("vall update [--check] [--version x.y.z] [--force]\n\nInstalled with npm? Use `npm i -g @vall.fyi/cli@latest` instead.");
  const exe = process.execPath;
  if (/node_modules[\\/]@vall\.fyi[\\/]cli-/.test(exe)) return die("This vall came from npm: run `npm i -g @vall.fyi/cli@latest` (or use npx).", 2);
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
