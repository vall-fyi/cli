// vall env run --watch (src/apps/env.ts watchRun): restarts the command with new values when the environment changes.
import { expect, test } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { watchRun } from "../src/apps/env";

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

test("run --watch: the command ending by itself ends the watch with its exit code", async () => {
  expect(await watchRun(["sh", "-c", "exit 3"], {}, 1000, async () => "x", async () => ({}), "vall-env")).toBe(3);
});
