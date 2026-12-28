// CLI edges found in bug hunt 82m: --org after "--", errors that used to crash with a stack, `vall api -X`, `-o -` to stdout,
// a folder given to `files upload`, `links list --limit abc`, and `vall mcp` protocol negotiation / a last line without "\n".
import { afterAll, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { takeOrgFlag } from "../src/core/args";
import { uploadFile } from "../src/apps/files";

const ROOT = join(import.meta.dir, "..");
const seen: string[] = [], cuts: string[] = [], BIG = 200 << 20, MB4 = new Uint8Array(4 << 20).fill(65);
const pieces = (cutAt = Infinity) => { let n = 0; return new Response(new ReadableStream({ async pull(c) { if (n === cutAt) return c.error(new Error("cut")); if (n++ * MB4.length >= BIG) return c.close(); c.enqueue(MB4); await Bun.sleep(2); } })); };
const srv = Bun.serve({
  port: 0,
  fetch(req) {
    const u = new URL(req.url);
    seen.push(`${req.method} ${u.pathname}`);
    if (u.pathname === "/api/files/7") return Response.json({ id: "7", name: "a.bin", size: 3 });
    if (/^\/api\/files\/[89]$/.test(u.pathname)) return Response.json({ id: u.pathname.at(-1), name: "big.bin", size: BIG });
    if (u.pathname === "/api/files/8/download") return pieces(3);
    if (u.pathname === "/api/files/9/download") return pieces();
    if (u.pathname === "/api/files/7/download") return new Response(new Uint8Array([1, 2, 3]));
    if (u.pathname === "/api/v1/endpoints/hk_t/stream") return new Response(new ReadableStream({ start(c) {
      c.enqueue(new TextEncoder().encode(`event: ready\ndata: {"name":"t","url":"u"}\n\nevent: request\ndata: ${JSON.stringify({ id: "r1", method: "POST", path: "/", headers: [], bodyBase64: "" })}\n\n`));
    } }), { headers: { "content-type": "text/event-stream" } });
    if (u.pathname === "/api/v1/endpoints/hk_cut/stream") { // cut after each request, as a deploy does
      cuts.push(u.search);
      return new Response(`event: request\ndata: ${JSON.stringify({ id: String(70 + cuts.length), method: "POST", path: "/", headers: [], bodyBase64: "" })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (u.pathname === "/api/v1/endpoints/hk_quiet/stream") { // cut before any request
      cuts.push(u.search);
      return new Response(`event: ready\ndata: {"name":"q","url":"u","lastId":"${cuts.length > 1 ? 99 : 40}"}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    if (u.pathname === "/api/v1/links") return Response.json({ data: [{ shortUrl: "s", destinationUrl: "d", clicks: 0, status: "live" }], nextCursor: null });
    return Response.json({ ok: true });
  },
});
afterAll(() => { srv.stop(true); rmSync(cfg, { recursive: true, force: true }); });
const cfg = mkdtempSync(join(tmpdir(), "vall-edges-"));
const env = { ...process.env, VALL_CONFIG_DIR: cfg, VALL_KEYRING: "0", VALL_API_KEY: "vk_test", VALL_FILES_URL: `http://localhost:${srv.port}`,
  VALL_TASKS_URL: `http://localhost:${srv.port}`, VALL_LINKS_URL: `http://localhost:${srv.port}`, VALL_ENV_URL: `http://localhost:${srv.port}`, VALL_ENV_CACHE_TTL: "0", VALL_PASS_URL: `http://localhost:${srv.port}` };
async function vall(args: string[], stdin?: string, bin = "src/main.ts") {
  const p = Bun.spawn(["bun", join(ROOT, bin), ...args], { env, cwd: cfg, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.exited]);
  return { out: new Uint8Array(out), text: new TextDecoder().decode(out), err, code };
}

test("--org is taken only before --: the child's own --org stays", () => {
  const before = process.env.VALL_ORG;
  expect(takeOrgFlag(["cron", "exec", "job", "--", "deploy", "--org", "acme"])).toEqual(["cron", "exec", "job", "--", "deploy", "--org", "acme"]);
  expect(takeOrgFlag(["tasks", "list", "--org=web", "--json"])).toEqual(["tasks", "list", "--json"]);
  expect(process.env.VALL_ORG).toBe("web");
  expect(takeOrgFlag(["tasks", "--org", "--json"])).toBeNull(); // not a handle
  if (before === undefined) delete process.env.VALL_ORG; else process.env.VALL_ORG = before;
});
test("a missing file or bad JSON file: one line on stderr, exit 1 (was a stack trace with source)", async () => {
  const r = await vall(["links", "import", "nope.csv"]);
  expect(r.code).toBe(1);
  expect(r.err.trim()).toBe("vall: ENOENT: no such file or directory, open 'nope.csv'");
  const a = await vall(["api", "tasks", "POST", "/tasks", "-d", "@nope.json"]);
  expect(a.code).toBe(1);
  expect(a.err.split("\n").filter(Boolean)).toHaveLength(1);
});
test("vall api: -X wins when the path comes first", async () => {
  seen.length = 0;
  expect((await vall(["api", "tasks", "-X", "DELETE", "/tasks/WEB-1"])).code).toBe(0);
  expect(seen).toEqual(["DELETE /api/v1/tasks/WEB-1"]);
});
test("files get without -o never replaces a file here (the uploader chose the name); pass reads every page of items (86-e)", async () => {
  await Bun.write(join(cfg, "a.bin"), "mine");
  const r = await vall(["files", "get", "7"]);
  expect(r.code).toBe(2); expect(r.err).toContain("a.bin exists here");
  expect(await Bun.file(join(cfg, "a.bin")).text()).toBe("mine");
  expect((await vall(["files", "get", "7", "-o", "a.bin"])).code).toBe(0); // said so: replaced
  const src = await Bun.file(join(ROOT, "src/apps/pass.ts")).text();
  expect(src.match(/all\("pass", "\/items"[^)]*\)/g)).toEqual(['all("pass", "/items", {}, Infinity)', 'all("pass", "/items", {}, Infinity)', 'all("pass", "/items", { bin: "1" }, Infinity)']);
});
test("hooks tail asks for what came in while it was reconnecting", async () => {
  for (const [ep, after] of [["hk_cut", "?after=71"], ["hk_quiet", "?after=40"]] as const) {
  cuts.length = 0;
  const p = Bun.spawn(["bun", join(ROOT, "src/main.ts"), "hooks", "tail", ep], { env: { ...env, VALL_HOOKS_URL: `http://localhost:${srv.port}` }, cwd: cfg, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 80 && cuts.length < 2; i++) await Bun.sleep(50);
  p.kill(); await p.exited;
  expect(cuts.slice(0, 2)).toEqual(["", after]);
  }
});
test("-o - writes the download to stdout and nothing else", async () => {
  const f = await vall(["files", "get", "7", "-o", "-"]);
  expect(f.code).toBe(0);
  expect([...f.out]).toEqual([1, 2, 3]);
  const a = await vall(["api", "files", "GET", "/api/files/7/download", "-o", "-"]);
  expect([...a.out]).toEqual([1, 2, 3]);
});
test("a download goes to disk piece by piece, gets its name when it is whole, and keeps the file's rights and link", async () => {
  const at = join(cfg, "big.bin"), link = join(cfg, "link.bin");
  writeFileSync(at, "before"); chmodSync(at, 0o600); symlinkSync(at, link);
  const cut = await vall(["files", "get", "8", "-o", at]);
  expect([cut.code === 0, readFileSync(at, "utf8"), readdirSync(cfg).filter((n) => n.endsWith(".part"))]).toEqual([false, "before", []]);
  const p = Bun.spawn(["bun", join(ROOT, "src/main.ts"), "files", "get", "9", "-o", link], { env, cwd: cfg, stdout: "ignore", stderr: "pipe" });
  let most = 0; // what it holds itself: resourceUsage().maxRSS starts at what this test process holds when it starts one
  for (let on = true; on; await Promise.race([p.exited.then(() => { on = false; }), Bun.sleep(5)])) try { most = Math.max(most, Number(readFileSync(`/proc/${p.pid}/status`, "utf8").match(/VmHWM:\s+(\d+)/)?.[1] ?? 0) / 1024); } catch { /* ended */ }
  expect([await p.exited, await new Response(p.stderr).text()]).toEqual([0, ""]);
  expect([statSync(at).size, statSync(at).mode & 0o777, lstatSync(link).isSymbolicLink()]).toEqual([BIG, 0o600, true]);
  if (process.platform === "linux") { expect(most).toBeGreaterThan(20); expect(most).toBeLessThan(170); } // MB; the whole file would be 200 more
  expect((await vall(["files", "get", "7", "-o", "/dev/null"])).code).toBe(0);
  expect((await vall(["files", "get", "9", "-o", "-"])).out.length).toBe(BIG);
}, 60_000);
test("files upload of a folder says so (was \"Can't reach files.vall.fyi: EISDIR\")", async () => {
  process.env.VALL_FILES_URL = env.VALL_FILES_URL; process.env.VALL_FILES_API_KEY = "vk_test";
  await expect(uploadFile(cfg)).rejects.toThrow(/isn't a file \(a folder/);
  await expect(uploadFile(join(cfg, "nope.txt"))).rejects.toThrow(/nope\.txt: no such file/);
});
test("links list --limit abc → usage error (was: no request, \"No links.\")", async () => {
  const r = await vall(["links", "list", "--limit", "abc"]);
  expect(r.code).toBe(2);
  expect((await vall(["links", "list", "--limit", "5"])).text).toContain("s");
});
test("vall mcp: unknown protocol version → ours; a last line without a newline is answered", async () => {
  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "1999-01-01" } });
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
  const r = await vall(["mcp"], `${init}\n${ping}`);
  const lines = r.text.trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.find((m) => m.id === 1)?.result.protocolVersion).toBe("2025-06-18");
  expect(lines.find((m) => m.id === 2)?.result).toEqual({});
  const ok = await vall(["mcp"], `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })}\n`);
  expect(JSON.parse(ok.text).result.protocolVersion).toBe("2025-03-26");
}, 20_000);
test("vall env run / vall-env run: --org after -- reaches the command", async () => {
  for (const bin of ["src/main.ts", "src/env-main.ts"]) {
    const args = bin === "src/main.ts" ? ["env", "run", "-p", "web", "--", "echo", "--org", "acme"] : ["run", "-p", "web", "--", "echo", "--org", "acme"];
    const r = await vall(args, undefined, bin);
    expect(r.text).toBe("--org acme\n");
  }
  expect((await vall(["--org"], undefined, "src/env-main.ts")).code).toBe(2);
});
test("review --timeout 30s → usage error (was NaN: waited forever)", async () => {
  expect((await vall(["review", "acme/shop", "1", "--timeout", "30s"])).code).toBe(2);
});
test("env set --generate 32x → usage error (was: no --generate, the value read from stdin)", async () => {
  expect((await vall(["env", "set", "-p", "web", "--generate", "32x", "TOKEN"], "")).code).toBe(2);
});
test("hooks listen --forward localhost:PORT/path (no scheme) reaches the local server", async () => {
  seen.length = 0;
  const p = Bun.spawn(["bun", join(ROOT, "src/main.ts"), "hooks", "listen", "hk_t", "--forward", `localhost:${srv.port}/webhooks`], { env: { ...env, VALL_HOOKS_URL: `http://localhost:${srv.port}` }, stdout: "pipe", stderr: "pipe" });
  for (let i = 0; i < 50 && !seen.includes("POST /webhooks"); i++) await Bun.sleep(100);
  p.kill();
  expect(seen).toContain("POST /webhooks");
  expect((await vall(["hooks", "listen", "hk_t", "--forward", "ftp://x"])).code).toBe(2);
});

test("output over 64 KB arrives whole when piped, also to a slow reader; a reader that stops early ends the command", async () => {
  const data = Array.from({ length: 3000 }, (_, i) => ({ key: `WEB-${i}`, status: "To do", priority: "none", title: "x".repeat(80) }));
  const srv = Bun.serve({ port: 0, fetch: () => Response.json({ data }) });
  const run = async (cmd: string) => { const p = Bun.spawn(["timeout", "20", "bash", "-c", `set -o pipefail; ${cmd}`], { env: { PATH: process.env.PATH!, HOME: "/nonexistent", VALL_CONFIG_DIR: "/nonexistent", VALL_TASKS_URL: `http://localhost:${srv.port}`, VALL_TASKS_API_KEY: "vk_test",
    V: `bun --env-file=/dev/null ${import.meta.dir}/../src/main.ts tasks list` }, stdout: "pipe", stderr: "pipe" }); const out = await new Response(p.stdout).text(); return { code: await p.exited, out }; };
  try {
    for (const reader of ["cat", "(sleep 1; cat)"]) { const r = await run(`$V --json | ${reader}`); expect(r.code).toBe(0); expect(JSON.parse(r.out).length, reader).toBe(3000); }
    expect((await run(`$V | (sleep 1; cat)`)).out.trim().split("\n").length).toBe(3001); // the table, many small writes
    const cut = await run(`$V --json | head -n 1`); expect(cut.out).toBe("[\n"); expect(cut.code).not.toBe(124); // 124: still waiting
  } finally { srv.stop(true); }
}, 60_000);
test("vall pass request/save --wait 2m: said at once, nothing asked for (it waited 600 seconds, or not at all)", async () => {
  const n = seen.length;
  for (const a of [["pass", "request", "7", "--reason", "x", "--wait", "2m"], ["pass", "save", "Shop", "--reason", "x", "--wait", "2m"]]) {
    const r = await vall(a); expect([r.code, r.err]).toEqual([2, expect.stringContaining("--wait takes a whole number.")]);
  }
  expect(seen.length).toBe(n);
}, 20_000);
