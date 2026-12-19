// vall files upload against a stub Files: big files go in parts, an interrupted upload resumes with only the missing parts
// (direct parts remembered in the config dir; parts through Files listed by the server).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listFiles, missing, partsOf, uploadFile } from "../src/apps/files";
import { readJson } from "../src/core/config";

const dir = mkdtempSync(join(tmpdir(), "vall-files-"));
let lists: URLSearchParams[] = [];
let direct = true, failPart = 0, puts: number[] = [], spool: Record<number, number> = {}, completed = 0, auth = "";
const json = (x: unknown, status = 200) => Response.json(x, { status });
const srv = Bun.serve({
  port: 0,
  async fetch(req) {
    const u = new URL(req.url), p = u.pathname;
    if (p.startsWith("/api/")) auth = req.headers.get("authorization") ?? "";
    const n = Number(p.split("/").pop());
    if (p === "/api/files" && req.method === "GET") { lists.push(u.searchParams); return json(u.searchParams.get("cursor") ? { data: [{ id: "4" }], nextCursor: null } : { data: [{ id: "5" }], nextCursor: "4" }); }
    if (p === "/api/files" && req.method === "POST") { const fd = await req.formData(); return json({ id: "1", name: (fd.get("file") as File).name, max: fd.get("max_downloads"), downloadUrl: "d", curl: "c" }, 201); }
    if (p === "/api/direct") return direct ? json({ id: "77", partSize: 10, parts: partsOf(25, 10).map((n) => ({ n, url: `${u.origin}/put/${n}` })) }, 201) : json({ error: "no direct" }, 501);
    if (p === "/api/direct/77/parts") { const b = await req.json() as { parts: number[] }; return json({ parts: b.parts.map((n) => ({ n, url: `${u.origin}/put/${n}` })) }); }
    if (p.startsWith("/put/")) { if (n === failPart) return new Response("x", { status: 500 }); puts.push(n); await req.arrayBuffer(); return new Response(null, { status: 200 }); }
    if (p === "/api/direct/77/complete" || p === "/api/uploads/9/complete") { completed++; return json({ id: "2", downloadUrl: "d", curl: "c" }); }
    if (p === "/api/uploads" && req.method === "POST") return json({ id: "9" }, 201);
    if (p === "/api/uploads/9" && req.method === "GET") return json({ id: "9", parts: Object.entries(spool).map(([n, size]) => ({ n: Number(n), size })) });
    if (p.startsWith("/api/uploads/9/") && req.method === "PUT") { if (n === failPart) return new Response("x", { status: 500 }); puts.push(n); spool[n] = (await req.arrayBuffer()).byteLength; return json({ ok: true }); }
    return new Response("nope", { status: 404 });
  },
});
process.env.VALL_FILES_URL = `http://localhost:${srv.port}`;
process.env.VALL_FILES_API_KEY = "vk_test";
process.env.VALL_CONFIG_DIR = dir;
process.env.VALL_FILES_RETRY_MS = "1";
afterAll(() => srv.stop(true));
beforeEach(() => { puts = []; completed = 0; failPart = 0; });
const file = join(dir, "big.bin");
writeFileSync(file, Buffer.alloc(25, 7));

test("parts: count and what's missing", () => {
  expect(partsOf(25, 10)).toEqual([1, 2, 3]);
  expect(partsOf(0, 10)).toEqual([1]);
  expect(missing(25, 10, [3, 1])).toEqual([2]);
});

test("small file: one multipart request with the options", async () => {
  const r = await uploadFile(file, { max: "3", small: 100 });
  expect(r).toMatchObject({ id: "1", name: "big.bin", max: "3" });
  expect(auth).toBe("Bearer vk_test");
});

test("direct parts: a failing part stops the upload; the next run sends only what's missing", async () => {
  failPart = 2;
  await expect(uploadFile(file, { small: 10 })).rejects.toThrow(/run the same command again/i);
  const saved = Object.values(readJson<Record<string, { done: number[] }>>("files-uploads.json", {}));
  expect(saved.length).toBe(1);
  expect(saved[0]!.done.sort()).toEqual([1, 3]);
  expect(completed).toBe(0);
  puts = []; failPart = 0;
  expect(await uploadFile(file, { small: 10 })).toMatchObject({ id: "2" });
  expect(puts).toEqual([2]);
  expect(completed).toBe(1);
  expect(readJson("files-uploads.json", {})).toEqual({});
});

test("no direct upload (501): parts through Files; resume asks the server what arrived", async () => {
  direct = false; failPart = 3;
  await expect(uploadFile(file, { small: 10, chunk: 10 })).rejects.toThrow(/part 3 failed/);
  expect(Object.keys(spool).sort()).toEqual(["1", "2"]);
  puts = []; failPart = 0;
  expect(await uploadFile(file, { small: 10, chunk: 10 })).toMatchObject({ id: "2" });
  expect(puts).toEqual([3]);
  expect(completed).toBe(1);
});

test("ls --folder: sends folder, refuses an empty one, --all follows the cursor", async () => {
  lists = [];
  expect((await listFiles({ folder: "123" })).map((f) => f.id)).toEqual(["5"]);
  expect(lists[0]!.get("folder")).toBe("123");
  expect((await listFiles({ folder: "root", all: true })).map((f) => f.id)).toEqual(["5", "4"]);
  expect(lists.slice(1).map((q) => [q.get("folder"), q.get("cursor")])).toEqual([["root", null], ["root", "4"]]);
  for (const bad of ["", "undefined", "../x"]) await expect(listFiles({ folder: bad })).rejects.toThrow("--folder takes a folder id or root.");
  expect(lists.length).toBe(3);
  await listFiles({});
  expect(lists[3]!.has("folder")).toBe(false);
});
