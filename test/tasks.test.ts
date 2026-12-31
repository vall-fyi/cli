import { expect, test } from "bun:test";
import { parse } from "../src/core/args";
import { listQuery, showText } from "../src/apps/tasks";

test("tasks show: text output with the API's task shape (checklist is a summary, items in checklistItems)", () => {
  const t = { key: "WEB-1", title: "Ship", url: "https://tasks.vall.fyi/t/WEB-1", status: "To do", priority: "high", assignee: null, dueOn: null, labels: [], description: "Notes",
    checklist: { done: 1, total: 2 }, checklistItems: [{ id: "1", text: "a", done: true }, { id: "2", text: "b", done: false }],
    comments: [{ author: { name: "Ann" }, createdAt: "2026-12-19T10:00:00Z", body: "hi" }] };
  expect(showText(t)).toBe("WEB-1  Ship\nTo do · high\nhttps://tasks.vall.fyi/t/WEB-1\n\nNotes\n[x] a\n[ ] b\n\n— Ann 2026-12-19 10:00\nhi");
});
test("tasks list: --done asks for done tasks; every --label is sent", () => {
  const q = listQuery(parse(["list", "-p", "WEB", "--done", "--label", "a", "--label", "b"], { bool: ["done"], multi: ["label"], alias: { p: "project", n: "limit" } }));
  expect(q).toMatchObject({ project: "WEB", done: "done", label: ["a", "b"], limit: 50 });
});
test("tasks archive and restore: one task or a whole project, never by accident", async () => {
  const seen: string[] = [];
  const srv = Bun.serve({ port: 0, fetch: async (r) => { const u = new URL(r.url); seen.push(`${r.method} ${u.pathname}${u.search} ${await r.text()}`.trim());
    return Response.json(u.pathname.includes("/projects/") ? { archived: 3, kept: 1 } : u.pathname.endsWith("/tasks") ? { data: [] } : { key: "WEB-1", status: "Done" }); } });
  const vall = async (...a: string[]) => { seen.length = 0;
    const p = Bun.spawn(["bun", "--env-file=/dev/null", `${import.meta.dir}/../src/main.ts`, "tasks", ...a], { env: { PATH: process.env.PATH!, HOME: "/nonexistent", VALL_CONFIG_DIR: "/nonexistent", VALL_TASKS_URL: `http://localhost:${srv.port}`, VALL_TASKS_API_KEY: "vk_test" }, stdout: "pipe", stderr: "pipe" });
    return { code: await p.exited, out: (await new Response(p.stdout).text()).trim(), seen: [...seen] }; };
  try {
    expect(await vall("archive", "WEB-1")).toEqual({ code: 0, out: "WEB-1 archived", seen: ["POST /api/v1/tasks/WEB-1/archive {}"] });
    expect(await vall("restore", "WEB-1")).toEqual({ code: 0, out: "WEB-1 restored to Done", seen: ["POST /api/v1/tasks/WEB-1/unarchive {}"] });
    expect(await vall("archive", "-p", "WEB", "--status", "Won't do")).toEqual({ code: 0, out: "3 archived, 1 kept: open sub-tasks", seen: [`POST /api/v1/projects/WEB/archive {"status":"Won't do"}`] });
    expect((await vall("list", "-p", "WEB", "--archived")).seen[0]).toContain("archived=true");
    expect((await vall("list", "--archived=any")).seen[0]).toContain("archived=any");
    expect((await vall("archive-after", "-p", "WEB", "14")).seen).toEqual([`PATCH /api/v1/projects/WEB {"archiveAfter":14}`]);
    expect((await vall("archive-after", "-p", "WEB", "never")).seen).toEqual([`PATCH /api/v1/projects/WEB {"archiveAfter":null}`]);
    for (const bad of [["archive-after", "14"], ["archive-after", "-p", "WEB"], ["archive-after", "-p", "WEB", "soon"]]) expect(await vall(...bad)).toMatchObject({ code: 2, seen: [] });
    for (const bad of [["archive"], ["archive", "WEB-1", "-p", "WEB"], ["archive", "-p", "WEB", "--status", ""], ["restore"]]) expect(await vall(...bad)).toMatchObject({ code: 2, seen: [] });
  } finally { srv.stop(true); }
});
test("a list that goes on after what is shown says so on stderr, in every app; whole ones are fetched to their end", async () => {
  const srv = Bun.serve({ port: 0, fetch: (r) => { const u = new URL(r.url), from = Number(u.searchParams.get("cursor") ?? 0), n = Number(u.searchParams.get("limit") ?? 50), to = Math.min(from + n, 250);
    return Response.json({ data: Array.from({ length: to - from }, (_, i) => ({ id: String(from + i), key: "K", name: "N", createdAt: "2026-12-26T00:00:00Z", receivedAt: "2026-12-26T00:00:00Z", expiresAt: "2026-12-26T00:00:00Z", destinationUrl: "x", method: "GET", path: "/" })), nextCursor: to < 250 ? String(to) : null }); } });
  const vall = async (app: string, ...a: string[]) => { const p = Bun.spawn(["bun", "--env-file=/dev/null", `${import.meta.dir}/../src/main.ts`, app, ...a], { env: { PATH: process.env.PATH!, HOME: "/nonexistent", VALL_CONFIG_DIR: "/nonexistent", [`VALL_${app.toUpperCase()}_URL`]: `http://localhost:${srv.port}`, VALL_API_KEY: "vk_live_x" }, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); return { rows: (JSON.parse(out || "[]") as unknown[]).length, err: err.trim(), code: await p.exited }; };
  try {
    for (const [app, args, rows] of [["review", ["list"], 30], ["review", ["findings"], 50], ["notify", ["dead"], 50], ["hooks", ["list", "hk_0123456789abcdef"], 30], ["shots", ["list"], 20], ["pilot", ["runs"], 50], ["pilot", ["console"], 50], ["links", ["list", "--limit", "120"], 120], ["links", ["list"], 200]] as const) {
      const r = await vall(app, ...args, "--json"); expect([app, r.rows, r.err.startsWith(`Showing ${rows}; there are more`), r.code]).toEqual([app, rows, true, 0]);
    }
    for (const [app, cmd] of [["tasks", "projects"], ["files", "requests"]] as const) expect(await vall(app, cmd, "--json")).toEqual({ rows: 250, err: "", code: 0 });
  } finally { srv.stop(true); }
}, 30_000);
