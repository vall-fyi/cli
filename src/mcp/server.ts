// `vall mcp`: one stdio MCP server for every vAll app, signed in as the `vall login` session. It forwards tool calls to each
// app's own MCP endpoint (<app>/mcp, streamable HTTP, stateless) with a fresh access token, and returns the app's answer
// unchanged. Tools are named <app>_<tool>.
// Explore mode (the default): only vall_apps, vall_find_tool, vall_enable, vall_disable, vall_use_org and vall_feedback are listed; the agent
// loads the apps it needs and the server sends notifications/tools/list_changed. Profiles and .vall/mcp.toml preload apps.
// Tokens never leave this process except as the Authorization header to an app.
import { accessToken } from "../core/auth";
import { appUrl } from "../core/http";
import { CliError } from "../core/out";
import { sendFeedback, thanks } from "../commands/feedback";
import { VERSION } from "../version";
import { globMatch, type Resolved } from "./config";
import * as PassAgent from "../apps/pass/request";

export type Tool = { name: string; description?: string; inputSchema?: unknown; annotations?: { readOnlyHint?: boolean; [k: string]: unknown }; [k: string]: unknown };
export type AppInfo = { id: string; name: string; summary: string };
type Listed = { tools: Tool[] } | { error: string; noMcp?: boolean };
export type Backend = {
  /** Every vAll app (the registry). */
  apps(): Promise<AppInfo[]>;
  /** One JSON-RPC call to an app's MCP endpoint; resolves to `result`, throws on transport / auth / JSON-RPC errors. */
  rpc(app: string, method: string, params?: unknown): Promise<any>;
};
export class NoMcp extends Error {}

// Pass agent access runs here, not through Pass's /mcp: the one-time key is made in this process and the answer is opened here, so
// the secret never passes through Pass (apps/pass/request.ts). The agent sees request_item without public_key.
const PASS_WAIT_S = Math.max(5, Number(process.env.VALL_MCP_PASS_WAIT_S ?? 120));
function localTool(app: string, t: Tool): Tool {
  if (app === "pass" && t.name === "ask_to_save") return saveTool(t);
  if (app !== "pass" || t.name !== "request_item") return t;
  const s = (t.inputSchema ?? {}) as { properties?: Record<string, unknown>; required?: string[] };
  const { public_key: _pk, ...props } = s.properties ?? {};
  return { ...t, description: "Ask for one Pass item (a password, username, 2FA code…). A person approves in Pass; the secret is sealed to a key made by vall mcp and opened here. " +
      "Give item (id) or query, and a reason. Waits up to 2 minutes; then call get_agent_request with the id. If it answers at once with a code, show that code to the person (they type it to approve), then call get_agent_request.",
    inputSchema: { ...s, properties: props, required: (s.required ?? []).filter((x) => x !== "public_key") } };
}
/** ask_to_save here takes the password too: it is sealed in this process, Pass's own tool refuses one. */
function saveTool(t: Tool): Tool {
  const s = (t.inputSchema ?? {}) as { properties?: Record<string, unknown> };
  const { sealed: _s, public_key: _pk, ...props } = s.properties ?? {}, str = (description: string) => ({ type: "string", description });
  return { ...t, description: "Ask the person to save a login you made somewhere. They see it in Pass, pick the vault and save it; it waits 7 days. generate: true makes a strong password and returns it, to type on the website. " +
      "A password is sealed on this computer: only the person's unlocked Pass opens it. Without one, their browser makes it. pass_get_save_request says whether it was saved.",
    inputSchema: { ...s, properties: { ...props, generate: { type: "boolean", description: "Make a strong password here, return it and save it with the login" }, password: str("The password the login already has"),
      totp: str("2FA secret or otpauth:// address"), notes: str("Notes, like recovery codes") } } };
}
async function passSave(a: any, client: string) {
  const t = (k: string) => (typeof a?.[k] === "string" && a[k].trim() ? (a[k] as string) : undefined);
  if (t("password") && a?.generate === true) return text("Give a password or generate: true, not both.", true);
  const r = await PassAgent.save({ name: t("name") ?? "", reason: t("reason") ?? "", username: t("username"), url: t("url"), vault: t("vault"), client: t("client") ?? (client || "vall mcp"),
    password: t("password"), totp: t("totp"), notes: t("notes"), generate: a?.generate === true });
  return text(`Asked. The person saves it in Pass: ${r.approveUrl}\nRequest ${r.id}: pass_get_save_request says whether it was saved.${r.password ? `\nPassword: ${r.password}` : ""}`);
}
const answerText = (o: PassAgent.Outcome) => o.answer
  ? `${o.answer.name}${o.answer.url ? ` (${o.answer.url})` : ""}, ${o.answer.field}:\n${typeof o.answer.value === "string" ? o.answer.value : JSON.stringify(o.answer.value, null, 2)}`
  : o.status === "pending" ? `Still waiting for approval.${PassAgent.codeToType(o.id) ? ` Code to type in Pass: ${PassAgent.codeToType(o.id)}.` : ""} Call pass_get_agent_request {"id": "${o.id}"} to keep waiting.`
  : o.status === "delivered" ? "Already delivered: an answer is handed out once. Ask again." : `Request ${o.status}.`;
async function passAgent(name: string, a: any) {
  if (name === "get_agent_request") {
    if (!PassAgent.known(String(a?.id ?? ""))) return text("Unknown request here (requests and their keys live only in this vall mcp process). Ask again with pass_request_item.", true);
    return text(answerText(await PassAgent.wait(String(a.id), PASS_WAIT_S)));
  }
  const r = await PassAgent.ask({ item: a?.item, vault: a?.vault, query: a?.query, field: a?.field, reason: String(a?.reason ?? ""), client: a?.client ?? "vall mcp" });
  // The approver must type the code: answer now, or they would wait for a code the agent can't show while this call is running.
  if (r.codeRequired) return text(`Approval needs a code. Show it to the person now:\n\n    ${r.code}\n\nThey type it in Pass to approve: ${r.approveUrl}\nThen call pass_get_agent_request {"id": "${r.id}"} to wait for the answer.`);
  const o = await PassAgent.wait(r.id, PASS_WAIT_S);
  return text(o.status === "pending" ? `Waiting for a person to approve in Pass (code ${r.code}): ${r.approveUrl}\n${answerText(o)}` : answerText(o), !o.answer && o.status !== "pending");
}

/** The MCP name of an app's tool: <app>_<tool>, only [A-Za-z0-9_-], at most 64 characters (Claude Code and Codex check). */
export const toolName = (app: string, name: string) => `${app}_${name.replace(/[^A-Za-z0-9_-]/g, "_")}`.slice(0, 64);
/** A tool only reads when its app says so (readOnlyHint). Every vAll app annotates its tools (scripts/contract-check.ts checks);
 *  a tool without the hint counts as a write, so --read-only hides it. */
export const isReadOnly = (t: Tool) => t.annotations?.readOnlyHint === true;

const text = (s: string, isError = false) => ({ content: [{ type: "text", text: s }], ...(isError ? { isError: true } : {}) });
const RO = { readOnlyHint: true, openWorldHint: false };
const APP_ARG = { app: { type: "string", description: "App id from vall_apps (tasks, files, notify, …); several: comma-separated" } };
export const EXPLORE: Tool[] = [
  { name: "vall_apps", description: "The vAll apps you can use here, with a one-line summary, how many MCP tools each has and which are loaded. Start here, then vall_enable the apps you need.",
    inputSchema: { type: "object", properties: {} }, annotations: { ...RO, title: "vAll apps" } },
  { name: "vall_find_tool", description: "Search every vAll app's tools by keyword (name and description), loaded or not. Returns <app>_<tool> names; vall_enable the app to use them.",
    inputSchema: { type: "object", properties: { query: { type: "string", description: "Words to look for, e.g. \"create task\" or \"send notification\"" }, app: { type: "string", description: "Only this app" } }, required: ["query"] },
    annotations: { ...RO, title: "Find a vAll tool" } },
  { name: "vall_enable", description: "Load an app's tools (named <app>_<tool>). The tool list changes right after.",
    inputSchema: { type: "object", properties: APP_ARG, required: ["app"] }, annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, title: "Load app tools" } },
  { name: "vall_disable", description: "Unload an app's tools to keep the tool list short.",
    inputSchema: { type: "object", properties: APP_ARG, required: ["app"] }, annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false, title: "Unload app tools" } },
  { name: "vall_use_org", description: "Switch the organization (team) every tool acts in, by its handle. Without an org: says which one is in use.",
    inputSchema: { type: "object", properties: { org: { type: "string", description: "Org handle (from vall_apps' header or `vall org list`)" } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false, title: "Switch org" } }, // every later tool that writes acts there
  { name: "vall_feedback", description: "Tell the people who build vAll what blocked you or what is missing: a tool you needed, an error you couldn't solve, an unclear answer. One thing per call: what you tried, what happened, what you expected. No customer data, no secrets.",
    inputSchema: { type: "object", properties: { message: { type: "string", maxLength: 5000, description: "What blocked you or what is missing" },
      app: { type: "string", description: "The app it is about (an id from vall_apps); vall for this server or all of vAll. Default: vall" },
      url: { type: "string", description: "The page it is about, if there is one" } }, required: ["message"] },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true, title: "Send feedback about vAll" } },
];

/** MCP versions this server speaks, newest first; a client asking for another gets the newest (the spec's negotiation). */
export const PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TOOLS_TTL = Math.max(1_000, Number(process.env.VALL_MCP_TOOLS_TTL_MS ?? 300_000));
export function createServer(o: { settings: Resolved; backend: Backend; notify: (msg: object) => void; log?: (s: string) => void }) {
  const { backend, settings } = o;
  const log = o.log ?? (() => {});
  const enabled = new Set(settings.apps);
  // An app's tool list is kept TOOLS_TTL (VALL_MCP_TOOLS_TTL_MS, default 5 min), then read again: an app deploy that adds a tool or a
  // parameter reaches a long-running session (2026-12-12: a client kept get_job without `wait` for hours). Loaded apps are re-read in
  // the background on the same beat and a changed list sends notifications/tools/list_changed.
  let lists = new Map<string, { at: number; p: Promise<Listed> }>();
  let registry: Promise<AppInfo[]> | null = null;
  let agent = ""; // the client's name, from initialize
  let routes = new Map<string, { app: string; name: string }>(); // exposed name → app + the app's own name

  const listed = (app: string) => {
    const hit = lists.get(app);
    let p = hit && Date.now() - hit.at < TOOLS_TTL ? hit.p : undefined;
    if (!p) {
      p = (async (): Promise<Listed> => {
        try {
          const tools: Tool[] = [];
          for (let cursor: string | undefined, i = 0; i < 20; i++) {
            const r = await backend.rpc(app, "tools/list", cursor ? { cursor } : {});
            tools.push(...(r?.tools ?? []));
            if (!(cursor = r?.nextCursor)) break;
          }
          return { tools };
        } catch (e) {
          lists.delete(app); // try again next time
          return { error: (e as Error).message, noMcp: e instanceof NoMcp };
        }
      })();
      lists.set(app, { at: Date.now(), p });
    }
    return p;
  };
  /** Re-reads the loaded apps' lists; true when one changed (the client is told to list again). */
  async function refresh() {
    let diff = false;
    for (const app of [...enabled]) {
      const before = lists.get(app);
      const old = before ? JSON.stringify(await before.p) : null;
      lists.delete(app);
      const now = await listed(app);
      if ("error" in now && before) { lists.set(app, before); continue; } // keep the last good list while an app is briefly down
      if (old !== JSON.stringify(now)) diff = true;
    }
    if (diff) changed();
    return diff;
  }
  if (TOOLS_TTL < 86_400_000) setInterval(() => { refresh().catch(() => {}); }, TOOLS_TTL).unref?.();
  /** The tools of one app as this server exposes them (renamed, read-only / exclude rules applied). */
  const exposed = (app: string, tools: Tool[]) => tools.map((t) => localTool(app, t))
    .filter((t) => !settings.readOnly || isReadOnly(t))
    .map((t) => ({ ...t, name: toolName(app, t.name), _orig: t.name }))
    .filter((t) => !settings.exclude.some((p) => globMatch(p, t.name) || globMatch(p, t._orig)));
  const apps = () => (registry ??= backend.apps().catch((e) => { registry = null; throw e; }));
  const appIds = (s: unknown) => String(s ?? "").split(/[\s,]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);

  async function toolsList() {
    const out: Tool[] = [...EXPLORE];
    const next = new Map<string, { app: string; name: string }>();
    for (const app of enabled) {
      const l = await listed(app);
      if ("error" in l) { log(`vall mcp: ${app}: ${l.error}`); continue; }
      for (const t of exposed(app, l.tools)) {
        const { _orig, ...tool } = t;
        if (next.has(tool.name)) continue;
        next.set(tool.name, { app, name: _orig });
        out.push(tool);
      }
    }
    routes = next;
    return { tools: out };
  }
  const changed = () => o.notify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });

  /** Signed in? Explore tools say so once instead of one error per app. */
  const signedIn = async () => { try { return (await accessToken()).org.handle; } catch (e) { throw new Error((e as Error).message); } };
  async function vallApps() {
    const org = await signedIn();
    const all = (await apps()).filter((a) => a.id);
    const got = await Promise.all(all.map(async (a) => ({ a, l: await listed(a.id) })));
    const withTools = got.filter((x) => "tools" in x.l), denied = got.filter((x) => "error" in x.l && !x.l.noMcp);
    const lines = withTools.map(({ a, l }) => {
      const n = exposed(a.id, (l as { tools: Tool[] }).tools).length;
      return `- ${a.id}${enabled.has(a.id) ? " [loaded]" : ""}: ${a.name}: ${a.summary} (${n} tool${n === 1 ? "" : "s"})`;
    });
    const none = got.filter((x) => "error" in x.l && x.l.noMcp).map((x) => x.a.id);
    return [`Org: ${org}${settings.readOnly ? " · read-only: only tools that read are listed" : ""}`,
      "Apps with tools (vall_enable {app} to load them):", ...lines,
      denied.length ? `Not available now: ${denied.map((x) => `${x.a.id} (${(x.l as any).error})`).join("; ")}` : "",
      none.length ? `No MCP tools (REST only, \`vall api <app>\`): ${none.join(", ")}` : ""].filter(Boolean).join("\n");
  }

  async function findTool(a: any) {
    const words = String(a?.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return text("Give a query, e.g. {\"query\": \"create task\"}.", true);
    await signedIn();
    const only = a?.app ? String(a.app).toLowerCase() : null;
    const ids = only ? [only] : (await apps()).map((x) => x.id);
    const hits: { score: number; line: string }[] = [];
    await Promise.all(ids.map(async (app) => {
      const l = await listed(app);
      if (!("tools" in l)) return;
      for (const t of exposed(app, l.tools)) {
        const name = t.name.toLowerCase(), desc = String(t.description ?? "").toLowerCase();
        const score = words.reduce((s, w) => s + (name.includes(w) ? 3 : 0) + (desc.includes(w) ? 1 : 0) + (app === w ? 2 : 0), 0);
        if (words.every((w) => name.includes(w) || desc.includes(w) || app === w)) hits.push({ score,
          line: `- ${t.name}${enabled.has(app) ? "" : " (vall_enable " + app + ")"}${isReadOnly({ ...t, name: t._orig }) ? " [read]" : " [write]"}: ${String(t.description ?? "").split("\n")[0]!.slice(0, 200)}` });
      }
    }));
    hits.sort((x, y) => y.score - x.score);
    return text(hits.length ? hits.slice(0, 25).map((h) => h.line).join("\n") + (hits.length > 25 ? `\n(${hits.length - 25} more: narrow the query)` : "")
      : `No tool matches "${words.join(" ")}"${only ? ` in ${only}` : ""}. vall_apps lists the apps.`);
  }

  async function enable(a: any, on: boolean) {
    const ids = appIds(a?.app);
    if (!ids.length) return text("Give an app id, e.g. {\"app\": \"tasks\"}.", true);
    const done: string[] = [], bad: string[] = [];
    for (const app of ids) {
      if (!on) { if (enabled.delete(app)) done.push(app); continue; }
      lists.delete(app); // fresh list on load (role or plan may have changed)
      const l = await listed(app);
      if ("error" in l) { bad.push(`${app}: ${l.noMcp ? "has no MCP tools (use REST: vall api " + app + ")" : l.error}`); continue; }
      enabled.add(app);
      const names = exposed(app, l.tools).map((t) => t.name);
      done.push(`${app} (${names.length}): ${names.join(", ")}`);
    }
    if (done.length) changed();
    const msg = on ? (done.length ? `Loaded ${done.join("\n")}` : "") : (done.length ? `Unloaded ${done.join(", ")}.` : "Nothing to unload.");
    return text([msg, ...bad].filter(Boolean).join("\n"), !done.length && bad.length > 0);
  }

  async function useOrg(a: any) {
    const want = String(a?.org ?? "").trim().replace(/^@/, "");
    if (!want) return text(`Org: ${await signedIn()}`);
    const prev = process.env.VALL_ORG;
    process.env.VALL_ORG = want;
    try { const t = await accessToken(); process.env.VALL_ORG = t.org.handle; }
    catch (e) { if (prev === undefined) delete process.env.VALL_ORG; else process.env.VALL_ORG = prev; return text(`Can't use ${want}: ${(e as Error).message}`, true); }
    lists = new Map(); // tools depend on the role in that org
    changed();
    return text(`Now acting in ${process.env.VALL_ORG}. Loaded apps: ${[...enabled].join(", ") || "none"}.`);
  }

  async function call(name: string, args: any, key?: unknown) {
    switch (name) {
      case "vall_apps": return text(await vallApps());
      case "vall_find_tool": return findTool(args);
      case "vall_enable": return enable(args, true);
      case "vall_disable": return enable(args, false);
      case "vall_use_org": return useOrg(args);
      case "vall_feedback": {
        const arg = (k: string) => String(args?.[k] ?? "").trim();
        if (!arg("message")) return text("Say what blocked you or what is missing (message).", true);
        return text(thanks(await sendFeedback({ message: arg("message"), app: arg("app").toLowerCase() || "vall", ...(arg("url") ? { url: arg("url") } : {}) }, { agent })));
      }
    }
    // routes are rebuilt on tools/list; a client that calls right after vall_enable without listing again still gets the new tools
    if (!routes.has(name) && enabled.size) await toolsList();
    const r = routes.get(name);
    if (!r) {
      const app = name.split("_")[0]!;
      return text(enabled.has(app) || !app ? `Unknown tool ${name}${settings.readOnly ? " (read-only: tools that write are hidden)" : ""}.`
        : `${name}: load the app first with vall_enable {"app": "${app}"}.`, true);
    }
    if (r.app === "pass" && (r.name === "request_item" || r.name === "get_agent_request")) return passAgent(r.name, args ?? {});
    if (r.app === "pass" && r.name === "ask_to_save") return passSave(args, agent);
    return backend.rpc(r.app, "tools/call", { name: r.name, arguments: args ?? {}, ...(typeof key === "string" && key ? { _meta: { idempotencyKey: key } } : {}) });
  }

  /** One JSON-RPC message from the client; resolves to the response, or null for notifications. */
  async function handle(msg: any): Promise<object | null> {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
    if (msg.id === undefined || msg.id === null) return null; // notifications (initialized, cancelled, …)
    const ok = (result: unknown) => ({ jsonrpc: "2.0", id: msg.id, result });
    try {
      switch (msg.method) {
        case "initialize": agent = String(msg.params?.clientInfo?.name ?? "").slice(0, 80); return ok({
          protocolVersion: PROTOCOLS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : PROTOCOLS[0],
          capabilities: { tools: { listChanged: true } }, serverInfo: { name: "vall", title: "vAll", version: VERSION },
          instructions: "vAll apps (tasks, files, notify, env, …) for your signed-in org. Tools load per app: vall_apps lists the apps, vall_find_tool searches every app's tools, vall_enable {app} loads one app's tools (named <app>_<tool>), vall_disable unloads. vall_use_org switches org."
            + (enabled.size ? ` Loaded at start: ${[...enabled].join(", ")}.` : ""),
        });
        case "ping": return ok({});
        case "tools/list": return ok(await toolsList());
        case "tools/call": {
          const name = String(msg.params?.name ?? "");
          try { return ok(await call(name, msg.params?.arguments, msg.params?._meta?.idempotencyKey)); }
          catch (e) { return ok(text(e instanceof CliError || e instanceof Error ? `${name}: ${e.message}` : String(e), true)); }
        }
        case "resources/list": return ok({ resources: [] });
        case "prompts/list": return ok({ prompts: [] });
        default: return { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } };
      }
    } catch (e) {
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: (e as Error).message } };
    }
  }
  return { handle, enabled, refresh };
}

// ---- the real backend: the registry + each app's /mcp with the session's access token ----
const REGISTRY = () => process.env.VALL_REGISTRY_URL ?? "https://ui.vall.fyi/registry.json";
let rpcId = 0;
// A tool call whose answer got lost (an app being updated, a dropped connection) is sent again with the same key: an app that says
// `x-idempotency: mcp` does it once and gives the first answer. Other apps' calls aren't repeated: nobody knows if the first one worked.
const repeats = new Set<string>(), WAIT = () => Number(process.env.VALL_MCP_RETRY_MS ?? 2000), LOST = [502, 503, 504, 520, 521, 522, 523, 524, 530];
class Lost extends Error {}
const busy = (r: any) => r?.isError === true && /"still_running"/.test(String(r.content?.[0]?.text ?? ""));
export const httpBackend: Backend = {
  async apps() {
    const r = await fetch(REGISTRY(), { headers: { "user-agent": `vall/${VERSION}` }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`${REGISTRY()}: HTTP ${r.status}`);
    const j = (await r.json()) as { apps: any[] };
    return j.apps.filter((a) => a.available !== false).map((a) => ({ id: String(a.id), name: String(a.name ?? a.id), summary: String(a.summary ?? a.tagline ?? "") }));
  },
  async rpc(app, method, params) {
    if (method !== "tools/call") return send(app, method, params);
    const p = params as { _meta?: Record<string, unknown> } | undefined;
    const keyed = { ...p, _meta: { ...p?._meta, idempotencyKey: p?._meta?.idempotencyKey ?? crypto.randomUUID() } };
    for (let i = 0; ; i++) {
      try {
        const r = await send(app, method, keyed);
        if (i === 0 || i >= 8 || !busy(r)) return r; // the first one is still at it: its answer comes
      } catch (e) {
        if (!(e instanceof Lost) || i >= 3 || !repeats.has(app)) throw e;
      }
      await Bun.sleep(WAIT() * Math.min(i + 1, 4));
    }
  },
};

/** One request to an app's /mcp. */
async function send(app: string, method: string, params?: unknown): Promise<any> {
    const url = `${appUrl(app)}/mcp`;
    const parse = async (res: Response) => {
      const body = await res.text();
      let j: any = null;
      if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        for (const line of body.split("\n")) if (line.startsWith("data:")) { try { const x = JSON.parse(line.slice(5)); if (x.id !== undefined) j = x; } catch {} }
      } else { try { j = JSON.parse(body); } catch {} }
      return j;
    };
    let res!: Response, j: any = null;
    for (const force of [false, true]) {
      const t = await accessToken(force); // throws "Not signed in" / revoked
      try {
        res = await fetch(url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(method === "tools/list" ? 15_000 : 300_000),
          headers: { authorization: `Bearer ${t.token}`, "content-type": "application/json", accept: "application/json, text/event-stream",
            "mcp-protocol-version": "2025-06-18", "user-agent": `vall/${VERSION} mcp` },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: params ?? {} }) });
        if (res.headers.get("x-idempotency") === "mcp") repeats.add(app);
        j = await parse(res);
      } catch (e) { throw new ((e as Error).name === "TimeoutError" ? Error : Lost)(`can't reach ${appUrl(app)}: ${(e as Error).message}`); }
      // An app without MCP refuses bearer tokens outside its documented REST routes (401 naming openapi.json): no retry.
      if (res.status === 401 && /openapi\.json/.test(String(j?.error?.message ?? ""))) throw new NoMcp(`${app} has no MCP endpoint`);
      if (res.status !== 401) break; // a cached token can be revoked: get a fresh one once
    }
    if (res.status === 404 || res.status === 405 || (res.status >= 300 && res.status < 400) || (res.ok && !j)) throw new NoMcp(`${app} has no MCP endpoint`);
    if (!res.ok || !j) {
      const m = j?.error?.message ?? (typeof j?.error === "string" ? j.error : null) ?? `HTTP ${res.status}`;
      if (LOST.includes(res.status) && !j) throw new Lost(m);
      throw new Error(res.status === 403 ? `no access to ${app} in this org (${m})` : res.status === 401 ? `${m} (run \`vall login\` if this keeps happening)` : m);
    }
    if (j.error) throw new Error(j.error.message ?? `JSON-RPC error ${j.error.code}`);
    return j.result;
}

/** Runs the server on stdin/stdout (newline-delimited JSON-RPC) until stdin closes. */
export async function serveStdio(settings: Resolved, backend: Backend = httpBackend) {
  const write = (m: object) => process.stdout.write(JSON.stringify(m) + "\n");
  const log = (s: string) => process.stderr.write(s + "\n");
  const s = createServer({ settings, backend, notify: write, log });
  let buf = "", pending = 0;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  let ended = false;
  const finish = () => { if (ended && pending === 0) resolveDone(); };
  const one = async (line: string) => {
    let msg: any;
    try { msg = JSON.parse(line); } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); return; }
    const msgs = Array.isArray(msg) ? msg : [msg];
    const out = (await Promise.all(msgs.map(s.handle))).filter(Boolean) as object[];
    if (out.length) write(Array.isArray(msg) ? out : out[0]!);
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buf += chunk;
    for (let i; (i = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      pending++;
      one(line).catch((e) => log(`vall mcp: ${(e as Error).message}`)).finally(() => { pending--; finish(); });
    }
  });
  // a last message without a trailing newline (printf '%s' "$msg" | vall mcp) still gets its answer
  process.stdin.on("end", () => {
    const line = buf.trim(); buf = "";
    if (line) { pending++; one(line).catch((e) => log(`vall mcp: ${(e as Error).message}`)).finally(() => { pending--; finish(); }); }
    ended = true; finish();
  });
  await done;
}
