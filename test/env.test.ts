// vall-env against a stand-in Env API (no network): offline cache, set from stdin, export formats and -o, vall-keys messages.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const T = `${import.meta.dir}/.tmp-envtest-${process.pid}`;
rmSync(T, { recursive: true, force: true }); mkdirSync(`${T}/repo/.git`, { recursive: true });
let mode: "ok" | "503" | "403" = "ok", noCache = false, extra: Record<string, string> = {}, watched: { version: number; broken: boolean; value: string } | null = null;
const uses: (string | null)[] = [];
const puts: { path: string; body: any }[] = [];
let srv = Bun.serve({ port: 0, fetch: route });
let URL_ = `http://127.0.0.1:${srv.port}`;
async function route(req: Request) {
  const u = new URL(req.url), j = (x: unknown, s = 200) => Response.json(x, { status: s });
  if (mode === "503") return new Response("down", { status: 503 });
  if (mode === "403") return j({ error: "forbidden: revoked" }, 403);
  if (u.pathname === "/api/v1/projects") return j([{ slug: "vall-keys", name: "vAll provider keys", system: true }, { slug: "p", name: "P" }]);
  if (u.pathname === "/api/v1/projects/p/envs/dev/vars" && u.searchParams.get("values")) uses.push(u.searchParams.get("use"));
  if (u.pathname === "/api/v1/projects/p/envs/dev/vars" && watched) return watched.broken && u.searchParams.get("values") ? new Response("down", { status: 502 }) : j([{ key: "A", secret: true, value: u.searchParams.get("values") ? watched.value : undefined, version: watched.version }]);
  if (u.pathname === "/api/v1/projects/p/envs/dev/vars" && Object.keys(extra).length) return j(Object.entries(extra).map(([key, value]) => ({ key, secret: true, value, version: 1 })));
  if (u.pathname === "/api/v1/projects/p/envs/dev/vars" && noCache) return Response.json([{ key: "A", secret: true, value: "it's 1", version: 1 }], { headers: { "x-vall-env-cache": "off" } });
  if (u.pathname === "/api/v1/projects/p/envs/dev/vars") return j([{ key: "A", secret: true, value: u.searchParams.get("values") ? "it's 1" : undefined, version: 1 }, { key: "B", secret: false, value: "x\"y", version: 2 }]);
  if (u.pathname === "/api/v1/projects/p/envs/dev/validate") return j({ ok: false, required: ["A", "C"], missing: ["C"] });
  if (u.pathname.startsWith("/api/v1/projects/p/envs/live/vars/")) return j({ key: "K", pending: true, request: "77", ...(req.method === "DELETE" ? { deleted: false } : {}) }, 202); // needs approval
  if (u.pathname.endsWith("/import")) { puts.push({ path: u.pathname, body: await req.json() }); return j({ imported: 1 }); }
  if (req.method === "PUT") { puts.push({ path: u.pathname, body: await req.json() }); return j({ version: 3 }); }
  return j({ error: "not found" }, 404);
}
const env = { ...process.env, HOME: T, VALL_CONFIG_DIR: `${T}/cfg`, VALL_ENV_CACHE_DIR: `${T}/cache`, VALL_ENV_API_KEY: "vk_live_test", VALL_API_KEY: "", VALL_ENV_PROJECT: "p", VALL_ENV_ENV: "dev", VALL_KEYRING: "0" };
async function venv(args: string[], o: { stdin?: string | Uint8Array<ArrayBuffer>; extra?: Record<string, string>; cwd?: string } = {}) {
  const p = Bun.spawn(["bun", `${import.meta.dir}/../src/env-main.ts`, ...args], { cwd: o.cwd ?? T, env: { ...env, VALL_ENV_URL: URL_, ...o.extra }, stdin: o.stdin !== undefined ? new Blob([o.stdin]) : "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
const echoA = ["run", "--", "sh", "-c", "printf %s \"$A\""];
afterAll(() => { srv.stop(true); rmSync(T, { recursive: true, force: true }); });

test("offline cache: written after a fetch, used on 5xx and when unreachable, wiped on 403, off with TTL 0", async () => {
  let r = await venv(echoA);
  expect(r.code).toBe(0); expect(r.out).toBe("it's 1");
  const files = readdirSync(`${T}/cache`);
  expect(files.length).toBe(1);
  expect(readFileSync(`${T}/cache/${files[0]}`).includes(Buffer.from("it's 1"))).toBe(false); // encrypted
  mode = "503";
  r = await venv(echoA);
  expect(r.code).toBe(0); expect(r.out).toBe("it's 1"); expect(r.err).toContain("using cached values");
  expect((await venv(["--no-cache", ...echoA])).code).not.toBe(0);
  expect((await venv(echoA, { extra: { VALL_ENV_API_KEY: "vk_live_other" } })).code).not.toBe(0); // another key can't open it
  mode = "ok"; srv.stop(true); // unreachable
  r = await venv(echoA);
  expect(r.code).toBe(0); expect(r.out).toBe("it's 1"); expect(r.err).toMatch(/Can't reach.*using cached values/);
  expect((await venv(echoA, { extra: { VALL_ENV_CACHE_TTL: "0" } })).code).not.toBe(0);
  srv = Bun.serve({ port: 0, fetch: route }); URL_ = `http://127.0.0.1:${srv.port}`;
  r = await venv(echoA); // new URL: its own cache file
  mode = "403";
  expect((await venv(echoA)).code).toBe(4);
  mode = "ok"; srv.stop(true);
  r = await venv(echoA);
  expect(r.code).not.toBe(0); // wiped on 403: nothing to fall back to
  srv = Bun.serve({ port: 0, fetch: route }); URL_ = `http://127.0.0.1:${srv.port}`;
}, 30_000);

test("set KEY reads the value from stdin (one trailing newline dropped); bare KEY with others is refused", async () => {
  expect((await venv(["set", "S"], { stdin: "s3 cr=et\n" })).code).toBe(0);
  expect(puts.at(-1)).toEqual({ path: "/api/v1/projects/p/envs/dev/vars/S", body: { value: "s3 cr=et" } });
  expect((await venv(["set", "S", "T=1"])).code).toBe(2);
  // --json: the API's answer instead of a sentence (83a)
  const one = await venv(["set", "S=1", "--json"]), two = await venv(["set", "S=1", "T=2", "--json"]);
  expect([JSON.parse(one.out), JSON.parse(two.out)]).toEqual([{ version: 3 }, [{ version: 3 }, { version: 3 }]]);
});

test("an environment that needs approval: set and unset say the change waits, not that it's done (86-e)", async () => {
  for (const cmd of [["set", "K=1"], ["set", "--dynamic", "tasks", "K"], ["unset", "K"]]) {
    const r = await venv([...cmd, "-e", "live"]);
    expect(r.out).toBe(""); expect(r.err).toContain("K: waiting for approval (request 77)");
  }
  expect(JSON.parse((await venv(["unset", "K", "-e", "live", "--json"])).out)).toEqual({ deleted: [], pending: ["K"] });
});

test("export: dotenv, shell, json, example; -o writes 0600, refuses to replace, adds to .gitignore", async () => {
  expect((await venv(["export"])).out).toBe(`A="it's 1"\nB='x"y'\n`);
  const sh = (await venv(["export", "-f", "shell"])).out;
  expect(sh).toBe(`export A='it'\\''s 1'\nexport B='x"y'\n`);
  const p = Bun.spawnSync(["sh", "-c", `${sh}\nprintf '%s|%s' "$A" "$B"`]);
  expect(p.stdout.toString()).toBe(`it's 1|x"y`);
  expect(JSON.parse((await venv(["export", "--format=json"])).out)).toEqual({ A: "it's 1", B: 'x"y' });
  expect((await venv(["export", "-f", "example"])).out).toBe("A=\nB=\nC=\n");
  expect((await venv(["export", "-f", "yaml"])).out).toBe(`A: "it's 1"\nB: "x\\"y"\n`);
  expect((await venv(["export", "-f", "docker"])).out).toBe(`A=it's 1\nB=x"y\n`);
  let r = await venv(["export", "-o", "sub/.env.local"], { cwd: `${T}/repo` });
  expect(r.code).not.toBe(0); // no sub/ dir
  mkdirSync(`${T}/repo/sub`);
  r = await venv(["export", "-o", "sub/.env.local"], { cwd: `${T}/repo` });
  expect(r.code).toBe(0);
  expect(readFileSync(`${T}/repo/.gitignore`, "utf8")).toBe("/sub/.env.local\n");
  expect((Bun.spawnSync(["stat", "-c", "%a", `${T}/repo/sub/.env.local`]).stdout.toString().trim())).toBe("600");
  expect((await venv(["export", "-o", "sub/.env.local"], { cwd: `${T}/repo` })).code).toBe(2);
  expect((await venv(["export", "-o", "sub/.env.local", "--force"], { cwd: `${T}/repo` })).code).toBe(0);
  Bun.spawnSync(["chmod", "644", `${T}/repo/sub/.env.local`]); // a file that was readable by everyone doesn't stay so
  await venv(["export", "-o", "sub/.env.local", "--force"], { cwd: `${T}/repo` });
  expect((Bun.spawnSync(["stat", "-c", "%a", `${T}/repo/sub/.env.local`]).stdout.toString().trim())).toBe("600");
  expect(readFileSync(`${T}/repo/.gitignore`, "utf8")).toBe("/sub/.env.local\n"); // once
});

test("export: a $ or a backtick arrives as it is, also with source .env", async () => {
  const got = async (v: string) => { extra = { V: v }; try { const f = (await venv(["export"])).out; writeFileSync(`${T}/dollar.env`, f);
    return Bun.spawnSync(["bash", "-c", `. ${T}/dollar.env; printf '%s' "$V"`], { env: { word: "WRONG" } }).stdout.toString(); } finally { extra = {}; } };
  for (const v of ["pa$word", "$(echo ran)", "`echo ran`", "it's $word `x`", "a\nb $word", 'q"$word"\\n', "back\\slash"]) expect([v, await got(v)]).toEqual([v, v]);
});

test("export: JSON, quotes, backslashes and a key file are read back as they were by bash, the dotenv package and Node", async () => {
  extra = { JSON_KEY: '{"type":"x","private_key":"-----BEGIN KEY-----\\nabc=\\n-----END KEY-----\\n","n":[1, 2]}', PRETTY: '{\n  "a": "b\\n"\n}', QUOTE: 'say "hi" # no comment', PATH_WIN: "C:\\new\\table", RE: "^\\d+\\.\\w$", DOLLAR: "a$HOME\\n", PLAIN: "two  words ", PEM: "-----BEGIN KEY-----\nabc=\n-----END KEY-----\n" };
  const want = extra, f = `${T}/real.env`;
  try { writeFileSync(f, (await venv(["export"])).out); } finally { extra = {}; }
  const sh = Bun.spawnSync(["bash", "-c", `set -a; . ${f}; ${Object.keys(want).map((k) => `printf '%s\\0' "$${k}"`).join("; ")}`], { env: { PATH: process.env.PATH! } }).stdout.toString().split("\0").slice(0, -1);
  expect(Object.fromEntries(Object.keys(want).map((k, i) => [k, sh[i]!]))).toEqual(want);
  // the npm package dotenv, its parse() word for word (v17, lib/main.js)
  const LINE = /^\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?$/mg, dot: Record<string, string> = {};
  for (let m, src = readFileSync(f, "utf8").replace(/\r\n?/mg, "\n"); (m = LINE.exec(src)) != null;) { let v = (m[2] || "").trim(); const q = v[0]; v = v.replace(/^(['"`])([\s\S]*)\1$/mg, "$2"); if (q === '"') v = v.replace(/\\n/g, "\n").replace(/\\r/g, "\r"); dot[m[1]!] = v; }
  expect(dot).toEqual(want);
  const node = Bun.which("node"); // node --env-file, where there is a Node
  if (node) expect(JSON.parse(Bun.spawnSync([node, "-e", `console.log(JSON.stringify(require("util").parseEnv(require("fs").readFileSync(${JSON.stringify(f)}, "utf8"))))`]).stdout.toString())).toEqual(want);
});

test("set KEY and personal set KEY with an empty stdin store nothing; KEY= stores an empty value", async () => {
  const n = puts.length;
  for (const c of [["set", "E"], ["personal", "set", "E"]]) { const r = await venv(c, { stdin: "\n" }); expect(r.code).toBe(1); expect(r.err).toContain("nothing was stored"); }
  expect(puts.length).toBe(n);
  expect((await venv(["set", "E="])).code).toBe(0); expect(puts.at(-1)!.body.value).toBe("");
});

test("run --watch: with Env answering errors, the change isn't taken for seen with values from the copy", async () => {
  // the first read fills the encrypted copy; then the version changes while /vars with values answers 502, then it is back
  const out = `${T}/watched`; watched = { version: 1, broken: false, value: "old" };
  const run = Bun.spawn(["bun", `${import.meta.dir}/../src/env-main.ts`, "run", "--watch", "--interval", "5", "--", "sh", "-c", `echo "$A" >> ${out}; sleep 60`], { cwd: T, env: { ...env, VALL_ENV_URL: URL_ }, stdout: "ignore", stderr: "ignore" });
  const lines = () => existsSync(out) ? readFileSync(out, "utf8").trim().split("\n") : [];
  try {
    for (let i = 0; i < 60 && !lines()[0]; i++) await Bun.sleep(250);
    await Bun.sleep(800); watched = { version: 2, broken: true, value: "new" };
    await Bun.sleep(6_000); expect(lines()).toEqual(["old"]); watched.broken = false;
    for (let i = 0; i < 40 && lines().length < 2; i++) await Bun.sleep(250);
    expect(lines()).toEqual(["old", "new"]);
  } finally { run.kill(); await run.exited; watched = null; }
}, 40_000);

test("ls -v, validate exit code, init, projects marks vall-keys, managed commands explain themselves", async () => {
  expect((await venv(["ls", "-v"])).out).toMatch(/^A\s+secret\s+v1\s+it's 1$/m);
  const v = await venv(["validate"]);
  expect(v.code).toBe(1); expect(v.err).toContain("lacks 1 required key: C");
  expect((await venv(["init", "-p", "p", "-e", "staging"], { cwd: `${T}/repo` })).code).toBe(0);
  expect(JSON.parse(readFileSync(`${T}/repo/.vall-env.json`, "utf8"))).toEqual({ project: "p", env: "staging" });
  expect((await venv(["init", "-p", "p"], { cwd: `${T}/repo` })).code).toBe(2);
  expect((await venv(["projects"])).out).toMatch(/^vall-keys\s+vAll provider keys\s+system \(managed by vAll\)$/m);
  const n = puts.length;
  const i = await venv(["import", "-p", "vall-keys", "-e", "frame", "-"], { stdin: "X=1\n" });
  expect(i.code).toBe(4); expect(i.err).toContain("vall-keys is managed by vAll"); expect(i.err).toContain("Settings → Providers");
  expect(puts.length).toBe(n);
  expect(existsSync(`${T}/cfg/config.json`)).toBe(false);
});

test("import and set never store a damaged value: UTF-16 is read, other encodings are refused", async () => {
  const line = "PASS=Gr\u00fc\u00dfe\n", n = puts.length;
  writeFileSync(`${T}/u16.env`, Buffer.from("\ufeff" + line, "utf16le")); writeFileSync(`${T}/bom.env`, "\ufeff" + line); writeFileSync(`${T}/latin.env`, Buffer.from(line, "latin1"));
  for (const f of ["u16.env", "bom.env"]) { expect((await venv(["import", f])).code).toBe(0); expect(puts.at(-1)!.body.dotenv).toBe(line); }
  const bad = await venv(["import", "latin.env"]), piped = await venv(["set", "PASS"], { stdin: new Uint8Array(Buffer.from("Gr\xfc\xdfe", "latin1")) });
  expect(bad.code).toBe(1); expect(bad.err).toContain("isn't UTF-8"); expect(piped.code).toBe(1); expect(piped.err).toContain("isn't UTF-8");
  expect(puts.length).toBe(n + 2);
});

test("policies: run/export/ls -v say what values are for; x-vall-env-cache: off keeps (and leaves) no offline copy", async () => {
  uses.length = 0;
  await venv(echoA); await venv(["export"]); await venv(["ls", "-v"]);
  expect(uses).toEqual(["run", "export", "show"]);
  rmSync(`${T}/cache`, { recursive: true, force: true });
  expect((await venv(echoA)).code).toBe(0);
  expect(readdirSync(`${T}/cache`).length).toBe(1);
  noCache = true;
  const r = await venv(echoA);
  expect(r.code).toBe(0); expect(r.out).toBe("it's 1");
  expect(readdirSync(`${T}/cache`).length).toBe(0); // the old copy is gone too
  noCache = false; mode = "503";
  expect((await venv(echoA)).code).not.toBe(0); // nothing to fall back to
  mode = "ok";
}, 30_000);
