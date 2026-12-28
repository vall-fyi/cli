// vall tasks: projects and tasks in vAll Tasks. Everything else: vall api tasks …
import { parse, has, str } from "../core/args";
import { all, api } from "../core/http";
import { cut, die, json, log, table } from "../core/out";

const HELP = `vall tasks <command>

  projects                                  projects (key, name, open tasks)
  list [-p KEY] [--status s] [--assignee me|…] [--label l] [--q text] [--done] [--archived[=any]] [--limit N]
                                            --archived: only archived tasks, --archived=any: those too
  my                                        open tasks assigned to you
  show <KEY-N>                              one task with description, checklist and comments
  add -p KEY <title> [--status s] [--assignee me] [--priority p] [--label l …] [--due YYYY-MM-DD] [--description md]
  move <KEY-N> <status> [--position top|bottom]
  assign <KEY-N> <me|member|agent:name|"">
  comment <KEY-N> <text>
  done <KEY-N>                              move to the project's done column
  archive <KEY-N>                           off the board and lists; search and its key still find it
  archive -p KEY [--status s]               every finished task of a project (or of one done column)
  archive-after -p KEY <days|never>         finished tasks go by themselves: 7, 14, 30, 90 or 180 days after the last change
  restore <KEY-N>                           bring an archived task back`;
const who = (a: any) => (a ? a.name ?? a.id : "");
const row = (t: any) => [t.key, t.status, t.priority === "none" ? "" : t.priority, who(t.assignee), t.dueOn ?? "", t.title];
const HEAD = ["TASK", "STATUS", "PRIORITY", "ASSIGNEE", "DUE", "TITLE"];

/** `vall tasks show` as text: header, description, checklist items, comments (the API's checklist is a {done, total} summary;
 *  the items are checklistItems; looping over the summary threw "not iterable" for every task). */
export function showText(t: any): string {
  const out = [`${t.key}  ${t.title}\n${t.status}${t.priority !== "none" ? ` · ${t.priority}` : ""}${t.assignee ? ` · ${who(t.assignee)}` : ""}${t.dueOn ? ` · due ${t.dueOn}` : ""}${t.labels?.length ? ` · ${t.labels.map((l: any) => l.name).join(", ")}` : ""}${t.archivedAt ? " · archived" : ""}\n${t.url ?? ""}`];
  if (t.description) out.push(`\n${t.description}`);
  for (const c of t.checklistItems ?? []) out.push(`${c.done ? "[x]" : "[ ]"} ${c.text}`);
  for (const c of Array.isArray(t.comments) ? t.comments : []) out.push(`\n— ${c.author?.name ?? who(c.author)} ${String(c.createdAt ?? "").slice(0, 16).replace("T", " ")}\n${c.body}`);
  return out.join("\n");
}
/** `vall tasks list` flags → GET /tasks query. --done means done tasks only (the API's done=done; "true" was ignored). */
export function listQuery(p: ReturnType<typeof parse>) {
  return { project: str(p, "project"), status: str(p, "status"), assignee: str(p, "assignee"), label: p.multi.label?.join(","), q: str(p, "q"),
    priority: str(p, "priority"), done: has(p, "done") ? "done" : undefined, archived: has(p, "archived") ? str(p, "archived") ?? "true" : undefined, limit: str(p, "limit") ?? 50 };
}

export async function tasks(argv: string[]) {
  const p = parse(argv, { bool: ["done", "archived"], multi: ["label"], alias: { p: "project", n: "limit" }, cmds: { "projects show assign comment done restore unarchive": "",
    "list ls": "project status assignee label priority q done archived limit", my: "limit", "add create": "project status assignee priority label due description", move: "position", archive: "project status", "archive-after": "project" } });
  const [cmd, a, ...more] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  const out = (x: unknown, text: () => void) => (has(p, "json") ? json(x) : text());
  const enc = encodeURIComponent;
  const LIMIT = "--limit N (up to 200) or narrow it";
  switch (cmd) {
    case "projects": {
      const r = await all("tasks", "/projects");
      return out(r, () => table(r.map((x: any) => [x.key, x.name, x.tasks ?? "", x.template ?? ""]), ["KEY", "NAME", "TASKS", "KIND"]));
    }
    case "list": case "ls": {
      const r = await api("tasks", "GET", "/tasks", { query: listQuery(p) });
      cut(r, LIMIT);
      return out(r.data, () => r.data.length ? table(r.data.map(row), HEAD) : log("No tasks."));
    }
    case "my": {
      const r = await api("tasks", "GET", "/my", { query: { limit: str(p, "limit") ?? 50 } });
      cut(r, LIMIT);
      return out(r.data, () => r.data.length ? table(r.data.map(row), HEAD) : log("Nothing assigned to you."));
    }
    case "show": {
      if (!a) return die("vall tasks show <KEY-N>", 2);
      const t = await api("tasks", "GET", `/tasks/${enc(a)}`);
      return out(t, () => log(showText(t)));
    }
    case "add": case "create": {
      const title = [a, ...more].filter(Boolean).join(" ");
      const project = str(p, "project") ?? die("vall tasks add -p <KEY> <title>", 2);
      if (!title) return die("vall tasks add -p <KEY> <title>", 2);
      const t = await api("tasks", "POST", "/tasks", { body: { project, title, status: str(p, "status"), assignee: str(p, "assignee"), priority: str(p, "priority"),
        labels: p.multi.label, due: str(p, "due"), description: str(p, "description") } });
      return out(t, () => log(`${t.key} created in ${t.status}  ${t.url ?? ""}`));
    }
    case "move": {
      if (!a || !more.length) return die("vall tasks move <KEY-N> <status>", 2);
      const t = await api("tasks", "POST", `/tasks/${enc(a)}/move`, { body: { status: more.join(" "), position: str(p, "position") } });
      return out(t, () => log(`${t.key ?? a} → ${t.status ?? more.join(" ")}`));
    }
    case "done": {
      if (!a) return die("vall tasks done <KEY-N>", 2);
      const t = await api("tasks", "GET", `/tasks/${enc(a)}`);
      const pr = await api("tasks", "GET", `/projects/${enc(t.projectKey)}`);
      if (pr.template === "todo") { const r = await api("tasks", "POST", `/tasks/${enc(a)}/complete`, { body: { done: true } }); return out(r, () => log(`${a} done`)); }
      const doneCol = (pr.statuses ?? []).find((s: any) => s.category === "done");
      if (!doneCol) return die(`${t.projectKey} has no done column.`);
      const r = await api("tasks", "POST", `/tasks/${enc(a)}/move`, { body: { status: doneCol.id } });
      return out(r, () => log(`${a} → ${doneCol.name}`));
    }
    case "archive": {
      const project = str(p, "project");
      if (!a === !project) return die("vall tasks archive <KEY-N>, or: vall tasks archive -p <KEY> [--status s]", 2); // one or the other, never both
      if (a) { const t = await api("tasks", "POST", `/tasks/${enc(a)}/archive`, { body: {} }); return out(t, () => log(`${t.key} archived`)); }
      if (has(p, "status") && !str(p, "status")?.trim()) return die("--status is empty: name a done column, or leave it out for all of them.", 2);
      const r = await api("tasks", "POST", `/projects/${enc(project!)}/archive`, { body: { status: str(p, "status") } });
      return out(r, () => log(`${r.archived} archived${r.kept ? `, ${r.kept} kept: open sub-tasks` : ""}`));
    }
    case "archive-after": {
      const project = str(p, "project");
      if (!project || !a || more.length || !/^(\d{1,3}|never)$/.test(a)) return die("vall tasks archive-after -p <KEY> <7|14|30|90|180|never>", 2);
      const r = await api("tasks", "PATCH", `/projects/${enc(project)}`, { body: { archiveAfter: a === "never" ? null : Number(a) } });
      return out(r, () => log(r.archiveAfter ? `${r.key}: finished tasks are archived after ${r.archiveAfter} days` : `${r.key}: finished tasks stay`));
    }
    case "restore": case "unarchive": {
      if (!a) return die("vall tasks restore <KEY-N>", 2);
      const t = await api("tasks", "POST", `/tasks/${enc(a)}/unarchive`, { body: {} });
      return out(t, () => log(`${t.key} restored to ${t.status}`));
    }
    case "assign": {
      if (!a || more.length === 0) return die('vall tasks assign <KEY-N> <me|member|agent:name|"">', 2);
      const t = await api("tasks", "POST", `/tasks/${enc(a)}/assign`, { body: { assignee: more.join(" ") } });
      return out(t, () => log(`${a} → ${who(t.assignee) || "unassigned"}`));
    }
    case "comment": {
      if (!a || !more.length) return die("vall tasks comment <KEY-N> <text>", 2);
      const c = await api("tasks", "POST", `/tasks/${enc(a)}/comments`, { body: { body: more.join(" ") } });
      return out(c, () => log(`Commented on ${a}.`));
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}
