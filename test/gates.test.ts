// Answers that looked fine but weren't (AGENTS-1592): a wrapped backup that never ran, a gate that passed code nobody read, a flag
// switched off by a typo, a report file with an error in it. The real program against stand-ins.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T = mkdtempSync(join(tmpdir(), "vall-gates-")), pings: string[] = [], sent: { path: string; body: any }[] = [];
let cronAway = false, status = "done", pingFails = 0;
const srv: ReturnType<typeof Bun.serve> = Bun.serve({ port: 0, async fetch(q): Promise<Response> {
  const u = new URL(q.url), p = u.pathname;
  if (p.startsWith("/ping/")) { pings.push(p); if (!p.endsWith("/start") && pingFails-- > 0) return new Response("", { status: 503 }); return new Response("ok"); }
  if (p === "/api/v1/heartbeats") return cronAway ? new Response("", { status: 502 }) : Response.json({ data: [{ id: "1", slug: "nightly", pingUrl: `${srv.url}ping/T` }, { id: "2", slug: "readonly", pingUrl: null }] });
  if (q.method !== "GET") sent.push({ path: p, body: await q.json().catch(() => null) });
  if (p === "/api/v1/heartbeats/import") { // as Cron answers: data for the job lines, the crontab whole
    const rows: string[] = sent.at(-1)!.body.crontab.replace(/\s+$/, "").split("\n"), data = rows.flatMap((l, i) => /^[\d*]/.test(l) ? [{ line: i + 1 }] : []);
    for (const d of data) rows[d.line - 1] = rows[d.line - 1]!.replace(/^((?:\S+\s+){5})(.*)$/, "$1( $2 ); ping");
    return Response.json({ data, skipped: [{ line: 5, text: "@reboot x", reason: "@reboot has no schedule to watch" }], crontab: rows.join("\n") + "\n" }, { status: 201 }); }
  if (p === "/api/v1/audits/5" && u.searchParams.get("format")) return Response.json({ error: { code: "upstream_error", message: "Not now." } }, { status: 502 });
  if (p === "/api/v1/audits" || p === "/api/v1/audits/5") return Response.json({ id: "5", url: "u", repo: "a/b", status: "done", findingList: [] });
  if (p.startsWith("/api/v1/reviews")) return Response.json({ id: "4", repo: "a/b", prNumber: 1, status, error: status === "skipped" ? "Too large" : null, findingList: [] });
  if (p.startsWith("/api/v1/diff-reviews")) return Response.json({ id: "6", url: "u", repo: "a/b", status, findings: [] });
  if (p === "/api/v1/projects/w/flags/x") return Response.json({ key: "x", type: "boolean" });
  if (p.includes("/flags/x/envs/")) return Response.json({ enabled: true, rollout: 100, value: true });
  if (p.startsWith("/api/v1/notifications")) return Response.json({ id: "9", title: "t", severity: "low", source: "s", type: "t", status: "queued", deliveries: { ok: 0, waiting: 1, dead: 0 } });
  return Response.json({ error: "not found" }, { status: 404 });
} });
afterAll(() => { srv.stop(true); rmSync(T, { recursive: true, force: true }); });
const env = { ...process.env, VALL_CONFIG_DIR: `${T}/cfg`, VALL_KEYRING: "0", VALL_API_KEY: "vk_test", ...Object.fromEntries(["CRON", "REVIEW", "FLAGS", "NOTIFY"].map((a) => [`VALL_${a}_URL`, srv.url.origin])) };
const start = (args: string[], cwd = T) => Bun.spawn(["bun", join(import.meta.dir, "../src/main.ts"), ...args], { env, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
const vall = async (args: string[], cwd?: string) => { const p = start(args, cwd); const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); return { out, err, code }; };

test("cron exec: the command runs and keeps its exit code when Cron can't be asked, or doesn't know the target", async () => {
  cronAway = true;
  const a = await vall(["cron", "exec", "nightly", "--", "sh", "-c", "echo made; exit 3"]); cronAway = false;
  const b = await vall(["cron", "exec", "nihgtly", "--", "echo", "made"]);
  expect([a.out, a.code, b.out, b.code]).toEqual(["made\n", 3, "made\n", 0]);
  expect(a.err).toContain("without pings"); expect(b.err).toContain('No heartbeat "nihgtly"');
  const ro = await vall(["cron", "exec", "readonly", "--", "echo", "made"]); // a read-only key isn't given the address
  expect([ro.out, ro.code]).toEqual(["made\n", 0]); expect(ro.err).toContain("This key can only read");
  expect(pings).toEqual([]);
  expect((await vall(["cron", "exec", "nightly"])).code).toBe(2);
}, 30_000);

test("cron exec: a stopped job tells the command and pings its end; a lost end ping is sent again", async () => {
  pings.length = 0; pingFails = 2;
  const p = start(["cron", "exec", "nightly", "--", "sh", "-c", `trap 'echo bye > ${T}/bye; exit 0' TERM; echo up > ${T}/up; while :; do sleep 0.1; done`]);
  for (let i = 0; i < 100 && !existsSync(`${T}/up`); i++) await Bun.sleep(100);
  p.kill("SIGTERM");
  expect(await p.exited).toBe(143); expect(readFileSync(`${T}/bye`, "utf8")).toBe("bye\n");
  expect(pings).toEqual(["/ping/T/start", "/ping/T/143", "/ping/T/143", "/ping/T/143"]);
}, 30_000);

test("cron sync: a crontab with comments, variables and skipped lines comes back whole and is installed", async () => {
  const f = `${T}/crontab`, was = "# m h dom mon dow command\nPATH=/bin\n\n0 3 * * * a.sh\n@reboot x\nMAILTO=ops@example.test\n*/5 * * * * b.sh # often\n", now = was.replace("a.sh", "( a.sh ); ping").replace("b.sh # often", "( b.sh # often ); ping");
  writeFileSync(f, was); const shown = await vall(["cron", "sync", "--file", f]);
  expect([shown.code, shown.out, readFileSync(f, "utf8") === was]).toEqual([0, now, true]); expect(shown.err).toContain("line 5 skipped: @reboot"); expect(shown.err).toContain("2 heartbeats synced");
  expect((await vall(["cron", "sync", "--file", f, "--apply"])).code).toBe(0); expect(readFileSync(f, "utf8")).toBe(now);
}, 30_000);

test("review --gate: only a finished review passes; not with --no-wait", async () => {
  const gate = () => vall(["review", "a/b", "1", "--gate", "major"]);
  expect((await gate()).code).toBe(0);
  for (status of ["skipped", "cancelled"]) { const r = await gate(); expect([status, r.code, r.err.includes(`not reviewed (${status}`)]).toEqual([status, 1, true]); }
  expect((await vall(["review", "a/b", "1"])).code).toBe(0); status = "done"; // without a gate it stays information
  const n = sent.length; expect((await vall(["review", "a/b", "1", "--gate", "major", "--no-wait"])).code).toBe(2); expect(sent.length).toBe(n);
}, 40_000);

test("review local: new files that are left out are named", async () => {
  const repo = mkdtempSync(join(T, "r-")); Bun.spawnSync(["git", "init", "-q"], { cwd: repo });
  writeFileSync(`${repo}/a.ts`, 'const s = "Binary files";\n'); writeFileSync(`${repo}/big.ts`, "x\n".repeat(150_000)); writeFileSync(`${repo}/pic.png`, new Uint8Array([0, 1, 2, 0]));
  const r = await vall(["review", "local", "-r", "a/b", "--gate", "major", "--json"], repo);
  expect([r.code, r.err.includes("big.ts (over 200 KB)"), r.err.includes("pic.png (binary)"), JSON.parse(r.out).leftOut.length]).toEqual([0, true, true, 2]);
  expect(sent.at(-1)!.body.diff).toContain("+const s = "); // a text file that says so isn't binary
  Bun.spawnSync(["rm", `${repo}/a.ts`]); const n = sent.length;
  expect([(await vall(["review", "local", "-r", "a/b", "--gate", "major"], repo)).code, (await vall(["review", "local", "-r", "a/b"], repo)).code, sent.length]).toEqual([1, 0, n]);
}, 30_000);

test("review local: from a folder, a worktree or a submodule the whole repository is sent, by its own names", async () => {
  const g = (cwd: string, ...a: string[]) => { const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "protocol.file.allow=always", ...a], { cwd }); if (r.exitCode) throw new Error(r.stderr.toString()); };
  const paths = async (cwd: string) => { const r = await vall(["review", "local", "-r", "a/b", "--json"], cwd); expect([cwd, r.code]).toEqual([cwd, 0]); return { r, names: [...sent.at(-1)!.body.diff.matchAll(/^\+\+\+ b\/(.*)$/gm)].map((m: any) => m[1]).sort() }; };
  const lib = mkdtempSync(join(T, "lib-")), repo = mkdtempSync(join(T, "n-"));
  for (const d of [lib, repo]) { mkdirSync(`${d}/sub`); writeFileSync(`${d}/old.ts`, "1\n"); g(d, "init", "-q"); g(d, "add", "."); }
  writeFileSync(`${repo}/old.ts`, "now\n"); await paths(repo); expect(sent.at(-1)!.body.diff).toContain("+now"); // added, then changed, no commit yet
  for (const d of [lib, repo]) g(d, "commit", "-qam", "one");
  g(repo, "submodule", "add", "-q", lib, "mod"); g(repo, "commit", "-qm", "mod"); g(repo, "worktree", "add", "-q", `${repo}-w`);
  mkdirSync(`${repo}-w/sub`); mkdirSync(`${repo}/mod/sub`);
  for (const d of [repo, `${repo}-w`, `${repo}/mod`]) { writeFileSync(`${d}/old.ts`, "2\n"); writeFileSync(`${d}/sub/new.ts`, "3\n"); writeFileSync(`${d}/other.ts`, "4\n"); writeFileSync(`${d}/pic.png`, new Uint8Array([0, 1])); }
  for (const d of [`${repo}-w`, `${repo}/mod`, `${repo}/mod/sub`, `${repo}-w/sub`]) { const x = await paths(d); expect([d, x.names]).toEqual([d, ["old.ts", "other.ts", "sub/new.ts"]]); expect(x.r.err).toContain("pic.png (binary)"); }
  expect((await paths(`${repo}/sub`)).names).toEqual((await paths(repo)).names);
  writeFileSync(`${repo}/sub/š.ts`, "5\n"); g(repo, "config", "diff.noprefix", "true"); const own = (await paths(repo)).names; g(repo, "config", "--unset", "diff.noprefix"); g(repo, "config", "diff.mnemonicPrefix", "true");
  const all = ["mod", "old.ts", "other.ts", "sub/new.ts", "sub/š.ts"]; expect([own, (await paths(repo)).names]).toEqual([all, all]);
}, 60_000);

test("review audit -o: an error isn't written as the report", async () => {
  const r = await vall(["review", "audit", "a/b", "-o", "report.md"]);
  expect([r.code, existsSync(`${T}/report.md`)]).toEqual([1, false]); expect(r.err).toContain("Not now.");
}, 30_000);

test("flags: a boolean takes on, off, true, false; a wrong --context is a sentence", async () => {
  const n = sent.length;
  for (const v of ["yes", "ture"]) expect((await vall(["flags", "set", "x", v, "-p", "w"])).code).toBe(2);
  expect(sent.length).toBe(n);
  await vall(["flags", "set", "x", "false", "-p", "w"]); expect(sent.at(-1)!.body.value).toBe(false);
  for (const c of ["{oops", "[1]"]) { const r = await vall(["flags", "eval", "x", "-p", "w", "--context", c]); expect(r.code).toBe(2); expect(r.err).toContain("--context takes a JSON object"); }
}, 30_000);

test("notify send --wait: still waiting isn't delivered", async () => {
  const r = await vall(["notify", "send", "t", "--wait"]);
  expect(r.code).toBe(3); expect(r.err).toContain("Not delivered yet");
}, 60_000);
