// Local state in the config dir: config.json (default org, how the session is stored) and tokens.json (short-lived access
// tokens per org, so most commands don't call accounts). Both 0600 in a 0700 dir. The session itself goes to the OS keychain
// when there is one (keychain.ts), else credentials.json here, 0600.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const configDir = () =>
  process.env.VALL_CONFIG_DIR ??
  (process.platform === "win32" ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "vall")
    : join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "vall"));

export type Config = { org?: string; user?: string; store?: "keychain" | "file"; session?: string; lastUpdateCheck?: number;
  /** `vall login --oidc`: CI sign-in (auth.ts oidcToken) with these defaults. */ oidc?: { org?: string; rule?: string; apps?: string } };

export function readJson<T>(name: string, fallback: T): T {
  try { return JSON.parse(readFileSync(join(configDir(), name), "utf8")) as T; } catch { return fallback; }
}
/** Atomic write, 0600, in a 0700 dir. */
export function writeJson(name: string, value: unknown) {
  const dir = configDir();
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = join(dir, name), tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  try { chmodSync(tmp, 0o600); } catch {}
  renameSync(tmp, p);
}
export const readConfig = () => readJson<Config>("config.json", {});
export const writeConfig = (patch: Partial<Config>) => writeJson("config.json", { ...readConfig(), ...patch });
