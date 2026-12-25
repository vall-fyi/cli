// End-to-end: the compiled vall binary against the live platform and apps, as the e2e user (vall-platform/tests/.state).
//   scripts/build.sh && bun test/e2e.ts            (VALL_BIN=… to test another binary)
// Covers: `vall login` device flow (approved and denied, driven over HTTP with an accounts session), session storage,
// whoami/org, one CLI token working in several apps, vall token + vall mcp (explore, enable, read-only profile, repo config,
// token refresh), tasks/hooks/notify/env/flags/shots subcommands, `vall api`, hooks listen
// forwarding to a local server, a real Tasks API key via VALL_API_KEY (made in the Tasks UI like vall-tasks' e2e, revoked
// after), logout revoking server-side, Settings → Connections, `vall update` and install.sh against a local release
// server, and the npm launcher. Never prints a secret.
import { spawn, type Subprocess } from "bun";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
if (Bun.spawnSync(["bun", "run", "typecheck"], { cwd: `${import.meta.dir}/..`, stdout: "inherit", stderr: "inherit" }).exitCode) throw new Error("bun run typecheck failed: fix the type errors (src and test) first");

const ROOT = join(import.meta.dir, "..");
const PLATFORM = process.env.VALL_PLATFORM_DIR ?? `${process.env.HOME}/Projects/vall-platform`;
const BIN = process.env.VALL_BIN ?? join(ROOT, "dist/release/vall-linux-x64");
const ENV_BIN = join(ROOT, "dist/release/vall-env-linux-x64"), ENV_JS = join(ROOT, "dist/env/vall-env.mjs");
const ACCOUNTS = "https://accounts.vall.fyi";
const T = (await import(`${PLATFORM}/packages/sdk/src/test.ts`)) as typeof import("../../vall-platform/packages/sdk/src/test.ts");
const user = await T.e2eUser();
const CFG = mkdtempSync(join(tmpdir(), "vall-cli-e2e-"));
const ENV = { ...process.env, VALL_CONFIG_DIR: CFG, VALL_KEYRING: "0", VALL_NO_BROWSER: "1", VALL_API_KEY: "", VALL_ORG: "" } as Record<string, string>;
for (const k of Object.keys(ENV)) if (/^VALL_.*_API_KEY$/.test(k)) delete ENV[k];
let fails = 0;
const ok = (cond: unknown, msg: string) => { if (cond) console.log(`ok   ${msg}`); else { fails++; console.log(`FAIL ${msg}`); } };
const must = (cond: unknown, msg: string) => { ok(cond, msg); if (!cond) throw new Error(`stopping: ${msg}`); };
async function vall(args: string[], env: Record<string, string> = {}, stdin?: string) {
  const p = spawn([BIN, ...args], { env: { ...ENV, ...env }, stdout: "pipe", stderr: "pipe", stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin) });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
const jsonOf = (s: string) => { try { return JSON.parse(s); } catch { return null; } };
const session = await T.accountsSession(user);

/** Starts `vall login --no-browser`, returns the process and the code it shows. */
async function startLogin(): Promise<{ p: Subprocess<"ignore", "pipe", "pipe">; code: string; err: () => string }> {
  const p = spawn([BIN, "login", "--no-browser"], { env: ENV, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let err = "";
  const reader = p.stderr.getReader();
  (async () => { for (;;) { const { value, done } = await reader.read(); if (done) break; err += new TextDecoder().decode(value); } })();
  for (let i = 0; i < 100 && !/code: ([A-Z]{4}-[A-Z]{4})/.test(err); i++) await Bun.sleep(100);
  const code = err.match(/code: ([A-Z]{4}-[A-Z]{4})/)?.[1] ?? "";
  return { p, code, err: () => err };
}
const devicePost = (form: Record<string, string>, origin = ACCOUNTS) => fetch(`${ACCOUNTS}/device`, { method: "POST", redirect: "manual",
  headers: { cookie: session.cookie, origin, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form) });

let project = "", hookId = "", envProject = "";
const browserBits: { close?: () => Promise<void> } = {};
try {
  // ---- basics without credentials ----
  must((await vall(["--version"])).out.trim().match(/^\d+\.\d+\.\d+/), "binary runs and has a version");
  const noauth = await vall(["tasks", "projects"]);
  ok(noauth.code === 4 && /vall login/.test(noauth.err), "without credentials: exit 4 and says vall login");
  const ops = await vall(["api", "tasks"]);
  ok(ops.code === 0 && /GET\s+\/projects/.test(ops.out), "vall api tasks lists operations from openapi.json (no credentials needed)");

  // ---- device flow: denied ----
  {
    const { p, code, err } = await startLogin();
    must(code, `login shows a code (${code})`);
    ok(/accounts\.vall\.fyi\/device\?user_code=/.test(err()), "login shows the verification URL");
    ok((await devicePost({ user_code: code, accept: "0" }, "https://evil.example")).status === 403, "approval form from another origin → 403");
    const page = await (await devicePost({ user_code: code, accept: "0" })).text();
    ok(/Sign-in denied/.test(page), "Deny in the browser");
    const exit = await p.exited;
    ok(exit !== 0 && /denied/i.test(err()), `CLI stops: denied (exit ${exit})`);
  }
  // ---- device flow: approved ----
  {
    const { p, code } = await startLogin();
    const get = await (await fetch(`${ACCOUNTS}/device?user_code=${code}`, { headers: { cookie: session.cookie } })).text();
    const org = get.match(/<option value="([0-9]+)" selected/)?.[1];
    ok(get.includes(`value="${code}"`) && /Asked by <b>vall CLI on /.test(get) && org, "approval page: the code, who asks, an org picker");
    const bad = await (await devicePost({ user_code: "BBBB-BBBB", accept: "1", org: org! })).text();
    ok(/isn&#39;t valid|isn't valid/.test(bad), "unknown code → error on the page");
    const done = await (await devicePost({ user_code: code.toLowerCase().replace("-", ""), accept: "1", org: org! })).text();
    ok(/The CLI is signed in/.test(done), "Approve (code typed lowercase without dash)");
    must((await p.exited) === 0, "vall login exits 0");
    const again = await (await devicePost({ user_code: code, accept: "1", org: org! })).text();
    ok(/isn&#39;t valid|isn't valid/.test(again), "a code works once");
  }
  const creds = join(CFG, "credentials.json");
  ok(existsSync(creds) && (statSync(creds).mode & 0o777) === 0o600 && (statSync(CFG).mode & 0o777) === 0o700, "session in credentials.json 0600, dir 0700 (no keychain)");
  ok(/^vk_cli_/.test(jsonOf(readFileSync(creds, "utf8"))?.session ?? ""), "stored a vk_cli_ session");
  // RFC 8628 errors straight from the token endpoint
  const dc = await (await fetch(`${ACCOUNTS}/api/cli/device/code`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
  const poll = () => fetch(`${ACCOUNTS}/api/cli/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: dc.device_code }) }).then((r) => r.json());
  const p1 = await poll(), p2 = await poll();
  ok(p1.error === "authorization_pending" && p2.error === "slow_down", `token endpoint: authorization_pending, then slow_down when polled too fast`);
  ok((await (await fetch(`${ACCOUNTS}/api/cli/token`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ grant_type: "refresh_token", refresh_token: "vk_cli_nope" }) })).json()).error === "invalid_grant", "bad refresh token → invalid_grant");

  // ---- whoami, orgs ----
  const who = jsonOf((await vall(["whoami", "--json"])).out);
  ok(who?.user?.email === user.email && who.org?.handle === session.slug, `whoami: ${who?.user?.email} in ${who?.org?.handle}`);
  const orgs = jsonOf((await vall(["org", "list", "--json"])).out) ?? [];
  ok(orgs.some((o: any) => o.handle === session.slug), `org list (${orgs.length} orgs)`);
  ok((await vall(["org", "use", "no-such-org-zz"])).code === 1, "org use: unknown org refused");
  const other = await vall(["tasks", "projects", "--org", "no-such-org-zz"]);
  ok(other.code !== 0 && /not a member/.test(other.err), "--org for an org you're not in: refused by accounts");
  ok((await vall(["org", "use", session.slug])).code === 0 && jsonOf(readFileSync(join(CFG, "config.json"), "utf8")).org === session.slug, "org use saves the default");

  // ---- one sign-in, every app ----
  for (const [args, what] of [[["api", "tasks", "GET", "/projects"], "tasks API"], [["api", "hooks", "GET", "/endpoints"], "hooks API"], [["env", "projects"], "env projects"],
    [["flags", "projects"], "flags projects"], [["shots", "list"], "shots list"], [["hooks", "list"], "hooks list"], [["api", "contacts", "GET", "/contacts", "-q", "limit=1"], "contacts API (no dedicated subcommand)"]] as [string[], string][]) {
    const r = await vall(args);
    ok(r.code === 0, `session token works: ${what}${r.code ? ` (exit ${r.code}: ${r.err.trim().slice(0, 160)})` : ""}`);
  }

  // ---- tasks flow ----
  const KEY = `C${Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => String.fromCharCode(65 + (b % 26))).join("")}`;
  const made = jsonOf((await vall(["api", "tasks", "POST", "/projects", "-d", JSON.stringify({ name: `E2E CLI ${KEY}`, key: KEY })])).out);
  must(made?.key === KEY, `vall api POST /projects created ${KEY}`);
  project = KEY;
  const add = jsonOf((await vall(["tasks", "add", "-p", KEY, "Ship", "the", "CLI", "--priority", "high", "--label", "cli", "--json"])).out);
  ok(add?.key === `${KEY}-1` && add.title === "Ship the CLI" && add.priority === "high", `tasks add → ${add?.key}`);
  const list = await vall(["tasks", "list", "-p", KEY]);
  ok(list.code === 0 && list.out.includes(`${KEY}-1`) && list.out.includes("Ship the CLI"), "tasks list shows it");
  ok((await vall(["tasks", "comment", `${KEY}-1`, "from", "the", "CLI"])).code === 0, "tasks comment");
  ok((await vall(["tasks", "assign", `${KEY}-1`, "me"])).code === 0, "tasks assign me");
  ok((await vall(["tasks", "my"])).out.includes(`${KEY}-1`), "tasks my lists it");
  const showTxt = await vall(["tasks", "show", `${KEY}-1`]); // the text form threw "not iterable" (75d)
  ok(showTxt.code === 0 && showTxt.out.includes(`${KEY}-1`) && showTxt.out.includes("from the CLI"), `tasks show (text) → ${showTxt.code}`);
  const show = jsonOf((await vall(["tasks", "show", `${KEY}-1`, "--json"])).out);
  ok(show?.comments?.length === 1 || (Array.isArray(show?.comments) && show.comments.some((c: any) => /from the CLI/.test(c.body))) || show?.comments === 1, "tasks show has the comment");
  const done = await vall(["tasks", "done", `${KEY}-1`]);
  const after = jsonOf((await vall(["tasks", "show", `${KEY}-1`, "--json"])).out);
  ok(done.code === 0 && after?.category === "done", `tasks done → ${after?.status}`);
  const arc = await vall(["tasks", "archive", `${KEY}-1`]), gone = await vall(["tasks", "list", "-p", KEY, "--done"]), kept = await vall(["tasks", "list", "-p", KEY, "--archived"]);
  ok(arc.code === 0 && gone.code === 0 && !gone.out.includes(`${KEY}-1`) && kept.out.includes(`${KEY}-1`), `tasks archive: off the lists, list --archived shows it (${arc.err.trim().slice(0, 120)})`);
  const back = await vall(["tasks", "restore", `${KEY}-1`]);
  ok(back.code === 0 && (await vall(["tasks", "list", "-p", KEY, "--done"])).out.includes(`${KEY}-1`), `tasks restore brings it back (${back.err.trim().slice(0, 120)})`);
  const all = await vall(["tasks", "archive", "-p", KEY]);
  ok(all.code === 0 && /^1 archived/.test(all.out) && !(await vall(["tasks", "list", "-p", KEY, "--done"])).out.includes(`${KEY}-1`), "tasks archive -p takes every finished task");
  ok((await vall(["tasks", "restore", `${KEY}-1`])).code === 0, "and back again, the lists below look for it");
  const bad = await vall(["tasks", "show", `${KEY}-999`]);
  ok(bad.code === 1 && /tasks:/.test(bad.err), "API errors come through with the app's message");

  // ---- files: upload, list, share with a password, download, upload request, delete ----
  {
    const fdir = mkdtempSync(join(tmpdir(), "vall-files-e2e-")), src = join(fdir, `cli-${KEY}.txt`);
    writeFileSync(src, `hello from the CLI ${KEY}\n`);
    const up = jsonOf((await vall(["files", "upload", src, "--expires", "1d", "--json"])).out);
    ok(up?.id && /^https:\/\/files\.vall\.fyi\//.test(up.downloadUrl), "files upload → a file and its link");
    ok((await vall(["files", "ls", "-q", `cli-${KEY}`])).out.includes(`cli-${KEY}.txt`), "files ls finds it");
    const sh = jsonOf((await vall(["files", "share", String(up?.id), "--password", `pw-${KEY}`, "--expires", "1d", "--json"])).out);
    ok(sh?.url && sh.password === true, "files share --password → a protected link");
    const locked = await fetch(sh?.url ?? "https://files.vall.fyi/", { headers: { accept: "application/octet-stream" }, redirect: "manual" });
    ok(locked.status === 401, `the link wants the password (${locked.status})`);
    const out = join(fdir, "back.txt");
    const g = await vall(["files", "get", String(up?.id), "-o", out]);
    ok(g.code === 0 && existsSync(out) && readFileSync(out, "utf8") === `hello from the CLI ${KEY}\n`, "files get downloads the bytes");
    const rq = jsonOf((await vall(["files", "request", `CLI ${KEY}`, "--expires", "1d", "--max-files", "2", "--json"])).out);
    ok(/^https:\/\/files\.vall\.fyi\/r\//.test(rq?.url ?? "") && rq.maxFiles === 2, "files request → a public upload link");
    ok((await vall(["files", "requests"])).out.includes(`CLI ${KEY}`), "files requests lists it");
    if (rq?.id) await vall(["api", "files", "DELETE", `/api/requests/${rq.id}`]);
    const rmj = await vall(["files", "rm", String(up?.id), "--forever", "--json"]);
    ok(rmj.code === 0 && jsonOf(rmj.out)?.deleted === "forever", "files rm --forever --json");
    rmSync(fdir, { recursive: true, force: true });
  }

  // ---- vall token: a bearer for any app's REST ----
  {
    const t = await vall(["token"]);
    const tok = t.out.trim();
    ok(t.code === 0 && /^vk_live_\S+$/.test(tok) && t.out.split("\n").length === 2 && !t.err, "vall token prints one token and nothing else");
    for (const [app, path] of [["tasks", "/api/v1/projects"], ["hooks", "/api/v1/endpoints"]]) {
      const r = await fetch(`https://${app}.vall.fyi${path}`, { headers: { authorization: `Bearer ${tok}` } });
      ok(r.status === 200, `$(vall token) works with ${app}'s REST (${r.status})`);
    }
  }

  // ---- vall mcp over stdio ----
  {
    const mcpClient = (args: string[], o: { cwd?: string; env?: Record<string, string> } = {}) => {
      const p = spawn([BIN, "mcp", ...args], { cwd: o.cwd ?? CFG, env: { ...ENV, ...o.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const waiting = new Map<number, (m: any) => void>(), notes: any[] = [];
      let raw = "", id = 0;
      (async () => {
        let buf = "";
        for await (const chunk of p.stdout as any) {
          const x = new TextDecoder().decode(chunk); raw += x; buf += x;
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
      return { req, notes, raw: () => raw,
        init: () => req("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } }),
        names: async () => ((await req("tools/list")).result?.tools ?? []).map((t: any) => t.name) as string[],
        call: async (name: string, a: unknown = {}) => (await req("tools/call", { name, arguments: a })).result,
        text: (r: any) => (r?.content ?? []).map((c: any) => c.text).join("\n"),
        close: async () => { p.stdin.end(); return p.exited; } };
    };
    const c = mcpClient([]);
    const init = await c.init();
    ok(init.result?.capabilities?.tools?.listChanged === true, "mcp initialize: tools with listChanged");
    const first = await c.names();
    ok(first.length === 6 && first.includes("vall_feedback") && first.every((n) => n.startsWith("vall_")), `mcp explore mode lists only vall_* tools (${first.join(", ")})`);
    const apps = c.text(await c.call("vall_apps"));
    ok(/- tasks: /.test(apps) && /- notify: /.test(apps), "mcp vall_apps lists tasks and notify with tools");
    ok(/tasks_create_task/.test(c.text(await c.call("vall_find_tool", { query: "create task" }))), "mcp vall_find_tool finds tasks_create_task");
    const n0 = c.notes.length;
    const en = await c.call("vall_enable", { app: "tasks,notify" });
    await Bun.sleep(200);
    ok(!en.isError && c.notes.slice(n0).some((n) => n.method === "notifications/tools/list_changed"), "mcp vall_enable tasks,notify sends list_changed");
    const names = await c.names();
    ok(names.includes("tasks_list_tasks") && names.includes("tasks_create_task") && names.includes("notify_list_destinations"), `mcp lists <app>_<tool> after enable (${names.length} tools)`);
    const rd = await c.call("tasks_list_tasks", { project: KEY });
    ok(!rd.isError && c.text(rd).includes(`${KEY}-1`), "mcp read tool: tasks_list_tasks");
    const wr = await c.call("tasks_create_task", { project: KEY, title: "From vall mcp" });
    ok(!wr.isError && c.text(wr).includes(`${KEY}-2`), `mcp write tool: tasks_create_task → ${KEY}-2`);
    const nd = await c.call("notify_list_destinations", {});
    ok(nd && !nd.isError, "mcp read tool in a second app: notify_list_destinations");
    await c.call("vall_disable", { app: "notify" });
    ok(!(await c.names()).some((n) => n.startsWith("notify_")), "mcp vall_disable unloads notify");
    ok(!/vk_live_|vk_cli_/.test(c.raw()), "mcp never puts a token on stdout");
    await c.close();

    writeFileSync(join(CFG, "mcp.toml"), `[profiles.ro]\napps = ["tasks"]\nread_only = true\n`);
    const ro = mcpClient(["--profile", "ro"]);
    await ro.init();
    const rn = await ro.names();
    ok(rn.includes("tasks_list_tasks") && !rn.includes("tasks_create_task") && !rn.includes("tasks_move_task"), "mcp read-only profile hides write tools");
    ok((await ro.call("tasks_create_task", { project: KEY, title: "nope" })).isError === true, "mcp read-only profile refuses a write tool call");
    await ro.close();

    const repo = mkdtempSync(join(tmpdir(), "vall-mcp-repo-"));
    Bun.spawnSync(["mkdir", "-p", join(repo, ".vall"), join(repo, "src")]);
    writeFileSync(join(repo, ".vall/mcp.toml"), `apps = ["notify"]\n`);
    const rc = mcpClient([], { cwd: join(repo, "src") });
    const ri = await rc.init();
    const rcn = await rc.names();
    ok(/notify/.test(ri.result?.instructions ?? "") && rcn.includes("notify_send_notification") && rcn.includes("vall_enable") && !rcn.some((n) => n.startsWith("tasks_")), "mcp .vall/mcp.toml preloads its apps (explore tools stay)");
    await rc.close();
    rmSync(repo, { recursive: true, force: true });

    // token refresh: a 4 s token lifetime, and a revoked cached token
    writeFileSync(join(CFG, "tokens.json"), "{}"); // no 1-hour token cached from above
    const tr = mcpClient(["--apps", "tasks"], { env: { VALL_TOKEN_TTL: "4" } });
    await tr.init();
    const tok = () => JSON.stringify(jsonOf(readFileSync(join(CFG, "tokens.json"), "utf8")));
    ok(!(await tr.call("tasks_list_projects", {})).isError, "mcp call with a short-lived token");
    const t1 = tok();
    await Bun.sleep(4500);
    ok(!(await tr.call("tasks_list_projects", {})).isError && tok() !== t1, "mcp refreshes the token after it expires");
    const cache = jsonOf(readFileSync(join(CFG, "tokens.json"), "utf8"));
    for (const k of Object.keys(cache)) cache[k].token = "vk_live_revoked0000000000000000";
    writeFileSync(join(CFG, "tokens.json"), JSON.stringify(cache));
    ok(!(await tr.call("tasks_list_projects", {})).isError, "mcp recovers from a revoked cached token (401 → fresh token)");
    await tr.close();
  }

  // ---- hooks listen: a request to the endpoint reaches a local server ----
  const ep = jsonOf((await vall(["api", "hooks", "POST", "/endpoints", "-d", JSON.stringify({ name: `E2E CLI ${KEY}` })])).out);
  must(ep?.id && ep.url, `hooks endpoint ${ep?.id}`);
  hookId = ep.id;
  let got: { path: string; body: string; hdr: string | null } | null = null;
  const local = Bun.serve({ port: 0, async fetch(req) { got = { path: new URL(req.url).pathname, body: await req.text(), hdr: req.headers.get("x-hooks-request-id") }; return new Response("local ok"); } });
  const lp = spawn([BIN, "hooks", "listen", ep.id, "--forward", `http://127.0.0.1:${local.port}/wh`], { env: ENV, stdout: "pipe", stderr: "pipe" });
  let lerr = "";
  (async () => { const r = lp.stderr.getReader(); for (;;) { const { value, done } = await r.read(); if (done) break; lerr += new TextDecoder().decode(value); } })();
  for (let i = 0; i < 100 && !/Listening on/.test(lerr); i++) await Bun.sleep(100);
  ok(/Listening on/.test(lerr), "hooks listen connects");
  await fetch(`${ep.url}/orders?x=1`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"hello":"cli"}' });
  for (let i = 0; i < 100 && !got; i++) await Bun.sleep(100);
  ok(got && (got as any).path === "/wh/orders" && (got as any).body === '{"hello":"cli"}' && (got as any).hdr, "hooks listen forwards method, path, body (+ x-hooks-request-id)");
  lp.kill(); local.stop(true);
  const hl = await vall(["hooks", "list", ep.id]);
  ok(hl.code === 0 && /POST\s+\/orders/.test(hl.out), "hooks list <endpoint> shows the request");

  // ---- notify with the session: a webhook destination pointing at the hooks endpoint above, send --wait, get, list ----
  {
    const dst = jsonOf((await vall(["api", "notify", "POST", "/destinations", "-d", JSON.stringify({ name: `E2E CLI ${KEY}`, kind: "webhook", url: `${ep.url}/notify` })])).out);
    must(dst?.id, `notify webhook destination ${dst?.id}`);
    try {
      const nd = await vall(["notify", "destinations"]);
      ok(nd.code === 0 && nd.out.includes(`E2E CLI ${KEY}`), "vall notify destinations");
      const ns = await vall(["notify", "send", `CLI ${KEY}`, "-m", "from the CLI", "-s", "low", "--to", dst.id, "--tag", "e2e", "--wait"]);
      ok(ns.code === 0 && /→ E2E CLI .*: ok/.test(ns.out), `vall notify send --wait: delivered (${(ns.out || ns.err).trim().slice(0, 200)})`);
      const id = ns.out.match(/\s(\d{6,})\n/)?.[1];
      const hookGot = await vall(["hooks", "list", ep.id]);
      ok(/POST\s+\/notify/.test(hookGot.out), "…the webhook reached the hooks endpoint");
      const ng = await vall(["notify", "get", id ?? "0", "--json"]);
      ok(ng.code === 0 && jsonOf(ng.out)?.title === `CLI ${KEY}` && jsonOf(ng.out)?.tags?.includes("e2e"), "vall notify get --json");
      const nl = await vall(["notify", "list", "-q", `CLI ${KEY}`]);
      ok(nl.code === 0 && nl.out.includes(`CLI ${KEY}`), "vall notify list -q");
      const bad = await vall(["notify", "send", "x", "--to", "no-such-destination"]);
      ok(bad.code === 1 && /No destination/.test(bad.err), `vall notify send to an unknown destination: the API's message (${bad.err.trim().slice(0, 120)})`);
    } finally { await vall(["api", "notify", "DELETE", `/destinations/${dst.id}`]); }
  }

  // ---- env with the session: a project, config + secret, run/export/get ----
  const EP = `e2e-cli-${KEY.toLowerCase()}`;
  const mk = await vall(["api", "env", "POST", "/projects", "-d", JSON.stringify({ slug: EP, name: `E2E CLI ${KEY}` })]);
  must(mk.code === 0, `env project ${EP}${mk.code ? `: ${(mk.err || mk.out).trim().slice(0, 300)}` : ""}`);
  envProject = EP;
  ok((await vall(["env", "set", "-p", EP, "-e", "dev", "--config", "APP_URL=https://e2e.example"])).code === 0
    && (await vall(["env", "set", "-p", EP, "-e", "dev", "DB_PASSWORD=pa ss\"word"])).code === 0, "vall env set: config + secret");
  const er = await vall(["env", "run", "-p", EP, "-e", "dev", "--", "sh", "-c", 'echo "$APP_URL|$DB_PASSWORD"; exit 3']);
  ok(er.code === 3 && er.out.trim() === 'https://e2e.example|pa ss"word', `vall env run injects vars, passes the exit code (${er.code})`);
  ok((await vall(["env", "get", "-p", EP, "-e", "dev", "DB_PASSWORD"])).out === 'pa ss"word\n', "vall env get");
  const ej = await vall(["env", "set", "-p", EP, "-e", "dev", "--config", "JSON_OUT=1", "--json"]), uj = await vall(["env", "unset", "-p", EP, "-e", "dev", "JSON_OUT", "--json"]);
  ok(typeof jsonOf(ej.out)?.version === "number" && jsonOf(uj.out)?.deleted?.[0] === "JSON_OUT", "vall env set/unset --json print JSON");
  const cb = await vall(["completion", "bash"]);
  ok(cb.code === 0 && cb.out.includes("complete -o default -F _vall vall") && Bun.spawnSync(["bash", "-n"], { stdin: new TextEncoder().encode(cb.out) }).exitCode === 0, "vall completion bash");

  // ---- pilot with the session (no browser connected for the e2e user) ----
  const pb = await vall(["pilot", "browsers"]);
  ok(pb.code === 0 && Array.isArray(jsonOf(pb.out)), `vall pilot browsers (${pb.code ? pb.err.trim().slice(0, 160) : `${jsonOf(pb.out)?.length} browsers`})`);
  const pw = await vall(["pilot", "workflows"]), pr = await vall(["pilot", "runs"]);
  ok(pw.code === 0 && Array.isArray(jsonOf(pw.out)) && pr.code === 0 && Array.isArray(jsonOf(pr.out)), "vall pilot workflows + runs");
  const pp = await vall(["pilot", "prompt", "save", "e2e-cli", "Summarize this page"]), pl = await vall(["pilot", "prompts"]);
  ok(pp.code === 0 && pl.code === 0 && jsonOf(pl.out)?.some((x: any) => x.name === "e2e-cli") && (await vall(["pilot", "prompt", "rm", "e2e-cli"])).code === 0, "vall pilot prompt save / prompts / prompt rm");
  const ps = await vall(["pilot", "schedules"]), pn = await vall(["pilot", "network"]);
  ok(ps.code === 0 && Array.isArray(jsonOf(ps.out)) && pn.code === 0 && Array.isArray(jsonOf(pn.out)), "vall pilot schedules + network");
  const pt = await vall(["pilot", "tabs"]);
  ok(pt.code !== 0 && /None of your browsers|Several browsers|BROWSER_OFFLINE|offline/i.test(pt.err) || pt.code === 0, `vall pilot tabs without a connected browser says so (${pt.err.trim().slice(0, 120)})`);

  // ---- a real Tasks API key through VALL_API_KEY ----
  const { chromium } = await import(`${PLATFORM}/node_modules/playwright-core`);
  const cache = `${process.env.HOME}/.cache/ms-playwright`;
  const shell = [...new Bun.Glob("chromium_headless_shell-*/*/chrome-headless-shell").scanSync(cache)][0]!;
  const browser = await chromium.launch({ executablePath: `${cache}/${shell}` });
  browserBits.close = () => browser.close();
  const page = await (await browser.newContext()).newPage();
  await T.signIn(page as any, user, "https://tasks.vall.fyi/", /^https:\/\/tasks\.vall\.fyi\/o\/[a-z0-9-]+\/(\?|$)/);
  // Settings → API keys is the SDK's standard page in every app: a preset button, or Custom with every scope ticked
  const sdkKey = async (base: string, name: string, preset?: string) => {
    await page.goto(`${base}/settings/api-keys`);
    await page.fill("#ak-name", name);
    if (preset) { await page.check(`form[data-access-picker] input[name=access][value="preset:${preset}"]`); await Promise.all([page.waitForNavigation(), page.click("form[data-access-picker] button[type=submit]")]); }
    else {
      await page.locator("input[name=access][value=custom]").check();
      for (const box of await page.locator("input[name=scope]").all()) await box.check();
      await Promise.all([page.waitForNavigation(), page.locator("form[data-access-picker] button[type=submit]").click()]);
    }
    return (await page.locator("[data-api-key-created] pre").first().textContent())!.trim();
  };
  const revokeKeys = async (base: string) => { // every "E2E CLI " key, this run's and any an earlier failed run left
    let n = 0;
    for (let round = 0; round < 10; round++) {
      await page.goto(`${base}/settings/api-keys`);
      const row = page.locator("tr[data-key]", { hasText: "E2E CLI " }).first();
      if (!(await row.count())) break;
      const id = await row.getAttribute("data-key");
      await row.locator("form[action$='/revoke'] button").click();
      await page.locator("vall-dialog dialog[open] button.ok").click();
      await page.locator(`tr[data-key="${id}"]`).waitFor({ state: "detached", timeout: 10_000 });
      n++;
    }
    return n;
  };
  const apiKey = await sdkKey("https://tasks.vall.fyi", `E2E CLI ${KEY}`);
  must(/^vk_live_/.test(apiKey), "Tasks API key made in the Tasks UI");
  const withKey = await vall(["tasks", "list", "-p", KEY, "--json"], { VALL_API_KEY: apiKey });
  ok(withKey.code === 0 && jsonOf(withKey.out)?.some((t: any) => t.key === `${KEY}-1`), "VALL_API_KEY: tasks list with a real API key");
  ok((await vall(["tasks", "projects"], { VALL_TASKS_API_KEY: apiKey, VALL_API_KEY: "vk_live_wrong" })).code === 0, "VALL_TASKS_API_KEY wins over VALL_API_KEY");
  const wrongApp = await vall(["hooks", "list"], { VALL_API_KEY: apiKey });
  ok(wrongApp.code === 4 && /VALL_HOOKS_API_KEY/.test(wrongApp.err) && !wrongApp.err.includes(apiKey), "a Tasks key on Hooks: 401 + hint, key not echoed");
  const wk = await vall(["whoami"], { VALL_API_KEY: apiKey });
  ok(/API key/.test(wk.out) && !wk.out.includes(apiKey), "whoami with an API key (not printed)");
  // revoke it in the UI (like vall-tasks' e2e)
  const revoked = await revokeKeys("https://tasks.vall.fyi");
  ok(revoked >= 1, `API key revoked in the Tasks UI (${revoked})`);
  ok((await vall(["tasks", "projects"], { VALL_API_KEY: apiKey })).code === 4 || (await Bun.sleep(31_000), (await vall(["tasks", "projects"], { VALL_API_KEY: apiKey })).code === 4), "revoked key → exit 4");

  // ---- vall-env in CI mode: an Env API key in VALL_ENV_API_KEY, no login, no keychain, an empty HOME ----
  await T.signIn(page as any, user, "https://env.vall.fyi/", /^https:\/\/env\.vall\.fyi\/o\/[a-z0-9-]+\//);
  const readKey = await sdkKey("https://env.vall.fyi", `E2E CLI ${KEY} read`, "read"), fullKey = await sdkKey("https://env.vall.fyi", `E2E CLI ${KEY} full`, "full");
  must(/^vk_live_/.test(readKey) && /^vk_live_/.test(fullKey), "Env API keys (Read only, Full access) made in the Env UI");
  const ciHome = mkdtempSync(join(tmpdir(), "vall-env-ci-"));
  const CI = { PATH: process.env.PATH!, HOME: ciHome, VALL_CONFIG_DIR: join(ciHome, "cfg"), VALL_ENV_PROJECT: EP, VALL_ENV_ENV: "dev" } as Record<string, string>;
  const runners: [string, string[]][] = [["binary", [ENV_BIN]], ["node bundle", ["node", ENV_JS]]];
  for (const [what, cmd] of runners) {
    if (!existsSync(cmd[cmd.length - 1]!)) { ok(false, `vall-env ${what}: ${cmd.at(-1)} missing (scripts/build.sh)`); continue; }
    const ve = async (args: string[], env: Record<string, string> = {}) => {
      const p = spawn([...cmd, ...args], { env: { ...CI, ...env }, stdout: "pipe", stderr: "pipe", stdin: "ignore", cwd: ciHome });
      const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      return { out, err, code };
    };
    const none = await ve(["export"]);
    ok(none.code === 4 && /VALL_ENV_API_KEY/.test(none.err), `vall-env ${what}: no key → exit 4, names VALL_ENV_API_KEY`);
    const run = await ve(["run", "--", "sh", "-c", 'echo "$APP_URL|$DB_PASSWORD"'], { VALL_ENV_API_KEY: readKey });
    ok(run.code === 0 && run.out.trim() === 'https://e2e.example|pa ss"word', `vall-env ${what}: run with a Read only key (${run.err.trim().slice(0, 120)})`);
    const ex = await ve(["export"], { VALL_API_KEY: readKey });
    ok(ex.code === 0 && ex.out.includes('APP_URL="https://e2e.example"') && ex.out.includes('DB_PASSWORD="pa ss\\"word"'), `vall-env ${what}: export (dotenv) with VALL_API_KEY`);
    ok((await ve(["get", "DB_PASSWORD"], { VALL_ENV_API_KEY: readKey })).out === 'pa ss"word\n', `vall-env ${what}: get`);
    const w = await ve(["set", "X=1"], { VALL_ENV_API_KEY: readKey });
    ok(w.code !== 0 && /env:/.test(w.err) && !w.err.includes(readKey), `vall-env ${what}: a Read only key can't write; the error doesn't echo the key`);
    const s2 = await ve(["set", `CI_${what === "binary" ? "BIN" : "JS"}=ok`], { VALL_ENV_API_KEY: fullKey });
    ok(s2.code === 0, `vall-env ${what}: set with a Full access key`);
    ok((await ve(["whoami"], { VALL_ENV_API_KEY: readKey })).code === 0, `vall-env ${what}: whoami`);
    ok((await ve(["ls"], { VALL_ENV_API_KEY: "vk_live_nope" })).code === 4, `vall-env ${what}: a bad key → exit 4`);
  }
  ok(!existsSync(join(ciHome, "cfg")), "vall-env with a key writes nothing to disk (no config, no token cache)");
  if (Bun.spawnSync(["docker", "image", "inspect", "node:18-alpine"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) {
    const d = Bun.spawnSync(["docker", "run", "--rm", "-e", "VALL_ENV_API_KEY", "-e", "VALL_ENV_PROJECT", "-v", `${ENV_JS}:/vall-env.mjs:ro`, "node:18-alpine",
      "node", "/vall-env.mjs", "run", "-e", "dev", "--", "sh", "-c", 'echo "$APP_URL"'], { env: { ...process.env, VALL_ENV_API_KEY: readKey, VALL_ENV_PROJECT: EP } });
    ok(d.exitCode === 0 && d.stdout.toString().trim() === "https://e2e.example", `vall-env node bundle on Node 18 (${d.stderr.toString().trim().slice(0, 120)})`);
  } else console.log("skip Node 18 check: no node:18-alpine image");
  rmSync(ciHome, { recursive: true, force: true });
  ok(await revokeKeys("https://env.vall.fyi") >= 2, "Env API keys revoked");
  await browser.close(); browserBits.close = undefined;

  // ---- Settings → Connections lists the CLI sign-in ----
  const conn = await (await fetch(`${ACCOUNTS}/settings/connections`, { headers: { cookie: session.cookie } })).text();
  ok(/vall CLI on /.test(conn) && /connections\/cli\/[0-9]+\/revoke/.test(conn), "Settings → Connections lists the CLI sign-in with Disconnect");

  // ---- cleanup through the CLI, then logout ----
  ok((await vall(["api", "hooks", "DELETE", `/endpoints/${hookId}`])).code === 0, "hooks endpoint deleted"); hookId = "";
  ok((await vall(["api", "tasks", "DELETE", `/projects/${KEY}`])).code === 0, "tasks project deleted"); project = "";
  ok((await vall(["api", "env", "DELETE", `/projects/${envProject}`])).code === 0, "env project deleted"); envProject = "";
  const cached = Object.values<any>(jsonOf(readFileSync(join(CFG, "tokens.json"), "utf8")) ?? {})[0]?.token as string;
  const lo = await vall(["logout"]);
  ok(lo.code === 0 && !existsSync(creds) || !jsonOf(readFileSync(creds, "utf8"))?.session, "logout clears the stored session");
  await Bun.sleep(31_000); // apps cache introspection 30 s
  const r = await fetch("https://tasks.vall.fyi/api/v1/projects", { headers: { authorization: `Bearer ${cached}` } });
  ok(r.status === 401, `after logout the old access token is refused (${r.status})`);
  ok((await vall(["whoami"])).code === 4, "after logout: not signed in");

  // ---- vall update + install.sh against a local release server ----
  const REL = join(ROOT, "dist/release");
  let version = readFileSync(join(REL, "VERSION"), "utf8").trim(), sums = readFileSync(join(REL, "SHA256SUMS"), "utf8");
  const srv = Bun.serve({ port: 0, fetch(req) {
    const f = new URL(req.url).pathname.split("/").pop()!;
    if (f === "VERSION") return new Response(version + "\n");
    if (f === "SHA256SUMS") return new Response(sums);
    return existsSync(join(REL, f)) ? new Response(Bun.file(join(REL, f))) : new Response("no", { status: 404 });
  } });
  const DL = `http://127.0.0.1:${srv.port}/releases`;
  const dir = mkdtempSync(join(tmpdir(), "vall-upd-")), copy = join(dir, "vall");
  cpSync(BIN, copy); chmodSync(copy, 0o755);
  const run = (args: string[]) => spawn([copy, ...args], { env: { ...ENV, VALL_DOWNLOAD_URL: DL }, stdout: "pipe", stderr: "pipe" });
  const txt = async (p: Subprocess<any, "pipe", "pipe">) => ({ code: await p.exited, out: await new Response(p.stdout).text() + await new Response(p.stderr).text() });
  ok(/is the latest/.test((await txt(run(["update"]))).out), "update: same version → nothing to do");
  version = "99.0.0";
  ok(/99\.0\.0 is available/.test((await txt(run(["update", "--check"]))).out), "update --check sees a newer release");
  sums = sums.replace(/^[0-9a-f]{64}(?=\s+vall-linux-x64$)/m, "0".repeat(64));
  const mism = await txt(run(["update"]));
  ok(mism.code === 1 && /Checksum mismatch/.test(mism.out), "update refuses a binary whose checksum doesn't match");
  sums = readFileSync(join(REL, "SHA256SUMS"), "utf8");
  const ino = statSync(copy).ino, upd = await txt(run(["update"]));
  ok(upd.code === 0 && /Updated vall .* → 99\.0\.0/.test(upd.out) && statSync(copy).ino !== ino && (statSync(copy).mode & 0o111), "update replaces the binary (verified, executable)");
  const inst = join(dir, "bin");
  const sh = spawn(["sh", join(ROOT, "scripts/install.sh")], { env: { ...process.env, VALL_DOWNLOAD_URL: DL, VALL_INSTALL_DIR: inst }, stdout: "pipe", stderr: "pipe" });
  const shOut = (await txt(sh as any));
  ok(shOut.code === 0 && existsSync(join(inst, "vall")) && /Installed vall \d+\.\d+\.\d+ to /.test(shOut.out), `install.sh installs and verifies (${shOut.out.trim().split("\n").pop()})`);
  const she = await txt(spawn(["sh", join(ROOT, "scripts/install.sh"), "--env-only"], { env: { ...process.env, VALL_DOWNLOAD_URL: DL, VALL_INSTALL_DIR: inst }, stdout: "pipe", stderr: "pipe" }) as any);
  ok(she.code === 0 && existsSync(join(inst, "vall-env")) && /Installed vall-env \d+\.\d+\.\d+ to /.test(she.out), `install.sh --env-only installs vall-env (${she.out.trim().split("\n").at(-2)})`);
  sums = sums.replace(/^[0-9a-f]{64}(?=\s+vall-linux-x64$)/m, "0".repeat(64));
  rmSync(inst, { recursive: true, force: true });
  const sh2 = await txt(spawn(["sh", join(ROOT, "scripts/install.sh")], { env: { ...process.env, VALL_DOWNLOAD_URL: DL, VALL_INSTALL_DIR: inst }, stdout: "pipe", stderr: "pipe" }) as any);
  ok(sh2.code !== 0 && !existsSync(join(inst, "vall")), "install.sh refuses a bad checksum");
  srv.stop(true);

  // ---- npm: the launcher finds the platform package next to it ----
  const npmDir = join(ROOT, "dist/npm");
  if (existsSync(npmDir)) {
    const nm = mkdtempSync(join(tmpdir(), "vall-npm-"));
    for (const [tgz, name] of [[`vall.fyi-cli-${readFileSync(join(REL, "VERSION"), "utf8").trim()}.tgz`, "cli"], [`vall.fyi-cli-linux-x64-${readFileSync(join(REL, "VERSION"), "utf8").trim()}.tgz`, "cli-linux-x64"]]) {
      const to = join(nm, "node_modules/@vall.fyi", name!);
      Bun.spawnSync(["mkdir", "-p", to]);
      Bun.spawnSync(["tar", "xzf", join(npmDir, tgz!), "-C", to, "--strip-components=1"]);
    }
    const n = Bun.spawnSync(["node", join(nm, "node_modules/@vall.fyi/cli/bin/vall.js"), "--version"], { env: ENV });
    ok(n.exitCode === 0 && n.stdout.toString().trim() === readFileSync(join(REL, "VERSION"), "utf8").trim(), "npm launcher runs the platform binary");
    const reg = Bun.serve({ port: 0, fetch: () => Response.json({ name: "@vall.fyi/cli", version: "99.0.0" }) });
    const u = await txt(spawn([join(nm, "node_modules/@vall.fyi/cli-linux-x64/bin/vall"), "update", "--check"], { env: { ...ENV, VALL_NPM_REGISTRY: `http://127.0.0.1:${reg.port}` }, stdout: "pipe", stderr: "pipe" }) as any);
    ok(u.code === 0 && /99\.0\.0 is available/.test(u.out), `update from an npm install checks the npm registry (${u.out.trim().slice(0, 120)})`);
    reg.stop(true);
    const envTgz = join(npmDir, `vall.fyi-env-${readFileSync(join(REL, "VERSION"), "utf8").trim()}.tgz`), envTo = join(nm, "node_modules/@vall.fyi/env");
    Bun.spawnSync(["mkdir", "-p", envTo]);
    Bun.spawnSync(["tar", "xzf", envTgz, "-C", envTo, "--strip-components=1"]);
    const pj = jsonOf(readFileSync(join(envTo, "package.json"), "utf8"));
    const ev = Bun.spawnSync(["node", join(envTo, pj?.bin?.["vall-env"] ?? "missing"), "--version"], { env: ENV });
    ok(pj?.name === "@vall.fyi/env" && !pj.dependencies && ev.stdout.toString().trim() === readFileSync(join(REL, "VERSION"), "utf8").trim(), "npm @vall.fyi/env: one file, no dependencies, runs on node");
    rmSync(nm, { recursive: true, force: true });
  }
  rmSync(dir, { recursive: true, force: true });
} catch (e) {
  fails++;
  console.log(`FAIL ${(e as Error).message}`);
} finally {
  await browserBits.close?.().catch(() => {});
  const env = { ...ENV };
  if (hookId) await vall(["api", "hooks", "DELETE", `/endpoints/${hookId}`], env).catch(() => {});
  if (project) await vall(["api", "tasks", "DELETE", `/projects/${project}`], env).catch(() => {});
  if (envProject) await vall(["api", "env", "DELETE", `/projects/${envProject}`], env).catch(() => {});
  await vall(["logout"]).catch(() => {});
  rmSync(CFG, { recursive: true, force: true });
}
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
