// vall env run --watch (src/apps/env.ts watchRun): restarts the command with new values when the environment changes.
import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { renewal, watchRun } from "../src/apps/env";

test("run --watch: a changed version restarts the command with the new values; same values don't", async () => {
  const out = `${import.meta.dir}/.tmp-watch-${process.pid}`;
  rmSync(out, { force: true });
  let calls = 0, fetches = 0;
  const stamp = async () => (++calls < 3 ? "A@1" : calls < 5 ? "A@2" : "A@3");
  const values = async () => (++fetches === 1 ? { TOKEN: "v2" } : { TOKEN: "v2" }); // A@2 → new value; A@3 → same value: no restart
  const done = watchRun(["sh", "-c", `echo "$TOKEN" >> ${out}; sleep 30`], { TOKEN: "v1" }, 150, stamp, values, "vall-env");
  await Bun.sleep(1500);
  expect(readFileSync(out, "utf8").trim().split("\n")).toEqual(["v1", "v2"]);
  expect(fetches).toBe(2);
  process.emit("SIGTERM" as any);
  expect(await done).toBe(143);
  rmSync(out, { force: true });
});

test("run --watch: a change whose values couldn't be read is tried again on the next check (86-e)", async () => {
  const out = `${import.meta.dir}/.tmp-watch2-${process.pid}`;
  rmSync(out, { force: true });
  let calls = 0, fetches = 0;
  const done = watchRun(["sh", "-c", `echo "$TOKEN" >> ${out}; sleep 30`], { TOKEN: "v1" }, 100, async () => (++calls < 2 ? "A@1" : "A@2"),
    async () => { if (++fetches === 1) throw new Error("HTTP 502"); return { TOKEN: "v2" }; }, "vall-env");
  await Bun.sleep(1000);
  expect(readFileSync(out, "utf8").trim().split("\n")).toEqual(["v1", "v2"]);
  process.emit("SIGTERM" as any); await done; rmSync(out, { force: true });
});

test("run --watch: the command ending by itself ends the watch with its exit code", async () => {
  expect(await watchRun(["sh", "-c", "exit 3"], {}, 1000, async () => "x", async () => ({}), "vall-env")).toBe(3);
});

test("run --watch: a dynamic secret is read again before it runs out, once, and again if that failed", () => {
  let t = 0; const due = renewal(15_000, () => t), at = (s: number, ...ttls: (number | undefined)[]) => { t = s * 1000; return due.round(ttls); };
  expect([at(0, 300, 3600), at(239, 300, 3600), at(240, 300, 3600)]).toEqual([0, 0, 1]);
  expect(at(255, 300)).toBe(2); // the read failed: still due
  due.got(); expect([at(270, 300), at(494, 300), at(495, 300)]).toEqual([2, 2, 3]);
  due.got(); expect(at(1e7, undefined)).toBe(3); // nothing that runs out
  const slow = renewal(200_000, () => t); t += 100_000; expect(slow.round([300])).toBe(1); // the next check would come too late
});
