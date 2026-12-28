// AGENTS-2986: `vall tasks archive -p DEMO --stats Shipped` (for --status) sent {} and archived every done column.
// Every command, with an option it doesn't know: refused with its name, before anything is read or sent.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { COMMANDS } from "../src/main";
import { SUBS } from "../src/commands/completion";
import { parse, UsageError } from "../src/core/args";

const real = globalThis.fetch; let sent: { url: string; body: string }[] = [];
Object.assign(process.env, { VALL_API_KEY: "vk_test", VALL_CONFIG_DIR: "/nonexistent", VALL_KEYRING: "0" });
globalThis.fetch = (async (u: any, o: any) => { sent.push({ url: String(u?.url ?? u), body: String(o?.body ?? "") }); return Response.json({ archived: 1 }); }) as any;
afterAll(() => { globalThis.fetch = real; });
beforeEach(() => { sent = []; });
const fails = async (argv: string[]) => { try { await COMMANDS[argv[0]!]!(argv.slice(1)); } catch (e) { return e as Error; } return null; };

test("no command takes an option it doesn't know, and nothing is sent", async () => {
  for (const [app, subs] of Object.entries(SUBS)) if (!["completion", "version", "help"].includes(app)) for (const sub of [...subs, ...(subs.length && !["review", "shots", "env"].includes(app) ? [] : [""])]) {
    const argv = [app, ...(sub ? [sub] : []), "x", "y"], what = argv.join(" ");
    for (const extra of [["--zzqq", "1"], ["--zzqq=true"], ["--zzqq"]]) {
      const e = await fails([...argv, ...extra]);
      expect(e, what).toBeInstanceOf(UsageError); expect(e!.message, what).toContain("--zzqq");
    }
  }
  expect(sent).toEqual([]);
});
test("every option in the help and every one the code reads is known to some command of its app", async () => {
  for (const app of Object.keys(SUBS)) {
    const f = Bun.file(`${import.meta.dir}/../src/apps/${app}.ts`); if (!(await f.exists()) || app === "shots") continue;
    const src = await f.text(), known = new Set(["json", "help", "org", "oidc", ...[...src.matchAll(/^.*(?:cmds: \{|common: "|^ {2,8}(?:"[a-z -]*"|[a-z]+): ").*$/gm)].flatMap((m) => [...m[0].matchAll(/(?:: ")([^"]*)"/g)].flatMap((x) => x[1]!.split(" ")))]);
    const names = [...src.matchAll(/(?:str|has|whole)\(p, "([\w-]+)"\)|p\.multi\.(\w+)/g)].map((m) => m[1] ?? m[2]!);
    const help = [...(src.match(/HELP = `[\s\S]*?`;|help = \(prog[\s\S]*?`;/)?.[0] ?? "").matchAll(/(?<![\w-])--([a-z][a-z-]+)/g)].map((m) => m[1]!).filter((x) => !["env-file", "ctx"].includes(x));
    expect([...new Set([...names, ...help])].filter((x) => !known.has(x)), app).toEqual([]);
  }
});
test("tasks archive: the typo, --dry-run=true and two columns send nothing; the right one names its column", async () => {
  expect((await fails(["tasks", "archive", "-p", "DEMO", "--stats", "Shipped"]))!.message).toContain("Did you mean --status?");
  expect((await fails(["tasks", "archive", "-p", "DEMO", "--dry-run=true"]))!.message).toContain("Unknown option --dry-run");
  expect((await fails(["tasks", "archive", "-p", "DEMO", "--status", "Shipped", "--status", "Done"]))!.message).toContain("--status is given twice");
  expect(sent).toEqual([]);
  expect(await fails(["tasks", "archive", "-p", "DEMO", "--status", "Shipped"])).toBeNull();
  expect(sent.map((x) => x.body)).toEqual(['{"status":"Shipped"}']);
});
test("vall logout --help doesn't sign out", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vall-out-")), was = process.env.VALL_CONFIG_DIR; process.env.VALL_CONFIG_DIR = dir;
  try { expect(await fails(["logout", "--help"])).toBeNull(); expect(readdirSync(dir)).toEqual([]); expect(sent).toEqual([]); } finally { process.env.VALL_CONFIG_DIR = was; }
});
test("what stays: options that repeat, the same value twice, one letter, --help beside anything, what comes after --", () => {
  const spec = { multi: ["label"], bool: ["done"], alias: { p: "project" }, cmds: { "list ls": "project label done", run: "" } };
  expect(parse(["ls", "-p", "A", "--project=A", "--label", "a", "--label", "b", "--done"], spec)).toMatchObject({ f: { project: "A", done: true }, multi: { label: ["a", "b"] } });
  expect(parse(["run", "--", "x", "--nope"], spec).rest).toEqual(["x", "--nope"]);
  expect(parse(["run", "--nope", "1", "--help"], spec).f.help).toBe(true);
  expect(() => parse(["run", "-p", "A"], spec)).toThrow("Unknown option -p for run");
});
