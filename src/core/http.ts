// Calls to an app's documented API (/api/v1, listed in its /openapi.json) with the right bearer.
import { bearer, envKey } from "./auth";
import { CliError, die, info } from "./out";
import { sleep } from "./sys";
import { VERSION } from "../version";

export const appUrl = (app: string) =>
  (process.env[`VALL_${app.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_URL`] ?? `https://${app}.vall.fyi`).replace(/\/+$/, "");
/** "/projects" → "/api/v1/projects"; "/api/…", "/openapi.json", "/.well-known/…" and other root paths given with a leading
 *  "/api" or "/." stay as they are. */
export const apiPath = (p: string) => {
  const x = p.startsWith("/") ? p : `/${p}`;
  return /^\/(api\/|openapi\.json|\.well-known\/|healthz)/.test(x) ? x : `/api/v1${x}`;
};
/** The same, or a whole address: `https://files.vall.fyi/f/1` is a route beside /api/v1. Only the app's own: the key goes nowhere else. */
export function callUrl(app: string, path: string) {
  if (!/^https?:\/\//i.test(path)) return new URL(appUrl(app) + apiPath(path));
  const u = new URL(path), own = new URL(appUrl(app)).origin;
  return u.origin === own ? u : die(`${u.origin} isn't ${app} (${own}): your sign-in isn't sent there.`, 2);
}
/** The app couldn't be reached at all (DNS, refused, timeout): vall-env run falls back to its offline cache on this. */
export class Unreachable extends CliError {}
export type Req = { query?: Record<string, string | number | boolean | undefined | null | string[]>; body?: unknown; headers?: Record<string, string>; raw?: BodyInit; signal?: AbortSignal };

export async function request(app: string, method: string, path: string, o: Req = {}): Promise<Response> {
  const url = callUrl(app, path);
  for (const [k, v] of Object.entries(o.query ?? {})) if (Array.isArray(v)) { url.searchParams.delete(k); for (const x of v) if (x !== "") url.searchParams.append(k, x); }
    else if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  const send = async (force: boolean) => {
    const b = await bearer(app, force);
    const headers: Record<string, string> = { authorization: `Bearer ${b.token}`, "user-agent": `vall/${VERSION}`, accept: "application/json", ...(o.headers ?? {}) };
    let body: BodyInit | undefined = o.raw;
    if (o.body !== undefined) { body = JSON.stringify(o.body); headers["content-type"] ??= "application/json"; }
    try { return { res: await fetch(url, { method, headers, body, signal: o.signal, redirect: "manual" }), via: b.via }; }
    catch (e) { throw new Unreachable(`Can't reach ${url.origin}: ${(e as Error).message}`); }
  };
  let { res, via } = await send(false);
  // A cached access token can be revoked (signed out elsewhere, org left): get a fresh one once.
  if (res.status === 401 && (via === "session" || via === "oidc")) ({ res } = await send(true));
  return res;
}

/** Error text from the platform's {"error": {"message", "details": {"upgradeUrl"}}} or {"error": "…"}. */
export async function errorText(app: string, res: Response) {
  const t = await res.text();
  let msg = `HTTP ${res.status}`;
  try {
    const j = JSON.parse(t), e = j.error;
    msg = typeof e === "string" ? e : e?.message ?? j.message ?? msg;
    if (e?.details?.upgradeUrl) msg += ` Upgrade: ${e.details.upgradeUrl}`;
  } catch { if (t.trim() && t.length < 300) msg = `${msg}: ${t.trim()}`; }
  if (res.status === 401 && envKey(app)) msg += `\nAPI keys work only with the app that created them: set VALL_${app.toUpperCase()}_API_KEY to a key from ${appUrl(app)}, or use \`vall login\`.`;
  return `${app}: ${msg}`;
}

/** JSON call that exits with the API's error message on failure. */
export async function api<T = any>(app: string, method: string, path: string, o: Req = {}): Promise<T> {
  const res = await request(app, method, path, o);
  if (!res.ok) return die(await errorText(app, res), res.status === 401 || res.status === 403 ? 4 : 1);
  if (res.status === 204) return undefined as T;
  const t = await res.text();
  try { return (t ? JSON.parse(t) : undefined) as T; } catch { return t as T; }
}
/** `api` GET for a loop that waits on a server's work: a deploy or a dropped network in between (up to a minute) doesn't end the wait. */
export async function poll<T = any>(app: string, path: string, query: Req["query"] = {}, graceMs = 60_000): Promise<T> {
  for (const until = Date.now() + graceMs; ;) {
    try { const res = await request(app, "GET", path, { query }); if (![502, 503, 504].includes(res.status)) { if (res.ok) return await res.json() as T; return die(await errorText(app, res), res.status === 401 || res.status === 403 ? 4 : 1); } }
    catch (e) { if (!(e instanceof Unreachable)) throw e; }
    if (Date.now() > until) return api<T>(app, "GET", path, { query });
    await sleep(Math.min(2000, graceMs / 10));
  }
}
/** Every page of a cursor-paged list ({data, nextCursor}), up to `max` rows; stopping there is said. */
export async function all<T = any>(app: string, path: string, query: Req["query"] = {}, max = 2000): Promise<T[]> {
  const out: T[] = [];
  for (let cursor: string | undefined; out.length < max;) {
    const p = await api<{ data: T[]; nextCursor?: string | null }>(app, "GET", path, { query: { ...query, limit: Math.min(100, max - out.length), cursor } });
    out.push(...(Array.isArray(p) ? (p as T[]) : p.data));
    if (Array.isArray(p) || !p.nextCursor) break;
    cursor = p.nextCursor;
    if (out.length >= max) info(`Showing ${out.length}; there are more.`);
  }
  return out;
}
