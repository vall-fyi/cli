// Which tool does what somebody asks for? One ranking for vall_find_tool, over what the apps say about their tools: name, title,
// description, operations of a grouped tool, argument names and what they are for. Pure: nothing is read or asked here.
export type Findable = { name: string; title?: string; description?: string; inputSchema?: any; annotations?: Record<string, unknown> };
export type Hit<T> = { app: string; tool: T; /** the operation of a grouped tool (`{"action": "list"}`) */ action?: string; about: string; score: number };

/** A word without its ending, so that "files", "restoring" and "restored" meet "file" and "restore". */
export const stem = (w: string) => {
  let x = w.length > 4 ? w.replace(/ies$/, "y") : w;
  if (x.length > 3) x = x.replace(/([^s])s$/, "$1");
  if (x.length > 5) x = x.replace(/(?:ing|ed)$/, "");
  return x.length > 3 ? x.replace(/e$/, "").replace(/([^aeiouls])\1$/, "$1") : x;
};
/** Words that say nothing about the tool. */
const FILLER = new Set("a an the to my our your his her their this that these those it its me i we you he she they of in on at for with from by as is are be do does can could would should will want need like please now just about there here who hasnt dont isnt cant if how what which where when and or some any all another other somebody someone something into onto up out new tool tools vall app via using use".split(" "));
/** The same thing by another name: everyday words first, ours after. Each word finds the others, a little weaker than itself. */
const SAME = [
  "create make add new start build compose generate", "update edit change modify set rename adjust alter fix", "delete remove trash erase discard bin", "restore undo recover revert undelete untrash unarchive back",
  "send post deliver share", "reply answer respond response", "list show see all browse overview", "get read open view fetch look see", "search find query lookup", "move relocate transfer reorder", "copy duplicate clone", "write fill enter put insert append", "write update edit change set", "write create",
  "cancel stop abort", "complete finish done close tick", "close archive resolve", "block unsubscribe spam ban", "request ask", "news newsletter campaign", "website site page web url", "desk support helpdesk ticket", "assign give delegate owner", "upload attach import", "download export save", "schedule plan later time", "invite add member", "publish live release deploy open", "open report raise create", "pause disable mute snooze", "resume enable reopen",
  "form survey questionnaire quiz poll", "deck presentation slideshow slides powerpoint pptx pitch", "workbook spreadsheet excel sheet", "range cell row column value data", "document doc page article note", "document article blog post", "email mail message conversation letter", "contact person customer client lead", "deal opportunity sale",
  "booking appointment meeting call event slot", "availability office vacation holiday away absence hours free busy", "task todo issue ticket card", "ticket conversation case request", "checklist subtask item", "project board workspace", "file attachment asset", "picture image photo", "component symbol", "video clip film movie", "audio voice sound podcast",
  "invoice bill", "payment money paid charge", "refund reimburse", "link url address short", "shorten create", "webhook hook callback", "variable var env environment secret credential", "password login credential pass vault", "remind reminder nudge", "cycle sprint iteration", "every daily weekly hourly schedule cron recurring", "rollout percent percentage rule flag", "backup snapshot database restore", "flag toggle feature", "monitor uptime check watch", "flow automation automate connect", "incident outage down", "cron job recurring", "label tag", "comment feedback remark", "template preset", "version history revision", "stat statistic analytic report number insight", "notification notify alert", "subtitle caption transcript", "member people user teammate", "folder directory", "channel room", "screenshot shot capture snap", "draw stroke outline shape path line", "color colour", "price cost plan", "chart graph plot", "backup snapshot", "question field", "testimonial review rating", "voiceover narration speech", "traffic stat statistic analytic",
];
/** Phrases whose words mean something else one by one. */
const PHRASES: [RegExp, string][] = [[/\bout of (the )?office\b|\bdays? off\b|\btime off\b|\bnot available\b/g, " availability "], [/\bon[- ]call\b/g, " oncall "], [/['’]/g, ""], [/\bback(ing)? up\b/g, " backup "], [/\broll(ing)? out\b/g, " rollout "], [/\bput back\b|\bbring back\b|\bget back\b/g, " restore "], [/\bto-?dos?\b/g, " todo "], [/\be-mails?\b/g, " email "], [/\bset up\b/g, " create "], [/\bget rid of\b/g, " delete "], [/\bturn off\b|\bswitch off\b/g, " disable "], [/\bturn on\b|\bswitch on\b/g, " enable "], [/\bsign up\b/g, " signup "],
  [/\bmake\b/g, " create "],
  // what everybody calls it, and what it is called here
  [/\bbuttons?\b(?=.*\b(?:link|bio) page\b|.*\blink[- ]in[- ]bio\b)/g, " block "], [/\blink page\b|\blink[- ]in[- ]bio\b|\blinktree\b/g, " bio page "], [/^ (?:a |the )?voice[- ]?overs? $/g, " generate voiceover "], [/\bvoice[- ]overs?\b/g, " voiceover "], [/ back ?up (?:my |our |the |a )(?=.*\w)/g, " create backup source "],
  [/\b(?:put|show|embed|add|display) (?:.+ )?(?:testimonials|reviews) (?:on|to|in) (?:my |our |the |a )?(?:web ?)?(?:site|page)\b/g, " reviews widget embed "], [/\b(?:clean|trace|redraw|sharpen)(?: up)? (?:my |our |the |a |this )*logo\b/g, " vectorize "],
  [/\b(?:design|draw|sketch|mock up) (?:(?:a|an|the|my|our|new|some|app|mobile|phone|web|login) )*(?:screen|mockup|mock-up|wireframe|ui|interface|prototype)s?\b/g, " draw document "], [/\b(?:hand[- ]?off|handover|hand over) (?:.+ )?(?:developers?|engineers?|code)\b/g, " inspect css "],
  [/\b(?:web ?)?site (?:visitors|visits|traffic)\b|\b(?:visitors|visits|traffic) (?:to|on|of) (?:my |our |the )?(?:web ?)?site\b|\bpeople visit(?:ed)? (?:my |our |the )?(?:web ?)?site\b/g, " stats metric traffic "],
  // only what no line above named
  [/\bput (.+?) (?:on|onto|into) (?:a |an |the |my |our )?(?:web ?)?(?:page|site|website)\b/g, " add $1 page section "],
  // when, not what
  [/\b(?:this|last) (?:week|month|year)\b/g, " "],
  // who gets it isn't what it is about: a mail to a customer isn't a customer
  [/\b(send .+?) to (?:a |an |the |my |our |some |all )*(?:customer|client|person|colleague|teammate|user|friend)s?\b/g, " $1 "], [/^ (?:email|write to) (?:a |an |the |my |our |some |all )*(?:customer|client|person|colleague|teammate|user|friend)s?\b/g, " send email "], [/^ message (?:a |an |the |my |our |some |all )*(?:customer|client|person|colleague|teammate|user|friend)s?\b/g, " send message "],
  [/\b(web)?(site|server|page|app|service|domain)s? (is |are |went |goes )?(down|offline|unreachable|not responding)\b/g, " monitor check $&"]];
/** What such a tool does can hurt somebody who only looked for something near it: last, unless the words ask for it. */
const HARSH = /^(delete|remove|disconnect|revoke|purge|erase|trash|cancel|unlink|block|decline|void|close|clear|reset|take|disable|unshare|uninstall|discard|empty)$/;

/** What a tool that changes something can do by one of its arguments: a file is moved by its folder. */
const BY_ARG: Record<string, string> = { move: "folder parent project position status", rename: "name title", schedule: "at date due start", assign: "assignee owner", label: "tags labels", tag: "tags labels", share: "access visibility", expire: "expires expiry" };
const byArg = new Map(Object.entries(BY_ARG).map(([k, v]) => [stem(k), v.split(" ").map(stem)]));
const CHANGES = new Set(["update", "edit", "change", "set"].map(stem));

/** Verbs that fit nearly everything: a tool that lacks one is still a good answer. */
const THIN = /^(take|put|give|get|see|show|do|run|have|let|look|check|make)$/;

/** Somebody who only wants to see something: it starts like that and names nothing to do ("show deleted pages", not "find a post and delete it"). */
const ASKS = /^(?:(?:please|can|could|you|i|want|need|would|like|to|me|just) )*(?:show|list|find|search|see|look|view|browse|read|count|what|which|who|whose|when|where|how (?:many|much))\b/;
const DOES = /\b(?:create|make|add|update|edit|change|modify|set|rename|delete|remove|restore|undo|move|send|publish|cancel|assign|invite|archive|unarchive|pause|resume|start|stop|turn|enable|disable|replace|write|upload|import|merge|approve|reject|dismiss|mark|schedule|connect|disconnect|revoke|pay|refund|book)\b/;
const READS = new Set("list get read search find see view count preview check query lookup compare export download".split(" ").map(stem));
const writes = (d: Doc<Findable>) => { const hint = d.tool.annotations?.readOnlyHint; return d.action || hint === undefined ? !READS.has(d.name[0]!) : hint === false; };

/** What to do, not what with: a tool that has only this of the question isn't about it ("remove background" isn't every remove). */
const VERBS = new Set(SAME.slice(0, SAME.indexOf("form survey questionnaire quiz poll")).flatMap((g) => g.split(" ")).filter((w) => DOES.test(w) || THIN.test(w) || HARSH.test(w)).map((w) => stem(w)));
const split = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").split(" ").filter(Boolean);
const stems = (s: string) => new Set(split(s).map(stem));
const near = new Map<string, Map<string, number>>();
for (const group of SAME) { const g = [...new Set(group.split(" ").map(stem))]; for (const a of g) for (const b of g) if (a !== b) { if (!near.has(a)) near.set(a, new Map()); near.get(a)!.set(b, 0.6); } }
near.get("cell")!.set(stem("range"), 0.95); // a cell is a range of one: "update cell" is write_range, not update_table

const DEL = stem("delete");
/** Beside the thing itself: trying it, doing it again, asking for the yes. */
const ASIDE = new Set(["retry", "test", "preview", "approval", "dismiss", "scheduled"].map(stem));

type Doc<T> = { app: string; tool: T; action?: string; about: string; appWord: string; name: string[]; title: Set<string>; first: Set<string>; rest: Set<string>; args: Set<string>; argText: Set<string>; harsh: string[] };
const kept = new WeakMap<object, Doc<any>[]>();
const docsOf = <T extends Findable>(app: string, tool: T): Doc<T>[] => { let d = kept.get(tool); if (!d || d[0]?.app !== app) kept.set(tool, d = read(app, tool)); return d; };
function read<T extends Findable>(app: string, tool: T): Doc<T>[] {
  const text = String(tool.description ?? ""), lines = text.split("\n"), props = Object.entries<any>(tool.inputSchema?.properties ?? {});
  const doc = (name: string, about: string, rest: string, args: string, argText: string, action?: string): Doc<T> => { const n = split(name).map((w, i) => stem(i || w !== "make" ? w : "create"));
    return { app, tool, action, about, appWord: stem(app.toLowerCase()), name: n, title: stems(String(tool.title ?? tool.annotations?.title ?? "")), first: stems(about.split(/(?<=[.!?])\s/)[0] ?? ""), rest: stems(rest), args: stems(args), argText: stems(argText), harsh: split(name).filter((w) => HARSH.test(w)).map(stem) }; };
  // A grouped tool ("- list: List the projects" with its args below) is as many answers as it has operations.
  const ops = lines.flatMap((l, i) => { const m = /^- ([\w.]+): (.*)/.exec(l); return m ? [{ op: m[1]!, about: m[2]!, args: /^\s+args: (.*)/.exec(lines[i + 1] ?? "")?.[1] ?? "" }] : []; });
  if (ops.length && props.some(([k]) => k === "action")) return ops.map((o) => doc(`${o.op} ${tool.name.replace(/_read$/, "")}`, o.about, o.about, o.args, "", o.op));
  return [doc(tool.name, lines[0]!, text, props.map(([k]) => k).join(" "), props.map(([, v]) => `${v?.description ?? ""} ${(Array.isArray(v?.enum) ? v.enum : []).join(" ")}`).join(" "))];
}
/** Where a word stands in what a tool says of itself: in its name it counts most. */
const at = <T>(d: Doc<T>, w: string) => d.name.includes(w) ? 10 : d.title.has(w) ? 6 : d.first.has(w) ? 5 : d.args.has(w) ? 4 : d.rest.has(w) ? 2 : d.argText.has(w) ? 1.5 : 0;

/** The tools that fit, best first. A tool may miss a word when nothing has them all; one that deletes, disconnects or takes away comes
 *  after the others unless the query asks for that. */
export function rank<T extends Findable>(query: string, tools: { app: string; tool: T }[]): Hit<T>[] {
  let q = ` ${query.toLowerCase()} `; for (const [re, by] of PHRASES) q = q.replace(re, by);
  const all = split(q), raw = [...new Set(all.filter((w) => !FILLER.has(w)))];
  // "new presentation": new is filler beside a verb, the verb itself without one
  if (all.includes("new") && !raw.some((w) => near.get(stem("create"))!.has(stem(w)) || w === "create")) raw.unshift("create");
  if (!raw.length) return [];
  const asks = ASKS.test(all.join(" ")) && !DOES.test(all.join(" "));
  const words = raw.map(stem), gone = words.some((w) => w === DEL || near.get(DEL)!.has(w));
  const docs = tools.flatMap((x) => docsOf(x.app, x.tool));
  // how rare a word is among these tools: "file" says little in Files, "expiry" a lot
  const rare = words.map((w) => { const n = docs.reduce((s, d) => s + (at(d, w) >= 4 ? 1 : 0), 0);
    if (!docs.some((d) => d.name.includes(w) || d.appWord === w || [...(near.get(w) ?? [])].some(([x]) => d.name.includes(x)))) return 0.4; // no tool is called that: what it's about ("pricing"), not what to do
    return Math.min(2.2, 1 + Math.log10((docs.length + 1) / (n + 1)) / 2) * (THIN.test(raw[words.indexOf(w)]!) ? 0.4 : 1); });
  const things = words.some((w) => !VERBS.has(w));
  let hits: Hit<T>[] = []; const far: Hit<T>[] = [];
  for (const d of docs) {
    let sum = 0, met = 0, total = 0, home = 0, about = !things; const used = new Set<string>();
    words.forEach((w, i) => {
      let best = at(d, w), by = w;
      for (const [s, k] of near.get(w) ?? []) { const v = at(d, s) * k; if (v > best) { best = v; by = s; } }
      if (best < 7 && CHANGES.has(d.name[0]!) && byArg.get(w)?.some((x) => d.args.has(x))) best = 7;
      if (d.appWord === w || near.get(w)?.has(d.appWord)) { home = 4; best = Math.max(best, 8); } // the app is about it
      if (best) { met += rare[i]!; about ||= !VERBS.has(w); if (d.name.includes(by)) used.add(by); } sum += best * rare[i]!; total += rare[i]!;
    });
    const share = met / total; if (!share) continue;
    // the whole name said is better than a name with more in it: create_task before create_task_template
    const score = (sum / total + 4 * used.size / d.name.length + (at(d, words[0]!) === 10 && d.name[0] === words[0] ? 1 : 0) + home) * share ** 2 * (about ? 1 : 0.4) * (d.harsh.length && !gone && !d.harsh.some((w) => used.has(w)) ? 0.45 : 1) * (d.name.some((w) => ASIDE.has(w) && !used.has(w)) ? 0.75 : 1);
    // a question isn't answered by changing something; of two tools with the same operation the one that only reads
    (share < 0.5 ? far : hits).push({ app: d.app, tool: d.tool, action: d.action, about: d.about, score: score * (!asks ? 1 : writes(d) ? 0.3 : d.action && !/_read$/.test(d.tool.name) ? 0.9 : 1) });
  }
  if (!hits.length) hits = far; // nothing has half of the words: the nearest, rather than nothing
  hits.sort((a, b) => b.score - a.score || a.tool.name.length - b.tool.name.length || (a.app + a.tool.name < b.app + b.tool.name ? -1 : 1));
  // Over many apps a grouped tool gives its two best operations: the others would push away what other apps have.
  if (tools.some((x) => x.app !== tools[0]!.app)) { const n = new Map<T, number>(); hits = hits.filter((h) => { const k = (n.get(h.tool) ?? 0) + 1; n.set(h.tool, k); return k <= 2; }); }
  const top = hits[0]?.score ?? 0; return hits.filter((h) => h.score >= top * 0.3); // what is far from the best only hides it
}
