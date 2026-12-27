// vall api: bytes in, bytes out; every -q is sent; a listed operation is called the way it is listed (AGENTS-2656).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, ".."), dir = mkdtempSync(join(tmpdir(), "vall-api-"));
const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0xff, 0xfe, 0x0d, 0x0a, 0x80, 0xc3]); // not UTF-8, a zero, a CR LF
type Got = { method: string; path: string; search: string; type: string | null; auth: string | null; body: number[] };
let got: Got[] = [];
const seen = async (req: Request) => { const u = new URL(req.url); got.push({ method: req.method, path: u.pathname, search: u.search, type: req.headers.get("content-type"), auth: req.headers.get("authorization"), body: [...await req.bytes()] }); return u.pathname; };
const other = Bun.serve({ port: 0, fetch: async (req) => { await seen(req); return new Response(BYTES, { headers: { "content-type": "image/png" } }); } });
const OPS = ["/api/v1/things", "/api/v1/things/{id}", "/things", "/", "/{name}", "/f/{id}", "/api/v2/x", "/openapi.json"];
const srv = Bun.serve({ port: 0, fetch: async (req) => {
  const p = await seen(req);
  if (p === "/openapi.json") return Response.json({ info: { title: "Demo" }, paths: Object.fromEntries(OPS.map((x) => [x, { get: { summary: "s" } }])) });
  if (p === "/api/v1/png") return new Response(BYTES, { headers: { "content-type": "image/png" } });
  if (p === "/api/v1/csv") return new Response("a;b\r\n1;2", { headers: { "content-type": "text/csv" } });
  if (p === "/api/v1/latin") return new Response(new Uint8Array([0x7a, 0xfc]), { headers: { "content-type": "text/plain" } });
  if (p === "/api/v1/compact") return new Response('{"a":1}', { headers: { "content-type": "application/json" } });
  if (p === "/f/1") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${other.port}/signed?x=1` } });
  if (p === "/api/v1/away") return new Response(null, { status: 302, headers: { location: "/auth/login" } });
  return Response.json({ ok: true });
} });
const BASE = `http://localhost:${srv.port}`;
afterAll(() => { srv.stop(true); other.stop(true); rmSync(dir, { recursive: true, force: true }); });
beforeEach(() => { got = []; });
async function vall(args: string[], stdin?: Uint8Array | string) {
  const p = Bun.spawn([process.execPath, "--env-file=/dev/null", join(ROOT, "src/main.ts"), "api", ...args], { cwd: dir, stdin: stdin === undefined ? "ignore" : new Blob([stdin as BlobPart]), stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: dir, VALL_CONFIG_DIR: dir, VALL_KEYRING: "0", VALL_DEMO_URL: BASE, VALL_DEMO_API_KEY: "vk_test" } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).text(), p.exited]);
  return { out, text: new TextDecoder().decode(out), err, code };
}
const put = (name: string, data: Uint8Array | string) => { writeFileSync(join(dir, name), data); return `@${name}`; };

test("a file or stdin arrives byte for byte, with the type of the file", async () => {
  const big = new Uint8Array(3 << 20).map((_, i) => i * 7);
  for (const [args, stdin, body, type] of [
    [[put("a.png", BYTES)], undefined, BYTES, "image/png"], [["-"], BYTES, BYTES, "application/octet-stream"], [["@-"], BYTES, BYTES, "application/octet-stream"],
    [[put("noname", BYTES)], undefined, BYTES, "application/octet-stream"], [[put("big.bin", big)], undefined, big, "application/octet-stream"],
    [[put("t.txt", '{"a":1}\r\n')], undefined, Buffer.from('{"a":1}\r\n'), "text/plain"], [[put("empty.bin", "")], undefined, new Uint8Array(), "application/octet-stream"],
    [[put("b.json", '{"a":"ž"}\n')], undefined, Buffer.from('{"a":"ž"}\n'), "application/json"], [["-"], '{"a":1}', Buffer.from('{"a":1}'), "application/json"], [[put("body", "[1]")], undefined, Buffer.from("[1]"), "application/json"],
    [['{"a":1}'], undefined, Buffer.from('{"a":1}'), "application/json"], [["@a.png", "-H", "content-type: x/y"], undefined, BYTES, "x/y"],
  ] as [string[], Uint8Array | string | undefined, Uint8Array, string][]) {
    got = []; const r = await vall(["demo", "PUT", "/x", "-d", ...args], stdin);
    expect([args[0], r.code, got[0]?.type, Buffer.compare(Buffer.from(got[0]?.body ?? []), Buffer.from(body))]).toEqual([args[0], 0, type, 0]);
  }
}, 60_000);
test("a file that isn't there, or a folder, sends nothing", async () => {
  for (const d of ["@nope.png", "@."]) { const r = await vall(["demo", "PUT", "/x", "-d", d]); expect([r.code, r.err.includes("reach")]).toEqual([1, false]); }
  expect(got).toEqual([]);
});
test("an answer that isn't JSON is printed byte for byte, with --raw JSON too", async () => {
  for (const flag of [[], ["--raw"]]) for (const [p, want] of [["/png", BYTES], ["/csv", Buffer.from("a;b\r\n1;2")], ["/latin", new Uint8Array([0x7a, 0xfc])]] as const) expect([p, flag, [...(await vall(["demo", "GET", p, ...flag])).out]]).toEqual([p, flag, [...want]]);
  expect((await vall(["demo", "GET", "/compact", "--raw"])).text).toBe('{"a":1}');
  expect((await vall(["demo", "GET", "/compact"])).text).toBe('{\n  "a": 1\n}\n');
}, 30_000);
test("the same -q twice is sent twice", async () => {
  await vall(["demo", "GET", "/things?label=old&x=1", "-q", "label=one", "-q", "label=two & three", "-q", "status=", "-q", "a=b=c"]);
  expect(new URLSearchParams(got[0]!.search).getAll("label")).toEqual(["one", "two & three"]); expect(Object.fromEntries(new URLSearchParams(got[0]!.search))).toEqual({ x: "1", label: "two & three", a: "b=c" });
});
test("each listed operation reaches its own route when it is called as listed", async () => {
  const list = JSON.parse((await vall(["demo", "--json"])).text) as { method: string; path: string }[];
  expect(list.map((o) => o.path)).toEqual(["/things", "/things/{id}", `${BASE}/things`, `${BASE}/`, `${BASE}/{name}`, `${BASE}/f/{id}`, "/api/v2/x", "/openapi.json"]);
  got = []; for (const o of list) await vall(["demo", o.method, o.path.replace(/\{\w+\}/g, "5")]);
  expect(got.map((g) => g.path)).toEqual(OPS.map((x) => x.replace(/\{\w+\}/g, "5"))); expect(got.every((g) => g.auth === "Bearer vk_test")).toBe(true);
}, 30_000);
test("the key goes to the app only: not to another address, nor along with a signed link", async () => {
  const no = await vall(["demo", "GET", `http://127.0.0.1:${other.port}/x`]); expect([no.code, got.length]).toEqual([2, 0]); expect(no.err).toContain("isn't demo");
  const r = await vall(["demo", "GET", `${BASE}/f/1`]); expect([r.code, [...r.out]]).toEqual([0, [...BYTES]]);
  expect(got.map((g) => [g.path + g.search, g.auth])).toEqual([["/f/1", "Bearer vk_test"], ["/signed?x=1", null]]);
  got = []; const s = await vall(["demo", "GET", `${BASE}/f/1`, "-i"]); expect(s.text).toContain("location: http://127.0.0.1"); expect(got.length).toBe(1); // asked for the answer itself
  got = []; const w = await vall(["demo", "GET", "/away"]); expect([w.code, got.length, w.err]).toEqual([1, 1, "HTTP 302: /auth/login\n"]); // a page to sign in on is no file
}, 30_000);
