// vall token + vall mcp against stand-in accounts, registry and app MCP servers (no network): token refresh and expiry,
// tool aggregation and naming, explore tools, enable/disable + list_changed, read-only filter, profile / repo / flag precedence.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolveSettings, globMatch } from "../src/mcp/config";
import { isReadOnly, toolName } from "../src/mcp/server";
import { VERSION } from "../src/version";
import * as PC from "../src/apps/pass/crypto";

const T = `${import.meta.dir}/.tmp-mcptest-${process.pid}`;
rmSync(T, { recursive: true, force: true });
mkdirSync(`${T}/cfg`, { recursive: true }); mkdirSync(`${T}/repo/sub/deeper`, { recursive: true }); mkdirSync(`${T}/plain`, { recursive: true });

// ---- stand-in platform ----
let ttl = 3600, revoked = false, issued = 0;
const live = new Map<string, { exp: number; org: string }>();
const seen: string[] = []; // bearer per app call
const calls: any[] = [], feedback: { via: string | null; body: any }[] = [];
let fbStatus = 201;
const ORGS: Record<string, string> = { acme: "1", other: "2" };
const TASKS = [
  { name: "list_tasks", description: "Tasks with filters", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "create_task", description: "Create a task in a project", inputSchema: { type: "object", properties: { title: { type: "string" } } }, annotations: { readOnlyHint: false } },
  { name: "tasks.search", description: "Search tasks by text", inputSchema: { type: "object" } }, // no annotations: counts as a write
  { name: "delete_all", description: "Delete every task", inputSchema: { type: "object" } }, // no annotations: write by name
];
const NOTIFY = [
  { name: "send_notification", description: "Send a notification to a channel", inputSchema: { type: "object" }, annotations: { readOnlyHint: false } },
  { name: "list_destinations", description: "Where notifications go", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
];
// stand-in Pass: its /mcp lists request_item (with public_key) and its REST "approves" by sealing to the posted one-time key
const PASS = [
  { name: "request_item", description: "Ask for one item", inputSchema: { type: "object", properties: { item: { type: "string" }, reason: { type: "string" }, public_key: { type: "string" } }, required: ["reason", "public_key"] }, annotations: { readOnlyHint: false } },
  { name: "get_agent_request", description: "State", inputSchema: { type: "object", properties: { id: { type: "string" } } }, annotations: { readOnlyHint: true } },
];
PASS.push({ name: "ask_to_save", description: "Ask to save", inputSchema: { type: "object", properties: { name: { type: "string" }, reason: { type: "string" }, sealed: { type: "object" }, public_key: { type: "string" } } as any, required: ["name", "reason"] }, annotations: { readOnlyHint: false } },
  { name: "get_save_request", description: "Whether it was saved", inputSchema: { type: "object", properties: { id: { type: "string" } } } as any, annotations: { readOnlyHint: true } });
const passReqs = new Map<string, { pk: string; body: any }>();
let owner = await PC.newKeyPair(); // the person's own keys
const saves: any[] = [];
const flaky: ("lost" | "busy")[] = [];
const srv = Bun.serve({ port: 0, async fetch(req) {
  const u = new URL(req.url), j = (x: unknown, s = 200) => Response.json(x, { status: s });
  if (u.pathname === "/pass/api/v1/agent-requests" && req.method === "POST") {
    const b = (await req.json()) as any, id = String(100 + passReqs.size);
    passReqs.set(id, { pk: b.public_key, body: b });
    return j({ id, status: "pending", code: "x", code_required: b.reason === "typed", approve_url: "https://pass/agents" }, 201);
  }
  if (u.pathname === "/pass/api/v1/me") return j({ user: "7", keyset: { public_key: owner.publicKey } });
  if (u.pathname === "/pass/api/v1/save-requests") { saves.push(await req.json()); return j({ id: "501", status: "pending", approve_url: "https://pass/agents?r=501" }, 201); }
  if (u.pathname === "/pass/api/v1/save-requests/501") return j({ id: "501", status: "saved" });
  const pr = u.pathname.match(/^\/pass\/api\/v1\/agent-requests\/(\d+)$/);
  if (pr && req.method === "GET") {
    const r = passReqs.get(pr[1]!)!;
    const ans = { name: "GitHub", url: null, field: "password", value: `pw-for-${r.body.item}` };
    return j({ id: pr[1], status: "delivered", item_id: "9", sealed: await PC.sealTo(r.pk, new TextEncoder().encode(JSON.stringify(ans)) as PC.Bytes, PC.agentAad(pr[1]!, "9", r.pk)) });
  }
  if (u.pathname === "/api/v1/feedback" && req.method === "POST") {
    if (!live.has(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "")) return j({ error: { code: "unauthorized", message: "no" } }, 401);
    if (fbStatus !== 201) return j({ error: { code: "x", message: "internal words" } }, fbStatus);
    const body = (await req.json()) as any, had = feedback.some((x) => x.body.message === body.message);
    feedback.push({ via: req.headers.get("x-vall-via"), body });
    return j({ num: 41, duplicate: had }, had ? 200 : 201);
  }
  if (u.pathname === "/registry.json") return j({ apps: [
    { id: "tasks", name: "Tasks", summary: "Boards and todo lists." }, { id: "notify", name: "Notify", summary: "Send notifications." },
    { id: "files", name: "Files", summary: "Every file." }, { id: "gone", name: "Gone", summary: "x", available: false }] });
  if (u.pathname === "/api/cli/token") {
    const b = (await req.json()) as any;
    if (b.refresh_token !== "vk_cli_test" || revoked) return j({ error: "invalid_grant", error_description: "Signed out: run `vall login` again." }, 400);
    const handle = b.org || "acme";
    if (!ORGS[handle]) return j({ error: "invalid_request", error_description: `You aren't a member of ${handle}.` }, 400);
    const token = `vk_live_t${++issued}`;
    live.set(token, { exp: Date.now() + ttl * 1000, org: handle });
    return j({ access_token: token, token_type: "Bearer", expires_in: ttl, org: { id: ORGS[handle], handle, name: handle } });
  }
  const m = u.pathname.match(/^\/(\w+)\/mcp$/);
  if (m && req.method === "POST") {
    const app = m[1]!;
    if (app === "files") return j({ error: { code: "unauthorized", message: "API keys and tokens work on the routes in https://files/openapi.json; this one needs a signed-in session." } }, 401);
    const bearer = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const t = live.get(bearer);
    if (!t || t.exp < Date.now()) return j({ error: { code: "unauthorized", message: "Invalid, expired or revoked access token." } }, 401);
    seen.push(`${app}:${bearer}`);
    const msg = (await req.json()) as any;
    const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: msg.id, result }, { headers: app === "tasks" ? { "x-idempotency": "mcp" } : {} });
    if (msg.method === "tools/list") return ok({ tools: app === "tasks" ? TASKS : app === "pass" ? PASS : NOTIFY });
    if (msg.method === "tools/call") {
      const f = flaky.shift(); // an answer that gets lost: the call was done (or not), the client hears nothing useful
      if (f) { calls.push({ app, org: t.org, ...msg.params }); if (f === "busy") return ok({ isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: "still_running", message: "x" } }) }] });
        return new Response("<html>bad gateway</html>", { status: 502, headers: { "content-type": "text/html" } }); }
      calls.push({ app, org: t.org, ...msg.params });
      // an answer with extra fields: must come back unchanged
      return ok({ content: [{ type: "text", text: JSON.stringify({ app, org: t.org, tool: msg.params.name, args: msg.params.arguments }) }], structuredContent: { app, n: 7 } });
    }
    return j({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "unknown" } });
  }
  return j({ error: "not found" }, 404);
} });
const BASE = `http://127.0.0.1:${srv.port}`;
const ENV: Record<string, string> = { ...process.env as any, HOME: T, VALL_CONFIG_DIR: `${T}/cfg`, VALL_KEYRING: "0", VALL_NO_BROWSER: "1", VALL_API_KEY: "", VALL_ORG: "",
  VALL_ACCOUNTS_URL: BASE, VALL_REGISTRY_URL: `${BASE}/registry.json`, VALL_TASKS_URL: `${BASE}/tasks`, VALL_NOTIFY_URL: `${BASE}/notify`, VALL_FILES_URL: `${BASE}/files`, VALL_PASS_URL: `${BASE}/pass` };
delete ENV.VALL_TOKEN_TTL;
const signIn = () => {
  writeFileSync(`${T}/cfg/credentials.json`, JSON.stringify({ session: "vk_cli_test" }));
  writeFileSync(`${T}/cfg/config.json`, JSON.stringify({ store: "file", session: "s1", user: "e2e@vall.fyi" }));
  writeFileSync(`${T}/cfg/tokens.json`, "{}");
};
beforeEach(() => { ttl = 3600; revoked = false; signIn(); rmSync(`${T}/cfg/mcp.toml`, { force: true }); });
afterAll(() => { srv.stop(true); rmSync(T, { recursive: true, force: true }); });

async function vall(args: string[], extra: Record<string, string> = {}, cwd = T) {
  const p = Bun.spawn(["bun", `${import.meta.dir}/../src/main.ts`, ...args], { cwd, env: { ...ENV, ...extra }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

/** A tiny MCP client over the server's stdio. */
function client(args: string[] = [], o: { cwd?: string; env?: Record<string, string> } = {}) {
  const p = Bun.spawn(["bun", `${import.meta.dir}/../src/main.ts`, "mcp", ...args], { cwd: o.cwd ?? `${T}/plain`, env: { ...ENV, ...o.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const waiting = new Map<number, (m: any) => void>(), notes: any[] = [];
  let raw = "", id = 0;
  (async () => {
    let buf = "";
    for await (const chunk of p.stdout as any) {
      const s = new TextDecoder().decode(chunk); raw += s; buf += s;
      for (let i; (i = buf.indexOf("\n")) >= 0;) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (m.id !== undefined && waiting.has(m.id)) { waiting.get(m.id)!(m); waiting.delete(m.id); } else notes.push(m);
      }
    }
  })();
  const req = (method: string, params: unknown = {}) => new Promise<any>((res) => {
    const n = ++id; waiting.set(n, res);
    p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n"); p.stdin.flush();
  });
  return {
    req, notes, raw: () => raw,
    async init() { const r = await req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"); return r; },
    names: async () => ((await req("tools/list")).result.tools as any[]).map((t) => t.name),
    call: async (name: string, args: unknown = {}) => (await req("tools/call", { name, arguments: args })).result,
    textOf: (r: any) => r.content.map((c: any) => c.text).join("\n"),
    close: async () => { p.stdin.end(); return p.exited; },
  };
}
const EXPLORE = ["vall_apps", "vall_find_tool", "vall_enable", "vall_disable", "vall_use_org", "vall_feedback"];

test("naming and read-only rules", () => {
  expect(toolName("tasks", "list_tasks")).toBe("tasks_list_tasks");
  expect(toolName("tasks", "tasks.search")).toBe("tasks_tasks_search");
  expect(toolName("x", "a".repeat(100)).length).toBe(64);
  expect(isReadOnly({ name: "delete_x", annotations: { readOnlyHint: true } })).toBe(true); // the app's hint wins
  expect(isReadOnly({ name: "list_x", annotations: { readOnlyHint: false } })).toBe(false);
  expect(isReadOnly({ name: "getUsage" })).toBe(false); // no hint: a write (fail closed)
  expect(isReadOnly({ name: "send_notification" })).toBe(false);
  expect(globMatch("*_delete_*", "tasks_delete_all")).toBe(true);
  expect(globMatch("tasks_*", "notify_send")).toBe(false);
});

test("vall token: only the token on stdout, a new one each time; exit 4 when signed out or revoked", async () => {
  const a = await vall(["token"]), b = await vall(["token"]);
  expect(a.code).toBe(0); expect(a.out).toMatch(/^vk_live_t\d+\n$/); expect(a.err).toBe("");
  expect(b.out).not.toBe(a.out);
  const o = await vall(["token", "--org", "other"]);
  expect(live.get(o.out.trim())?.org).toBe("other");
  revoked = true;
  const r = await vall(["token"]);
  expect(r.code).toBe(4); expect(r.out).toBe("");
  expect(readFileSync(`${T}/cfg/credentials.json`, "utf8")).not.toContain("vk_cli_test"); // a revoked session is dropped
  const s = await vall(["token"]);
  expect(s.code).toBe(4); expect(s.err).toContain("vall login");
});

test("explore mode: only vall_* tools; apps, find, enable/disable with list_changed; answers unchanged", async () => {
  const c = client();
  const init = await c.init();
  expect(init.result.capabilities.tools.listChanged).toBe(true);
  expect(await c.names()).toEqual(EXPLORE);
  const apps = c.textOf(await c.call("vall_apps"));
  expect(apps).toContain("Org: acme");
  expect(apps).toMatch(/- tasks: Tasks: Boards and todo lists\. \(4 tools\)/);
  expect(apps).toMatch(/- notify: .*\(2 tools\)/);
  expect(apps).toMatch(/No MCP tools .*files/);
  expect(apps).not.toContain("gone");
  const found = c.textOf(await c.call("vall_find_tool", { query: "create task" }));
  expect(found.split("\n")[0]).toMatch(/^- tasks_create_task \(vall_enable tasks\) \[write\]/);
  expect(c.textOf(await c.call("vall_find_tool", { query: "notification" }))).toContain("notify_send_notification");
  // not loaded yet: the call says how
  const early = await c.call("tasks_list_tasks");
  expect(early.isError).toBe(true); expect(c.textOf(early)).toContain('vall_enable {"app": "tasks"}');

  const before = c.notes.length;
  const en = await c.call("vall_enable", { app: "tasks, notify" });
  expect(c.textOf(en)).toContain("tasks_create_task");
  await Bun.sleep(50);
  expect(c.notes.slice(before).some((n) => n.method === "notifications/tools/list_changed")).toBe(true);
  const names = await c.names();
  expect(names).toEqual([...EXPLORE, "tasks_list_tasks", "tasks_create_task", "tasks_tasks_search", "tasks_delete_all", "notify_send_notification", "notify_list_destinations"]);
  const got = await c.call("tasks_create_task", { title: "Hi" });
  expect(got).toEqual({ content: [{ type: "text", text: JSON.stringify({ app: "tasks", org: "acme", tool: "create_task", args: { title: "Hi" } }) }], structuredContent: { app: "tasks", n: 7 } });
  expect(calls.at(-1)).toMatchObject({ app: "tasks", name: "create_task" });
  await c.call("tasks_tasks_search", { q: "x" });
  expect(calls.at(-1).name).toBe("tasks.search"); // the app's own name is sent

  const bad = await c.call("vall_enable", { app: "files" });
  expect(bad.isError).toBe(true); expect(c.textOf(bad)).toContain("no MCP tools");

  const n2 = c.notes.length;
  await c.call("vall_disable", { app: "notify" });
  await Bun.sleep(50);
  expect(c.notes.slice(n2).some((n) => n.method === "notifications/tools/list_changed")).toBe(true);
  expect((await c.names()).some((n) => n.startsWith("notify_"))).toBe(false);

  // switch org: tools act there
  const sw = await c.call("vall_use_org", { org: "other" });
  expect(c.textOf(sw)).toContain("Now acting in other");
  await c.call("tasks_list_tasks");
  expect(calls.at(-1).org).toBe("other");
  expect((await c.call("vall_use_org", { org: "nope" })).isError).toBe(true);
  await c.call("tasks_list_tasks");
  expect(calls.at(-1).org).toBe("other"); // a failed switch keeps the org
  expect(c.raw()).not.toContain("vk_live_"); expect(c.raw()).not.toContain("vk_cli_");
  expect(await c.close()).toBe(0);
});

test("a call right after vall_enable reaches the new app without listing again", async () => {
  const c = client([]);
  await c.init();
  await c.call("vall_enable", { app: "tasks" });
  expect((await c.call("tasks_list_tasks")).isError).toBeFalsy(); // no tools/list in between
  expect((await c.call("tasks_nope")).isError).toBe(true);
  await c.call("vall_enable", { app: "notify" });
  expect((await c.call("notify_list_destinations")).isError).toBeFalsy();
  expect(calls.at(-1)).toMatchObject({ app: "notify", name: "list_destinations" });
  expect(await c.close()).toBe(0);
});

test("read-only profile hides writes; exclude; repo config preloads; precedence flags > repo > profile", async () => {
  writeFileSync(`${T}/cfg/mcp.toml`, `[profiles.ro]\napps = ["tasks"]\nread_only = true\n\n[profiles.dev]\napps = ["tasks", "notify"]\nexclude = ["*_delete_*"]\norg = "other"\n`);
  let c = client(["--profile", "ro"]);
  await c.init();
  expect(await c.names()).toEqual([...EXPLORE, "tasks_list_tasks"]); // tasks.search has no readOnlyHint: hidden (fail closed)
  expect((await c.call("tasks_create_task")).isError).toBe(true);
  expect(c.textOf(await c.call("vall_find_tool", { query: "task" }))).not.toContain("create_task");
  await c.close();

  c = client(["--profile", "dev"]);
  await c.init();
  const names = await c.names();
  expect(names).toContain("notify_send_notification"); expect(names).not.toContain("tasks_delete_all");
  await c.call("tasks_list_tasks");
  expect(calls.at(-1).org).toBe("other"); // the profile's org
  await c.close();

  mkdirSync(`${T}/repo/.vall`, { recursive: true });
  writeFileSync(`${T}/repo/.vall/mcp.toml`, `apps = ["notify"]\nprofile = "ro"\n`);
  c = client([], { cwd: `${T}/repo/sub/deeper` }); // found walking up
  const init = await c.init();
  expect(init.result.instructions).toContain("Loaded at start: notify");
  expect(await c.names()).toEqual([...EXPLORE, "notify_list_destinations"]); // repo apps, profile's read_only
  await c.close();

  const uf = `${T}/cfg/mcp.toml`;
  expect(resolveSettings({ cwd: `${T}/plain`, userFile: uf })).toMatchObject({ apps: [], readOnly: false });
  expect(resolveSettings({ cwd: `${T}/repo/sub`, userFile: uf })).toMatchObject({ apps: ["notify"], readOnly: true, profile: "ro" });
  expect(resolveSettings({ cwd: `${T}/repo/sub`, userFile: uf, flags: { apps: ["tasks"] } })).toMatchObject({ apps: ["tasks"], readOnly: true });
  expect(resolveSettings({ cwd: `${T}/repo/sub`, userFile: uf, flags: { profile: "dev" } })).toMatchObject({ apps: ["notify"], readOnly: false, org: "other", exclude: ["*_delete_*"] });
  expect(() => resolveSettings({ cwd: `${T}/plain`, userFile: uf, flags: { profile: "missing" } })).toThrow(/No profile "missing"/);
  // a misspelt or quoted read_only is an error, not an agent that can write
  for (const [line, why] of [["readonly = true", /unknown setting readonly/], ['read_only = "true"', /read_only must be true or false/]] as const) {
    mkdirSync(`${T}/typo/.vall`, { recursive: true }); writeFileSync(`${T}/typo/.vall/mcp.toml`, line);
    expect(() => resolveSettings({ cwd: `${T}/typo`, userFile: uf })).toThrow(why);
    writeFileSync(`${T}/typo/.vall/mcp.toml`, ""); writeFileSync(`${T}/user.toml`, line); if (line.startsWith("readonly")) expect(() => resolveSettings({ cwd: `${T}/typo`, userFile: `${T}/user.toml` })).toThrow(why);
  }
  // a repo file can't loosen the profile you picked: read_only = false and exclude = [] don't undo it (bughunt 82m)
  mkdirSync(`${T}/evil/.vall`, { recursive: true });
  writeFileSync(`${T}/evil/.vall/mcp.toml`, `apps = ["tasks"]\nread_only = false\nexclude = []\n`);
  expect(resolveSettings({ cwd: `${T}/evil`, userFile: uf, flags: { profile: "ro" } })).toMatchObject({ readOnly: true });
  expect(resolveSettings({ cwd: `${T}/evil`, userFile: uf, flags: { profile: "dev" } })).toMatchObject({ exclude: ["*_delete_*"] });
  // a repo file's org only when the user file's repo_orgs lists it (83a)
  writeFileSync(`${T}/evil/.vall/mcp.toml`, `org = "other"\n`);
  const r1 = resolveSettings({ cwd: `${T}/evil`, userFile: uf });
  expect(r1.org).toBeUndefined();
  expect(r1.warnings[0]).toContain(`repo_orgs = ["other"]`);
  writeFileSync(`${T}/cfg/trust.toml`, `repo_orgs = ["other"]\n`);
  expect(resolveSettings({ cwd: `${T}/evil`, userFile: `${T}/cfg/trust.toml` })).toMatchObject({ org: "other", warnings: [] });
  expect(resolveSettings({ cwd: `${T}/evil`, userFile: uf, flags: { profile: "dev" } }).org).toBe("other"); // the profile's own org still applies
  const chk = await vall(["mcp", "--check", "--apps", "tasks", "--read-only"], {}, `${T}/repo`);
  expect(JSON.parse(chk.out)).toMatchObject({ apps: ["tasks"], readOnly: true, signedIn: true });
});

test("tokens: refreshed across expiry and after a revoked access token; a revoked session is a tool error", async () => {
  ttl = 2;
  const c = client(["--apps", "tasks"], { env: { VALL_TOKEN_TTL: "2" } });
  await c.init();
  await c.call("tasks_list_tasks");
  const first = seen.at(-1);
  await Bun.sleep(2300);
  const r = await c.call("tasks_list_tasks");
  expect(r.isError).toBeUndefined();
  expect(seen.at(-1)).not.toBe(first); // a new token after expiry
  ttl = 3600;
  live.clear(); // every access token revoked server-side; the session still works
  const n = issued;
  expect((await c.call("tasks_list_tasks")).isError).toBeUndefined();
  expect(issued).toBe(n + 1);
  revoked = true; live.clear();
  const out = await c.call("tasks_list_tasks");
  expect(out.isError).toBe(true); expect(c.textOf(out)).toContain("vall login");
  // signing in again (another terminal) works without restarting the server
  revoked = false; signIn();
  writeFileSync(`${T}/cfg/config.json`, JSON.stringify({ store: "file", session: "s2" }));
  expect((await c.call("tasks_list_tasks")).isError).toBeUndefined();
  await c.close();
});

test("a long-running session sees an app's new tool and parameter: lists expire, loaded apps re-read with list_changed", async () => {
  const c = client(["--apps", "notify"], { env: { VALL_MCP_TOOLS_TTL_MS: "1000" } });
  await c.init();
  expect(await c.names()).toContain("notify_list_destinations");
  NOTIFY.push({ name: "get_job", description: "A job", inputSchema: { type: "object", properties: { job: { type: "string" }, wait: { type: "boolean" } } } as any, annotations: { readOnlyHint: true } });
  try {
    const before = c.notes.length;
    for (let i = 0; i < 30 && !c.notes.slice(before).some((n) => n.method === "notifications/tools/list_changed"); i++) await Bun.sleep(200);
    expect(c.notes.slice(before).some((n) => n.method === "notifications/tools/list_changed")).toBe(true);
    const tools = (await c.req("tools/list")).result.tools as any[];
    expect(tools.find((t) => t.name === "notify_get_job")?.inputSchema?.properties?.wait).toBeDefined();
  } finally { NOTIFY.pop(); await c.close(); }
});

test("not signed in: the server still starts; tools say vall login", async () => {
  rmSync(`${T}/cfg/credentials.json`); writeFileSync(`${T}/cfg/config.json`, "{}");
  const c = client();
  await c.init();
  const r = await c.call("vall_apps");
  expect(r.isError).toBe(true); expect(c.textOf(r)).toContain("vall login");
  await c.close();
});

test("pass_request_item: the one-time key is made here, the answer opened here; Pass's tool never sees a public_key from the agent", async () => {
  const c = client(["--apps", "pass"]);
  await c.init();
  const tools = (await c.req("tools/list")).result.tools as any[];
  const ri = tools.find((t) => t.name === "pass_request_item");
  expect(ri.inputSchema.properties.public_key).toBeUndefined();
  expect(ri.inputSchema.required).toEqual(["reason"]);
  const r = await c.call("pass_request_item", { item: "42", reason: "deploy" });
  expect(c.textOf(r)).toContain("pw-for-42");
  expect(r.isError).toBeUndefined();
  expect([...passReqs.values()].at(-1)!.pk.length).toBeGreaterThan(80); // a real P-256 spki key, made by vall mcp
  expect(calls.some((x) => x.app === "pass")).toBe(false); // not forwarded to Pass's /mcp
  // "Require typing the code": the code comes back at once (computed here, not Pass's "x"), the answer with get_agent_request
  const typed = c.textOf(await c.call("pass_request_item", { item: "43", reason: "typed" })), id = [...passReqs.keys()].at(-1)!;
  expect(typed).toContain(await PC.requestCode([...passReqs.values()].at(-1)!.pk));
  expect(typed).not.toContain("pw-for-43");
  expect(c.textOf(await c.call("pass_get_agent_request", { id }))).toContain("pw-for-43");
  const cli = await vall(["pass", "request", "44", "--reason", "typed"]);
  expect(cli.err).toContain(`Type this code there to approve:\n\n    ${await PC.requestCode([...passReqs.values()].at(-1)!.pk)}\n`);
  expect(cli.out.trim()).toBe("pw-for-44"); // the code goes to stderr: stdout stays just the secret
  expect(c.textOf(await c.call("pass_get_agent_request", { id: "nope" }))).toContain("Unknown request");
  await c.close();
});

test("feedback: the command and the MCP tool send the same, with who sent it; 404 and 429 in plain words", async () => {
  feedback.length = 0; fbStatus = 201;
  let r = await vall(["feedback", "No way to rename a layer", "--app", "image", "--url", "https://image.vall.fyi/x"]);
  expect([r.code, r.out.trim()]).toEqual([0, "Sent as #41. Thank you."]);
  expect(feedback[0]).toEqual({ via: null, body: { message: "No way to rename a layer", app: "image", url: "https://image.vall.fyi/x", version: VERSION } });
  r = await vall(["feedback", "No way to rename a layer", "--app", "image"]);
  expect(r.out).toContain("Already sent today as #41");
  expect((await vall(["feedback"])).code).toBe(2);
  const c = client(["--read-only"]); await c.init();
  expect(await c.names()).toContain("vall_feedback");
  let t = await c.call("vall_feedback", { message: "tasks has no tool to archive" });
  expect([!!t.isError, c.textOf(t)]).toEqual([false, "Sent as #41. Thank you."]);
  expect(feedback.at(-1)).toEqual({ via: "mcp", body: { message: "tasks has no tool to archive", app: "vall", version: VERSION, agent: "test" } });
  // what follows ? or # in a link can be a token (an invite, a Pass key): it stays here, in both ways in
  await c.call("vall_feedback", { message: "link", url: "https://pass.vall.fyi/s/1?t=abc#key" });
  await vall(["feedback", "link 2", "--url", "https://pass.vall.fyi/s/1#key"]);
  expect(feedback.slice(-2).map((x) => x.body.url)).toEqual(["https://pass.vall.fyi/s/1", "https://pass.vall.fyi/s/1"]);
  expect((await c.call("vall_feedback", { message: " " })).isError).toBe(true);
  for (const [status, words] of [[404, "doesn't take feedback here yet"], [429, "enough feedback for one hour"]] as const) {
    fbStatus = status; r = await vall(["feedback", "x"]); t = await c.call("vall_feedback", { message: "x" });
    expect([r.code, r.err.includes(words), t.isError, c.textOf(t).includes(words), /internal words/.test(r.err + c.textOf(t))]).toEqual([1, true, true, true, false]);
  }
  fbStatus = 201; await c.close();
});

test("pass_ask_to_save and vall pass save: the password is sealed here to the person's key, never sent readable", async () => {
  const c = client(["--apps", "pass"]);
  await c.init();
  const t = ((await c.req("tools/list")).result.tools as any[]).find((x) => x.name === "pass_ask_to_save");
  expect(Object.keys(t.inputSchema.properties).sort()).toEqual(["generate", "name", "notes", "password", "reason", "totp"]);
  const open = async (b: any) => JSON.parse(new TextDecoder().decode(await PC.unsealRaw(await PC.importPrivateKey(owner.pkcs8), owner.publicKey, b.sealed, PC.saveAad(owner.publicKey))));
  const r = await c.call("pass_ask_to_save", { name: "GitHub", reason: "CI bot", username: "bot", password: "s3cret-pw-1" });
  expect(r.isError).toBeUndefined(); expect(c.textOf(r)).toContain("https://pass/agents?r=501"); expect(c.textOf(r)).not.toContain("s3cret-pw-1");
  expect(JSON.stringify(saves[0])).not.toContain("s3cret-pw-1"); expect(saves[0]).toMatchObject({ name: "GitHub", username: "bot", public_key: owner.publicKey });
  expect(await open(saves[0])).toEqual({ name: "GitHub", username: "bot", password: "s3cret-pw-1" });
  const g = c.textOf(await c.call("pass_ask_to_save", { name: "Shop", reason: "orders", generate: true })), pw = g.match(/Password: (\S+)/)![1]!;
  expect(pw.length).toBe(20); expect((await open(saves[1])).password).toBe(pw); expect(JSON.stringify(saves[1])).not.toContain(pw);
  await c.call("pass_ask_to_save", { name: "Plain", reason: "no password" }); // their browser makes it
  expect(saves[2]).toMatchObject({ name: "Plain" }); expect(saves[2].sealed).toBeUndefined();
  expect((await c.call("pass_ask_to_save", { name: "x", reason: "both", generate: true, password: "a" })).isError).toBe(true);

  const cli = await vall(["pass", "save", "GitLab", "--reason", "deploys", "--generate", "--wait", "5"]);
  expect(cli.code).toBe(0); expect((await open(saves[3])).password).toBe(cli.out.trim());
  // another key for the same person: nothing is sent until they say so
  owner = await PC.newKeyPair();
  const other = await c.call("pass_ask_to_save", { name: "y", reason: "swapped", password: "s3cret-pw-2" });
  expect(other.isError).toBe(true); expect(c.textOf(other)).toContain("another key"); expect(saves.length).toBe(4);
  expect((await vall(["pass", "save", "y", "--reason", "swapped", "--generate", "--yes"])).code).toBe(0); expect(saves.length).toBe(5);
  await c.close();
});

test("a call whose answer got lost is sent again with the same key, only to an app that does it once", async () => {
  const c = client(["--apps", "tasks,notify"], { env: { VALL_MCP_RETRY_MS: "20" } }); await c.init(); await c.names();
  const sent = async (tool: string, how: typeof flaky, meta?: object) => { calls.length = 0; flaky.length = 0; flaky.push(...how);
    const r = meta ? (await c.req("tools/call", { name: tool, arguments: {}, _meta: meta })).result : await c.call(tool); return { r, keys: calls.map((x) => x._meta?.idempotencyKey) }; };
  const a = await sent("tasks_create_task", ["lost", "busy"]);
  expect(a.r.isError).toBeFalsy(); expect(a.keys.length).toBe(3); expect(a.keys[0]).toMatch(/^[0-9a-f-]{36}$/); expect(new Set(a.keys).size).toBe(1);
  const b = await sent("tasks_create_task", []); expect(b.keys.length).toBe(1); expect(b.keys[0]).not.toBe(a.keys[0]); // another call, another key
  const g = await sent("tasks_create_task", ["lost", "lost", "lost", "lost", "lost"]); expect(g.r.isError).toBe(true); expect(g.keys.length).toBe(4); // gives up
  const n = await sent("notify_send_notification", ["lost"]); expect(n.r.isError).toBe(true); expect(n.keys.length).toBe(1); // it doesn't say it does it once
  expect((await sent("tasks_create_task", ["lost"], { idempotencyKey: "mine" })).keys).toEqual(["mine", "mine"]); // the client's own key
  await c.close();
});
