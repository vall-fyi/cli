// Credentials for a call to one app, highest first:
//   1. VALL_<APP>_API_KEY, then VALL_API_KEY: an API key (CI, servers). Keys belong to one org and one app (the app that made it).
//   2. The `vall login` session: a refresh token for accounts' CLI device grant, exchanged for an access token (1 h, one org,
//      works with every app) that is cached in tokens.json per org.
// Org: --org (sets VALL_ORG), VALL_ORG, `vall org use`, else the org picked when signing in.
import { hostname } from "node:os";
import { readConfig, readJson, writeConfig, writeJson } from "./config";
import * as keychain from "./keychain";
import { launch, sleep, which } from "./sys";
import { CliError, die } from "./out";
import { VERSION } from "../version";

export const ACCOUNTS = () => (process.env.VALL_ACCOUNTS_URL ?? "https://accounts.vall.fyi").replace(/\/+$/, "");
export type OrgRef = { id: string; handle: string; name: string; role?: string };
type Cached = { token: string; exp: number; org: OrgRef };

export const envKey = (app?: string) =>
  (app && process.env[`VALL_${app.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`]) || process.env.VALL_API_KEY || undefined;
export const keyVar = (app: string) => `VALL_${app.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
let loaded: string | null | undefined, loadedFor: string | undefined;
/** The `vall login` session, read once per sign-in (a keychain lookup starts a program). Re-read when config.json names
 *  another session, so a long-running `vall mcp` follows `vall logout` / `vall login` in another terminal. */
export const session = () => {
  const c = readConfig();
  if (loaded === undefined || loadedFor !== c.session) { loaded = keychain.load(c.store); loadedFor = c.session; }
  return loaded;
};
const forget = () => { loaded = undefined; };
/** Seconds an access token is used for: the server's expires_in, capped by VALL_TOKEN_TTL (tests shorten it). */
const ttl = (serverSecs: number) => Math.min(serverSecs, Number(process.env.VALL_TOKEN_TTL) > 0 ? Number(process.env.VALL_TOKEN_TTL) : Infinity);
export const orgWanted = () => process.env.VALL_ORG || readConfig().org || "";

async function accounts(path: string, init: RequestInit & { body?: string } = {}) {
  let r: Response;
  try {
    r = await fetch(`${ACCOUNTS()}${path}`, { ...init, headers: { "user-agent": `vall/${VERSION}`, accept: "application/json", ...(init.headers ?? {}) } });
  } catch (e) { return die(`Can't reach ${ACCOUNTS()}: ${(e as Error).message}`); }
  const j = (await r.json().catch(() => ({}))) as any;
  return { r, j };
}
export const accountsJson = (path: string, init: RequestInit & { body?: string } = {}) => accounts(path, init);

/** An access token for the org (cached until a minute before it expires). */
export async function accessToken(force = false): Promise<Cached> {
  const s = session();
  if (!s) return die("Not signed in. Run `vall login`, or set VALL_API_KEY (an API key from the app's settings) for CI.", 4);
  const want = orgWanted(), key = want || "_default";
  const cache = readJson<Record<string, Cached>>("tokens.json", {});
  const hit = cache[key];
  if (!force && hit && hit.exp - Math.min(60, ttl(3600) / 2) > Date.now() / 1000) return hit;
  const { r, j } = await accounts("/api/cli/token", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ grant_type: "refresh_token", refresh_token: s, org: want }) });
  if (!r.ok) {
    // Revoked or signed out: drop it, unless another sign-in replaced it meanwhile (a long-running vall mcp).
    if (j.error === "invalid_grant") { forget(); if (session() === s) { keychain.remove(); writeJson("tokens.json", {}); } forget(); }
    return die(j.error_description ?? j.error?.message ?? `accounts: HTTP ${r.status}`, j.error === "invalid_grant" ? 4 : 1);
  }
  const got: Cached = { token: j.access_token, exp: Math.floor(Date.now() / 1000) + ttl(Number(j.expires_in ?? 3600)), org: j.org };
  // drop expired entries while we're here
  const next = Object.fromEntries(Object.entries(cache).filter(([, v]) => v.exp > Date.now() / 1000));
  writeJson("tokens.json", { ...next, [key]: got });
  return got;
}

/** The bearer for one app. */
export async function bearer(app: string, force = false): Promise<{ token: string; via: "api_key" | "session"; org?: OrgRef }> {
  const k = envKey(app);
  if (k) return { token: k, via: "api_key" };
  if (!session()) return die(`Not signed in. Run \`vall login\`, or set ${keyVar(app)} (an API key from ${app}'s Settings → API keys) for CI.`, 4);
  const t = await accessToken(force);
  return { token: t.token, via: "session", org: t.org };
}

/** RFC 8628 device flow against accounts: show the code, open the browser, poll, keep the session. */
export async function login(o: { browser: boolean; org?: string; print: (s: string) => void }) {
  const name = `vall CLI on ${hostname()}`.slice(0, 80);
  const { r, j: d } = await accounts("/api/cli/device/code", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name }) });
  if (!r.ok || !d.device_code) return die(`accounts: ${d.error?.message ?? d.error_description ?? `HTTP ${r.status}`}`);
  o.print(`First copy your one-time code: ${d.user_code}`);
  o.print(`Then open ${d.verification_uri_complete} and approve it.`);
  if (o.browser && openBrowser(d.verification_uri_complete)) o.print("(Opened it in your browser.)");
  let interval = Math.max(1, Number(d.interval ?? 5));
  const until = Date.now() + Number(d.expires_in ?? 600) * 1000;
  while (Date.now() < until) {
    await sleep(interval * 1000);
    const { r: tr, j: t } = await accounts("/api/cli/token", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: d.device_code }) });
    if (tr.ok && t.refresh_token) {
      const store = keychain.save(t.refresh_token);
      forget();
      writeJson("tokens.json", {});
      writeConfig({ store, user: t.user?.email, session: t.session, org: o.org || t.org?.handle });
      return { user: t.user as { email: string; name: string }, org: t.org as OrgRef, store };
    }
    if (t.error === "authorization_pending") continue;
    if (t.error === "slow_down") { interval += 5; continue; }
    return die(t.error_description ?? t.error ?? `accounts: HTTP ${tr.status}`);
  }
  return die("The code expired before it was approved. Run `vall login` again.");
}

export async function logout() {
  const s = session();
  if (s) await accounts("/api/cli/logout", { method: "POST", headers: { authorization: `Bearer ${s}` } }).catch(() => null);
  keychain.remove();
  forget();
  writeJson("tokens.json", {});
  writeConfig({ user: undefined, session: undefined, store: undefined });
  return !!s;
}

export async function me() {
  const s = session();
  if (!s) return null;
  const { r, j } = await accounts("/api/cli/me", { headers: { authorization: `Bearer ${s}` } });
  if (r.status === 401) throw new CliError("Signed out: run `vall login` again.", 4);
  if (!r.ok) return die(j.error?.message ?? `accounts: HTTP ${r.status}`);
  return j as { user: { id: string; email: string; name: string }; session: { id: string; name: string; defaultOrg: string };
    orgs: (OrgRef & { kind: string; role: string })[]; apps: { id: string; name: string; url: string }[] };
}

export function openBrowser(url: string) {
  if (process.env.VALL_NO_BROWSER) return false;
  const cmd = process.platform === "darwin" ? ["open", url] : process.platform === "win32" ? ["cmd", "/c", "start", "", url]
    : process.env.DISPLAY || process.env.WAYLAND_DISPLAY ? ["xdg-open", url] : null;
  if (!cmd || !which(cmd[0]!)) return false;
  return launch(cmd);
}
