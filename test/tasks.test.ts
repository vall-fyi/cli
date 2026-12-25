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
  expect(q).toMatchObject({ project: "WEB", done: "done", label: "a,b", limit: 50 });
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
