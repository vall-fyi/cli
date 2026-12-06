// vall-env's offline cache (legacy envs CLI, "encrypted offline cache"): after each successful fetch of an environment's values,
// `run` and `export` keep an encrypted copy; when Env can't be reached (network error or 5xx) they use it if it's younger than
// VALL_ENV_CACHE_TTL (default 72h; 0 turns the cache off). Only with an API key (VALL_ENV_API_KEY / VALL_API_KEY): the file key
// is derived from it, so the file alone is useless and the key alone already gets the same values from the server. A 401/403/404
// deletes the file (revoked key, lost access: don't keep serving old secrets). Dir: VALL_ENV_CACHE_DIR, else the OS cache dir.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Where = { url: string; project: string; env: string; key: string };
const sha = (s: string) => createHash("sha256").update(s).digest();
export const cacheDir = () => process.env.VALL_ENV_CACHE_DIR || (process.platform === "win32" ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "vall-env")
  : process.platform === "darwin" ? join(homedir(), "Library", "Caches", "vall-env") : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "vall-env"));
/** VALL_ENV_CACHE_TTL: "72h" (default), "30m", "7d", "3600" (seconds), "0" = off. In ms. */
export function ttl(): number {
  const m = /^(\d+(?:\.\d+)?)\s*([smhd]?)$/.exec((process.env.VALL_ENV_CACHE_TTL ?? "72h").trim());
  if (!m) return 72 * 3600_000;
  return Number(m[1]) * ({ "": 1, s: 1, m: 60, h: 3600, d: 86400 } as Record<string, number>)[m[2]!]! * 1000;
}
const aad = (w: Where) => Buffer.from(`${w.url}|${w.project}|${w.env}`);
const file = (w: Where) => join(cacheDir(), `${sha(`${w.url}|${w.project}|${w.env}|${sha(w.key).toString("hex")}`).toString("hex").slice(0, 32)}.enc`);
const fileKey = (w: Where) => sha(`vall-env-cache:${w.key}`);

export function write(w: Where, vars: Record<string, string>) {
  if (ttl() <= 0) return;
  try {
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", fileKey(w), iv);
    c.setAAD(aad(w));
    const body = Buffer.concat([iv, c.update(JSON.stringify({ at: Date.now(), vars })), c.final(), c.getAuthTag()]);
    mkdirSync(cacheDir(), { recursive: true, mode: 0o700 });
    const f = file(w), tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, f);
  } catch {} // a cache that can't be written isn't an error
}
/** The cached values and their age (ms), or null (none, too old, wrong key, damaged). */
export function read(w: Where): { vars: Record<string, string>; age: number } | null {
  if (ttl() <= 0) return null;
  try {
    const b = readFileSync(file(w)), d = createDecipheriv("aes-256-gcm", fileKey(w), b.subarray(0, 12));
    d.setAAD(aad(w)); d.setAuthTag(b.subarray(b.length - 16));
    const j = JSON.parse(Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString("utf8"));
    const age = Date.now() - Number(j.at);
    return age >= 0 && age < ttl() ? { vars: j.vars, age } : null;
  } catch { return null; }
}
export function wipe(w: Where) { try { rmSync(file(w), { force: true }); } catch {} }
export const ago = (ms: number) => ms < 90_000 ? `${Math.round(ms / 1000)}s` : ms < 5400_000 ? `${Math.round(ms / 60_000)}m` : ms < 172800_000 ? `${Math.round(ms / 3600_000)}h` : `${Math.round(ms / 86400_000)}d`;
