// What a command changes besides what was asked: nothing. Pass keeps the earlier password, Env a config a config, a flag its rollout.
// The real program against stand-ins; the vault is a real one, sealed here.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as C from "../src/apps/pass/crypto";

const T = mkdtempSync(join(tmpdir(), "vall-back-")), sent: { m: string; p: string; body: any }[] = [], PW = "correct horse battery";
let keyset: any, key: CryptoKey, sk = "", vaults: any, item: any, pwRules: any = null;
const srv = Bun.serve({ port: 0, async fetch(q): Promise<Response> {
  const p = new URL(q.url).pathname.replace("/api/v1", ""), body = q.method === "GET" ? null : await q.json().catch(() => null);
  if (q.method !== "GET") sent.push({ m: q.method, p, body });
  if (p === "/me") return Response.json({ user: "1", keyset, policy: { pwRules } });
  if (p === "/vaults") return Response.json({ data: vaults });
  if (p === "/groups") return Response.json({ data: [] });
  if (p === "/items") return Response.json({ data: [item] });
  if (p === "/items/7") { item = { ...item, revision: item.revision + 1, data: body.data }; return Response.json({ id: "7" }); }
  if (p.endsWith("/flags/f")) return Response.json({ key: "f", type: "string" });
  if (p.endsWith("/flags/n")) return Response.json({ key: "n", type: "number" });
  if (p.endsWith("/import")) return Response.json({ imported: 1 });
  return Response.json({ enabled: false, rollout: 40, value: body?.value, version: 2, id: "1", name: "r" });
} });
beforeAll(async () => {
  const k = await C.createKeyset(PW), raw = C.newVaultKey(); keyset = k.keyset; sk = k.secretKey; key = await C.vaultKey(raw);
  vaults = [{ id: "5", kind: "shared", role: "owner", key_version: 1, member_key_version: 1, group_id: null, name: await C.sealJson(key, { name: "Work" }, C.nameAad("5")), wrapped_key: await C.sealTo(keyset.public_key, raw, C.vaultKeyAad("5", 1, keyset.public_key)) }];
  item = { id: "7", vault_id: "5", revision: 1, key_version: 1, data: await C.sealJson(key, { type: "login", name: "GitHub", password: "first", files: [{ id: "9" }], passkeys: [{ key: "k" }] }, C.itemAad("7", "5", 1)) };
}, 30_000);
afterAll(() => { srv.stop(true); rmSync(T, { recursive: true, force: true }); });
const vall = async (...args: string[]) => {
  const p = Bun.spawn(["bun", "--env-file=/dev/null", join(import.meta.dir, "../src/main.ts"), ...args], { cwd: T, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: T, VALL_CONFIG_DIR: `${T}/cfg`, VALL_KEYRING: "0", VALL_API_KEY: "vk_test", VALL_PASS_MASTER_PASSWORD: PW, VALL_PASS_SECRET_KEY: sk, ...Object.fromEntries(["PASS", "ENV", "FLAGS", "ACCOUNTS", "PILOT"].map((a) => [`VALL_${a}_URL`, srv.url.origin])) } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); return { out, err, code };
};
const now = () => C.openJson(key, item.data, C.itemAad("7", "5", item.revision)) as Promise<any>, last = () => sent.at(-1)!.body;

test("pass edit keeps the password an item had before, like Pass in the browser, and its files and passkeys", async () => {
  expect((await vall("pass", "edit", "Work/GitHub", "--set", "password=second")).code).toBe(0);
  expect((await vall("pass", "edit", "Work/GitHub", "--set", "username=ann")).code).toBe(0);
  expect((await vall("pass", "edit", "Work/GitHub", "--generate")).code).toBe(0);
  const d = await now(); expect(d.history.map((x: any) => x.password)).toEqual(["second", "first"]); expect(Date.parse(d.history[0].at)).toBeGreaterThan(Date.now() - 60_000);
  expect(d).toMatchObject({ username: "ann", files: [{ id: "9" }], passkeys: [{ key: "k" }] });
  const n = sent.length; for (const x of ["history=", "passkeys=x", "files="]) expect((await vall("pass", "edit", "Work/GitHub", "--set", x)).code).toBe(1);
  pwRules = { min: 20, classes: null }; expect((await vall("pass", "edit", "Work/GitHub", "--set", "password=short")).code).toBe(1); expect(sent.length).toBe(n); // the organization's rules count here too
}, 60_000);
test("env set and import: a kind that isn't said isn't sent, so a config stays one", async () => {
  await vall("env", "set", "-p", "w", "PORT=1"); expect(last()).toEqual({ value: "1" });
  await vall("env", "set", "-p", "w", "PORT=1", "--config"); expect(last()).toEqual({ value: "1", secret: false });
  await vall("env", "set", "-p", "w", "PORT=1", "--secret"); expect(last()).toEqual({ value: "1", secret: true });
  writeFileSync(`${T}/.env`, "PORT=1\n"); await vall("env", "import", "-p", "w", ".env"); expect(last()).toEqual({ dotenv: "PORT=1\n" });
  await vall("env", "personal", "set", "-p", "w", "PORT=1"); expect(last()).toEqual({ value: "1" });
  const n = sent.length; expect([(await vall("env", "set", "-p", "w", "--generate", "", "TOKEN")).code, (await vall("env", "set", "-p", "w", "A=1", "--secret", "--config")).code, sent.length]).toEqual([2, 2, n]);
}, 60_000);
test("flags set: an empty number is refused, not 0; --value on is the value of a string flag", async () => {
  const n = sent.length; for (const a of [["n", "--rollout", ""], ["n", ""]]) expect((await vall("flags", "set", "-p", "w", ...a)).code).toBe(2); expect(sent.length).toBe(n);
  await vall("flags", "set", "-p", "w", "f", "--value", "on"); expect(last()).toEqual({ value: "on" });
  await vall("flags", "set", "-p", "w", "f", "on", "--rollout", "0"); expect(last()).toEqual({ enabled: true, rollout: 0 });
}, 60_000);
test("ci add --ttl 10m is a usage error, not the default time", async () => {
  const n = sent.length; expect((await vall("ci", "add", "--name", "r", "--ttl", "10m")).code).toBe(2); expect(sent.length).toBe(n);
}, 60_000);
