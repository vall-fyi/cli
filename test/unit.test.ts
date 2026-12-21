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
  const { keyset, secretKey: sk } = await C.createKeyset("correct horse battery staple") as any;
  const priv = await C.unlock(keyset, { pw: "correct horse battery staple", sk });
  const raw = C.newVaultKey();
  const sealed = await C.sealTo(keyset.public_key, raw, C.vaultKeyAad("1", 1, keyset.public_key));
  const key = await C.vaultKey(await C.unsealRaw(priv, keyset.public_key, sealed, C.vaultKeyAad("1", 1, keyset.public_key)));
  const box = await C.sealJson(key, { name: "GitHub", password: "p" }, C.itemAad("9", "1", 2));
  expect(await C.openJson(key, box, C.itemAad("9", "1", 2))).toEqual({ name: "GitHub", password: "p" });
  await expect(C.openJson(key, box, C.itemAad("9", "1", 3))).rejects.toThrow(); // revision-bound: an old ciphertext can't pass as newer
  expect(C.pwRuleError("short", { min: 12, classes: null })).toContain("12");
  const g = C.generate(C.genOpts({ length: 8, upper: true, digits: false, symbols: false }, { min: 20, classes: 4 }));
  expect(g.length).toBe(20); expect(C.pwClasses(g)).toBe(4);
  await expect(C.unlock(keyset, { pw: "wrong", sk })).rejects.toThrow("Wrong master password.");
  await expect(C.unlock(keyset, { pw: "correct horse battery staple", sk: C.newSecretKey(C.accountOf(keyset)!).text })).rejects.toThrow("That Secret Key doesn't match this account.");
}, 30_000);
test("pass crypto copy: Argon2id known answer (matches the Pass app)", async () => {
  const out = await C.argon2id("password", new Uint8Array(16), 3, 64 * 1024 * 1024);
  expect(Buffer.from(out).toString("hex")).toBe("d4f57e111a378a81e206ea41f765b3aa6645b3434d305b283ff5750473a25ce1");
  const { keyset } = await C.createKeyset("x") as any;
  expect(keyset.kdf.alg).toBe("2SKD-ARGON2ID");
}, 30_000);
test("main: unknown command → 2, help → 0", async () => {
  expect(await main(["nope"])).toBe(2);
  expect(await main(["help"])).toBe(0);
  expect(await main(["--org"])).toBe(2);
});
test("main: pilot help, usage errors → 2 without a network call", async () => {
  expect(await main(["pilot"])).toBe(0);
  expect(await main(["pilot", "open"])).toBe(2);
  expect(await main(["pilot", "nope"])).toBe(2);
  expect(await main(["pilot", "ask", "x", "--mode", "yolo"])).toBe(2);
  expect(await main(["pilot", "prompt"])).toBe(2);
  expect(await main(["pilot", "prompt", "save", "x"])).toBe(2);
  expect(await main(["pilot", "schedule", "add", "--name", "x"])).toBe(2);
  expect(await main(["pilot", "schedule", "add", "--name", "x", "--cron", "0 9 * * *", "--prompt", "a", "--workflow", "1"])).toBe(2);
  expect(await main(["pilot", "schedule", "add", "--name", "x", "--cron", "0 9 * * *", "--prompt", "a", "--mode", "approve"])).toBe(2);
  expect(await main(["pilot", "schedule", "pause"])).toBe(2);
});
test("vall-env: the same env command, its own name; usage → 2; no credentials → 4", async () => {
  const { main: envMain } = await import("../src/env-main");
  const saved = { ...process.env };
  process.env.VALL_CONFIG_DIR = `${import.meta.dir}/.tmp-cfg-${process.pid}`;
  process.env.VALL_KEYRING = "0";
  for (const k of Object.keys(process.env)) if (/^VALL_.*API_KEY$/.test(k)) delete process.env[k];
  try {
    expect(await envMain(["--version"])).toBe(0);
    expect(await envMain(["help"])).toBe(0);
    expect(await envMain(["get"])).toBe(2);
    expect(await envMain(["run"])).toBe(2);
    expect(await envMain(["get", "X", "-p", "p"])).toBe(4);
  } finally { process.env = saved; }
});
test("sys.exec: exit codes, env passed through, missing program rejects", async () => {
  const { exec } = await import("../src/core/sys");
  expect(await exec(["sh", "-c", 'test "$X" = 1 && exit 7'], { ...process.env, X: "1" })).toBe(7);
  expect(await exec(["sh", "-c", "kill -TERM $$"], process.env)).toBe(143);
  await expect(exec(["no-such-program-zz"], process.env)).rejects.toBeTruthy();
});
test("bundle: vall-env builds to one small file that runs on Node (no Bun APIs)", async () => {
  const out = `${import.meta.dir}/.tmp-env-${process.pid}.mjs`;
  const b = Bun.spawnSync(["bun", "build", "src/env-main.ts", "--target=node", "--format=esm", "--minify", "--outfile", out], { cwd: `${import.meta.dir}/..` });
  expect(b.exitCode).toBe(0);
  const src = await Bun.file(out).text();
  expect(src.length).toBeLessThan(40_000);
  expect(/\bBun\./.test(src)).toBe(false);
  const n = Bun.spawnSync(["node", out, "get"], { env: { ...process.env, VALL_API_KEY: "", VALL_ENV_API_KEY: "" } });
  expect(n.exitCode).toBe(2);
  expect(n.stderr.toString()).toContain("vall-env get KEY");
  (await import("node:fs")).rmSync(out);
}, 30_000);
test("pilot run-workflow: --input name=value (repeatable) → inputs; none → no inputs", async () => {
  const { SPEC, runBody } = await import("../src/apps/pilot");
  const p = parse(["run-workflow", "42", "--input", "who=Ann", "--input=q=a=b", "-t", "7"], SPEC);
  expect(runBody(p, "b1", 7)).toEqual({ browserId: "b1", tabId: 7, inputs: { who: "Ann", q: "a=b" } });
  expect(runBody(parse(["run-workflow", "42"], SPEC), "b1")).toEqual({ browserId: "b1", tabId: undefined, inputs: undefined });
});

test("review: PR targets, severity gate, usage errors → 2 without a network call", async () => {
  const { prTarget, gateHits } = await import("../src/apps/review");
  expect(prTarget("acme/api", "42")).toEqual({ repo: "acme/api", pr: 42 });
  expect(prTarget("acme/api#7")).toEqual({ repo: "acme/api", pr: 7 });
  expect(prTarget("https://github.com/acme/api.js/pull/9/files")).toEqual({ repo: "acme/api.js", pr: 9 });
  expect(prTarget("https://github.com/acme/api.js/pull/9")).toEqual({ repo: "acme/api.js", pr: 9 });
  expect(prTarget("acme/api")).toBeNull();
  expect(prTarget("https://gitlab.com/grp/sub/api/-/merge_requests/12/diffs")).toEqual({ repo: "grp/sub/api", pr: 12 });
  expect(prTarget("https://git.example.com/grp/api/-/merge_requests/3")).toEqual({ repo: "grp/api", pr: 3 });
  expect(prTarget("https://bitbucket.org/acme/api.js/pull-requests/14/diff")).toEqual({ repo: "acme/api.js", pr: 14 });
  expect(prTarget("https://dev.azure.com/Acme/Core%20Team/_git/api%20js/pullrequest/12?_a=files")).toEqual({ repo: "acme/Core Team/api js", pr: 12 });
  expect(prTarget("https://acme.visualstudio.com/Core/_git/api/pullrequest/3")).toEqual({ repo: "acme/Core/api", pr: 3 });
  expect(prTarget("grp/sub/api!5")).toEqual({ repo: "grp/sub/api", pr: 5 });
  expect(prTarget("grp/sub/api", "6")).toEqual({ repo: "grp/sub/api", pr: 6 });
  const fs = [{ severity: "major", status: "open", posted: "inline" }, { severity: "critical", status: "fixed", posted: "inline" }, { severity: "critical", status: "open", posted: "filtered" }, { severity: "minor", status: "open", posted: "summary" }];
  expect(gateHits(fs, "major").length).toBe(1);
  expect(gateHits(fs, "nit").length).toBe(2);
  expect(gateHits(fs, "critical").length).toBe(0);
  expect(await main(["review"])).toBe(0);
  expect(await main(["review", "nope"])).toBe(2);
  expect(await main(["review", "acme/api", "1", "--gate", "huge"])).toBe(2);
  expect(await main(["review", "acme/api", "1", "--depth", "huge"])).toBe(2);
  expect(await main(["review", "audit"])).toBe(2);
  const { remoteRepo } = await import("../src/apps/review");
  expect(remoteRepo("git@github.com:acme/api.git")).toBe("acme/api");
  expect(remoteRepo("https://github.com/acme/api.js")).toBe("acme/api.js");
  expect(remoteRepo("https://user@github.com/acme/api.git/")).toBe("acme/api");
  expect(remoteRepo("ssh://git@github.com/acme/api.git")).toBe("acme/api");
  expect(remoteRepo("https://gitlab.com/acme/sub/api.git")).toBe("acme/sub/api");
  expect(remoteRepo("git@gitlab.example.com:acme/api.git")).toBe("acme/api");
  expect(remoteRepo("git@bitbucket.org:acme/api.git")).toBe("acme/api");
  expect(remoteRepo("https://acme@dev.azure.com/acme/Core%20Team/_git/api")).toBe("acme/Core Team/api");
  expect(remoteRepo("git@ssh.dev.azure.com:v3/acme/Core%20Team/api")).toBe("acme/Core Team/api");
  expect(remoteRepo("https://acme.visualstudio.com/Core/_git/api")).toBe("acme/Core/api");
  expect(remoteRepo("not a url")).toBeNull();
  expect(await main(["review", "local", "--depth", "huge", "--diff-file", "/dev/null"])).toBe(0); // empty diff: nothing to review, no call
});
test("cron exec: ping paths go before the query, rid added", async () => {
  const { withPath } = await import("../src/apps/cron");
  expect(withPath("https://cron.vall.fyi/ping/pk_K/db?env=prod", "/start", "r1")).toBe("https://cron.vall.fyi/ping/pk_K/db/start?env=prod&rid=r1");
  expect(withPath("https://cron.vall.fyi/ping/T/", "/0")).toBe("https://cron.vall.fyi/ping/T/0");
});

import { checksOf } from "../src/apps/monitor";
test("monitor apply: YAML list or {checks}, snake_case to camelCase", () => {
  const doc = Bun.YAML.parse("- name: API\n  url: https://x.example.com\n  interval_sec: 60\n  alert_destinations: []\n");
  expect(checksOf(doc)).toEqual({ checks: [{ name: "API", url: "https://x.example.com", intervalSec: 60, alertDestinations: [] }] });
  expect(checksOf({ checks: [{ name: "a" }], prune: true }).prune).toBe(true);
  expect(() => checksOf([{ url: "x" }])).toThrow("needs a name");
  expect(() => checksOf("x")).toThrow();
});

test("completion: every command is in it; bash/zsh/fish scripts parse", async () => {
  const { COMMANDS } = await import("../src/main");
  const { SUBS, script } = await import("../src/commands/completion");
  expect(Object.keys(SUBS).sort()).toEqual(Object.keys(COMMANDS).sort());
  for (const sh of ["bash", "zsh", "fish"]) {
    if (!Bun.which(sh)) continue;
    const r = Bun.spawnSync([sh, "-n"], { stdin: new TextEncoder().encode(script(sh)) });
    expect(`${sh}: ${r.stderr.toString()}`).toBe(`${sh}: `);
  }
  // bash: subcommands after a command, files after that
  if (Bun.which("bash")) {
    const run = (line: string) => Bun.spawnSync(["bash", "-c", `${script("bash")}\nCOMP_WORDS=(${line}); COMP_CWORD=$((\${#COMP_WORDS[@]}-1)); _vall; echo "\${COMPREPLY[*]}"`]).stdout.toString().trim();
    expect(run(`vall en ""`).length).toBe(0); // unknown command: nothing (default completion)
    expect(run(`vall en`)).toBe("env");
    expect(run(`vall env se`)).toBe("set seal");
    expect(run(`vall files up`)).toBe("upload");
    expect(run(`vall --js`)).toBe("--json");
  }
});
