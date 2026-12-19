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
