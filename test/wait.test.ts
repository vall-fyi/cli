// A wait for the server's work goes on when a deploy or the network cuts one look; a real refusal still ends it. The real program against a stand-in.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const T = mkdtempSync(join(tmpdir(), "vall-wait-")); let looks: (number | string)[] = [];
const srv = Bun.serve({ port: 0, async fetch(q): Promise<Response> {
  if (q.method === "POST") return Response.json({ id: "5", status: "pending", deliveries: { waiting: 1 } });
  const x = looks.length > 1 ? looks.shift()! : looks[0]!;
  return typeof x === "number" ? Response.json({ error: { code: "x", message: "away" } }, { status: x }) : Response.json({ id: "5", title: "T", severity: "info", source: "s", type: "t", status: x, deliveries: { ok: 1, waiting: 0 } });
} });
afterAll(() => { srv.stop(true); rmSync(T, { recursive: true, force: true }); });
const send = async () => {
  const p = Bun.spawn(["bun", "--env-file=/dev/null", join(import.meta.dir, "../src/main.ts"), "notify", "send", "T", "--wait"], { cwd: T, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { PATH: process.env.PATH!, HOME: T, VALL_CONFIG_DIR: `${T}/cfg`, VALL_KEYRING: "0", VALL_API_KEY: "vk_test", VALL_NOTIFY_URL: srv.url.origin } });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]); return { out, err, code };
};
test("a 503 in between doesn't end the wait; a 403 does", async () => {
  looks = [503, 502, "sent"]; const a = await send(); expect([a.code, a.out.includes("1 delivered")]).toEqual([0, true]);
  looks = [403]; expect((await send()).code).toBe(4);
}, 40_000);
