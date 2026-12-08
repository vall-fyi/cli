// --oidc and `vall login --oidc` against stand-ins (no network): GitHub's token service, accounts' /oidc/exchange, the Env API.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, rmSync, statSync } from "node:fs";

const T = `${import.meta.dir}/.tmp-oidctest-${process.pid}`;
rmSync(T, { recursive: true, force: true }); mkdirSync(T, { recursive: true });
const seen: { ghAudience: string[]; exchanged: any[]; bearers: string[] } = { ghAudience: [], exchanged: [], bearers: [] };
let n = 0, refuse = false;
const srv = Bun.serve({ port: 0, async fetch(req) {
  const u = new URL(req.url), j = (x: unknown, s = 200) => Response.json(x, { status: s });
  if (u.pathname === "/gh-token") {
    if (req.headers.get("authorization") !== "bearer req-tok") return j({}, 401);
    seen.ghAudience.push(u.searchParams.get("audience") ?? ""); return j({ value: `idtoken-${++n}` });
  }
  if (u.pathname === "/oidc/exchange") {
    const b = await req.json(); seen.exchanged.push(b);
    if (refuse) return j({ error: { code: "no_rule_matched", message: "No rule matched: repository acme/web ref refs/heads/dev." } }, 403);
    return j({ access_token: `vk_live_ci${n}`, token_type: "Bearer", expires_in: 900, scope: "env:secrets:read", org: { id: "1", handle: "acme", name: "Acme" }, rule: { id: "9", name: "deploy" } });
  }
  if (u.pathname === "/api/v1/projects/p/envs/prod/vars") { seen.bearers.push(req.headers.get("authorization") ?? ""); return j([{ key: "A", secret: true, value: "s3cret", version: 1 }]); }
  return j({ error: "not found" }, 404);
} });
const URL_ = `http://127.0.0.1:${srv.port}`;
const base = { ...process.env, HOME: T, VALL_CONFIG_DIR: `${T}/cfg`, VALL_KEYRING: "0", VALL_ACCOUNTS_URL: URL_, VALL_ENV_URL: URL_, VALL_API_KEY: "", VALL_ENV_API_KEY: "",
  ACTIONS_ID_TOKEN_REQUEST_URL: `${URL_}/gh-token?api-version=2.0`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: "req-tok", GITHUB_ACTIONS: "true", VALL_OIDC: "" };
async function sh(bin: "env-main" | "main", args: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawn(["bun", `${import.meta.dir}/../src/${bin}.ts`, ...args], { cwd: T, env: { ...base, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
afterAll(() => { srv.stop(true); rmSync(T, { recursive: true, force: true }); });

test("vall-env run --oidc: GitHub token with accounts' audience → exchange → Env with the CI token; cached for the next command", async () => {
  const r = await sh("env-main", ["run", "--oidc", "-p", "p", "-e", "prod", "--", "sh", "-c", "printf %s \"$A\""], { VALL_OIDC_AUDIENCE: "https://accounts.vall.fyi" });
  expect(r.err).toBe(""); expect(r.code).toBe(0); expect(r.out).toBe("s3cret");
  expect(seen.ghAudience).toEqual(["https://accounts.vall.fyi"]);
  expect(seen.exchanged[0]).toMatchObject({ token: "idtoken-1" });
  expect(seen.bearers.at(-1)).toBe("Bearer vk_live_ci1");
  expect(statSync(`${T}/cfg/oidc.json`).mode & 0o777).toBe(0o600);
  await sh("env-main", ["pull", "--oidc", "-p", "p", "-e", "prod"]);
  expect(seen.exchanged.length).toBe(1); // reused until it expires
});

test("--oidc after -- belongs to the command; vall login --oidc then plain commands use it; whoami; logout", async () => {
  rmSync(`${T}/cfg`, { recursive: true, force: true });
  const l = await sh("main", ["login", "--oidc", "--org", "acme", "--rule", "deploy"]);
  expect(l.code).toBe(0); expect(l.err).toContain("Signed in for CI: Acme (acme) · rule deploy");
  expect(seen.exchanged.at(-1)).toMatchObject({ org: "acme", rule: "deploy" });
  const r = await sh("main", ["env", "export", "-p", "p", "-e", "prod"]);
  expect(r.code).toBe(0); expect(r.out).toContain("A=\"s3cret\"");
  const w = await sh("main", ["whoami", "--json"]);
  expect(JSON.parse(w.out)).toMatchObject({ via: "oidc", org: { handle: "acme" }, rule: { name: "deploy" } });
  const t = await sh("main", ["token"]);
  expect(t.out.trim()).toMatch(/^vk_live_ci\d+$/);
  expect((await sh("main", ["logout"])).code).toBe(0);
  expect((await sh("main", ["env", "export", "-p", "p", "-e", "prod"])).code).toBe(4);
});

test("refusals and no token source say why", async () => {
  rmSync(`${T}/cfg`, { recursive: true, force: true });
  refuse = true;
  const r = await sh("env-main", ["export", "--oidc", "-p", "p", "-e", "prod"]);
  expect(r.code).toBe(4); expect(r.err).toContain("CI sign-in refused: No rule matched: repository acme/web");
  refuse = false;
  const g = await sh("env-main", ["export", "--oidc", "-p", "p"], { ACTIONS_ID_TOKEN_REQUEST_URL: "", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "" });
  expect(g.code).toBe(4); expect(g.err).toContain("id-token: write");
  const gl = await sh("env-main", ["export", "--oidc", "-p", "p", "-e", "prod"], { ACTIONS_ID_TOKEN_REQUEST_URL: "", GITHUB_ACTIONS: "", VALL_ID_TOKEN: "gitlab-jwt" });
  expect(gl.code).toBe(0); expect(seen.exchanged.at(-1)).toMatchObject({ token: "gitlab-jwt" });
});
