import { expect, test } from "bun:test";
import { parse } from "../src/core/args";
import { apiPath } from "../src/core/http";
import * as C from "../src/apps/pass/crypto";
import { main } from "../src/main";

test("args: positionals, values, switches, repeats, aliases, rest", () => {
  const p = parse(["get", "-p", "web", "--env=prod", "--json", "-q", "a=1", "-q", "b=2", "KEY", "--", "npm", "--x"], { multi: ["query"], alias: { p: "project", q: "query" } });
  expect(p._).toEqual(["get", "KEY"]);
  expect(p.f).toEqual({ project: "web", env: "prod", json: true });
  expect(p.multi.query).toEqual(["a=1", "b=2"]);
  expect(p.rest).toEqual(["npm", "--x"]);
  expect(() => parse(["--project"])).toThrow("needs a value");
});
test("api paths: relative to /api/v1 unless already absolute API/well-known", () => {
  expect(apiPath("/tasks")).toBe("/api/v1/tasks");
  expect(apiPath("tasks/1")).toBe("/api/v1/tasks/1");
  expect(apiPath("/api/v1/tasks")).toBe("/api/v1/tasks");
  expect(apiPath("/openapi.json")).toBe("/openapi.json");
  expect(apiPath("/.well-known/vall.json")).toBe("/.well-known/vall.json");
});
test("pass crypto copy: keyset unlock + sealed vault key + item round trip", async () => {
  const { keyset } = await C.createKeyset("correct horse battery staple") as any;
  const priv = await C.unlock(keyset, { pw: "correct horse battery staple" });
  const raw = C.newVaultKey();
  const sealed = await C.sealTo(keyset.public_key, raw, C.vaultKeyAad("1", 1, keyset.public_key));
  const key = await C.vaultKey(await C.unsealRaw(priv, keyset.public_key, sealed, C.vaultKeyAad("1", 1, keyset.public_key)));
  const box = await C.sealJson(key, { name: "GitHub", password: "p" }, C.itemAad("9", "1"));
  expect(await C.openJson(key, box, C.itemAad("9", "1"))).toEqual({ name: "GitHub", password: "p" });
  await expect(C.unlock(keyset, { pw: "wrong" })).rejects.toBeTruthy();
}, 30_000);
test("main: unknown command → 2, help → 0", async () => {
  expect(await main(["nope"])).toBe(2);
  expect(await main(["help"])).toBe(0);
  expect(await main(["--org"])).toBe(2);
});
