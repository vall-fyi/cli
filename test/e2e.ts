// End-to-end: the compiled vall binary against the live platform and apps, as the e2e user (vall-platform/tests/.state).
//   scripts/build.sh && bun test/e2e.ts            (VALL_BIN=… to test another binary)
// Covers: `vall login` device flow (approved and denied, driven over HTTP with an accounts session), session storage,
// whoami/org, one CLI token working in several apps, tasks/hooks/env/flags/shots subcommands, `vall api`, hooks listen
// forwarding to a local server, a real Tasks API key via VALL_API_KEY (made in the Tasks UI like vall-tasks' e2e, revoked
// after), logout revoking server-side, Settings → Connections, `vall update` and install.sh against a local release
// server, and the npm launcher. Never prints a secret.
import { spawn, type Subprocess } from "bun";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const PLATFORM = process.env.VALL_PLATFORM_DIR ?? `${process.env.HOME}/Projects/vall-platform`;
const BIN = process.env.VALL_BIN ?? join(ROOT, "dist/release/vall-linux-x64");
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

let project = "", hookId = "";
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
  const show = jsonOf((await vall(["tasks", "show", `${KEY}-1`, "--json"])).out);
  ok(show?.comments?.length === 1 || (Array.isArray(show?.comments) && show.comments.some((c: any) => /from the CLI/.test(c.body))) || show?.comments === 1, "tasks show has the comment");
  const done = await vall(["tasks", "done", `${KEY}-1`]);
  const after = jsonOf((await vall(["tasks", "show", `${KEY}-1`, "--json"])).out);
  ok(done.code === 0 && after?.category === "done", `tasks done → ${after?.status}`);
  const bad = await vall(["tasks", "show", `${KEY}-999`]);
  ok(bad.code === 1 && /tasks:/.test(bad.err), "API errors come through with the app's message");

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

  // ---- a real Tasks API key through VALL_API_KEY ----
  const { chromium } = await import(`${PLATFORM}/node_modules/playwright-core`);
  const cache = `${process.env.HOME}/.cache/ms-playwright`;
  const shell = [...new Bun.Glob("chromium_headless_shell-*/*/chrome-headless-shell").scanSync(cache)][0]!;
  const browser = await chromium.launch({ executablePath: `${cache}/${shell}` });
  browserBits.close = () => browser.close();
  const page = await (await browser.newContext()).newPage();
  await T.signIn(page as any, user, "https://tasks.vall.fyi/", /^https:\/\/tasks\.vall\.fyi\/o\/[a-z0-9-]+\/(\?|$)/);
  await page.goto("https://tasks.vall.fyi/settings");
  await page.locator("#kn").fill(`E2E CLI ${KEY}`);
  for (const box of await page.locator("input[name=scope]").all()) await box.check();
  await page.locator("form[action$='/settings/api-keys']").getByRole("button").click();
  const apiKey = (await page.locator("pre[data-api-key]").textContent())!.trim();
  must(/^vk_live_/.test(apiKey), "Tasks API key made in the Tasks UI");
  const withKey = await vall(["tasks", "list", "-p", KEY, "--json"], { VALL_API_KEY: apiKey });
  ok(withKey.code === 0 && jsonOf(withKey.out)?.some((t: any) => t.key === `${KEY}-1`), "VALL_API_KEY: tasks list with a real API key");
  ok((await vall(["tasks", "projects"], { VALL_TASKS_API_KEY: apiKey, VALL_API_KEY: "vk_live_wrong" })).code === 0, "VALL_TASKS_API_KEY wins over VALL_API_KEY");
  const wrongApp = await vall(["hooks", "list"], { VALL_API_KEY: apiKey });
  ok(wrongApp.code === 4 && /VALL_HOOKS_API_KEY/.test(wrongApp.err) && !wrongApp.err.includes(apiKey), "a Tasks key on Hooks: 401 + hint, key not echoed");
  const wk = await vall(["whoami"], { VALL_API_KEY: apiKey });
  ok(/API key/.test(wk.out) && !wk.out.includes(apiKey), "whoami with an API key (not printed)");
  // revoke it in the UI (like vall-tasks' e2e), and any "E2E CLI" key an earlier failed run left behind
  let revoked = 0;
  for (let round = 0; round < 10; round++) {
    await page.goto("https://tasks.vall.fyi/settings");
    let hit = null;
    for (const f of await page.locator("form[action*='/settings/api-keys/'][action$='/revoke']").all())
      if ((await f.locator("..").textContent())?.includes("E2E CLI ")) { hit = f; break; }
    if (!hit) break;
    page.once("dialog", (d: any) => d.accept()); // native confirm, or the shell's <vall-dialog>
    T.vallDialog(page as any);
    await Promise.all([page.waitForNavigation({ timeout: 20_000 }), hit.getByRole("button").click()]);
    revoked++;
  }
  ok(revoked >= 1, `API key revoked in the Tasks UI (${revoked})`);
  ok((await vall(["tasks", "projects"], { VALL_API_KEY: apiKey })).code === 4 || (await Bun.sleep(31_000), (await vall(["tasks", "projects"], { VALL_API_KEY: apiKey })).code === 4), "revoked key → exit 4");
  await browser.close(); browserBits.close = undefined;

  // ---- Settings → Connections lists the CLI sign-in ----
  const conn = await (await fetch(`${ACCOUNTS}/settings/connections`, { headers: { cookie: session.cookie } })).text();
  ok(/vall CLI on /.test(conn) && /connections\/cli\/[0-9]+\/revoke/.test(conn), "Settings → Connections lists the CLI sign-in with Disconnect");

  // ---- cleanup through the CLI, then logout ----
  ok((await vall(["api", "hooks", "DELETE", `/endpoints/${hookId}`])).code === 0, "hooks endpoint deleted"); hookId = "";
  ok((await vall(["api", "tasks", "DELETE", `/projects/${KEY}`])).code === 0, "tasks project deleted"); project = "";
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
  ok(shOut.code === 0 && existsSync(join(inst, "vall")) && /Installed \d+\.\d+\.\d+ to /.test(shOut.out), `install.sh installs and verifies (${shOut.out.trim().split("\n").pop()})`);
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
    const u = Bun.spawnSync([join(nm, "node_modules/@vall.fyi/cli-linux-x64/bin/vall"), "update"], { env: ENV });
    ok(u.exitCode === 2 && /npm i -g @vall\.fyi\/cli@latest/.test(u.stderr.toString()), "update from an npm install points to npm");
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
  await vall(["logout"]).catch(() => {});
  rmSync(CFG, { recursive: true, force: true });
}
console.log(fails ? `${fails} FAILED` : "all passed");
process.exit(fails ? 1 : 0);
