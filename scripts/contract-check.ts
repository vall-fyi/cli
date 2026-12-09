// Contract check across every vAll app (owner 2026-12-08): /openapi.json serves and parses (OpenAPI 3.1 with paths), and every
// MCP tool has annotations (readOnlyHint set; destructiveHint on tools that delete). Uses the signed-in `vall login` session.
// bun scripts/contract-check.ts [app…]   → prints one line per app, exits 1 on any failure.
import { httpBackend, NoMcp } from "../src/mcp/server";

const only = process.argv.slice(2);
const apps = (await httpBackend.apps()).filter((a) => !only.length || only.includes(a.id));
const base = (id: string) => (process.env.VALL_APP_URL_TEMPLATE ?? "https://{app}.vall.fyi").replace("{app}", id);
let bad = 0;
await Promise.all(apps.map(async (a) => {
  const errs: string[] = [];
  let ops = 0, tools = 0;
  try {
    const r = await fetch(`${base(a.id)}/openapi.json`, { signal: AbortSignal.timeout(15_000) });
    const j: any = r.ok ? await r.json().catch(() => null) : null;
    if (!j) errs.push(`openapi.json HTTP ${r.status}`);
    else if (!/^3\.1\./.test(String(j.openapi)) || !j.paths || !j.servers?.length) errs.push("openapi.json isn't OpenAPI 3.1 with servers + paths");
    else ops = Object.values(j.paths).reduce((n: number, p: any) => n + Object.keys(p).length, 0);
  } catch (e) { errs.push(`openapi.json ${(e as Error).message}`); }
  try {
    const res = await httpBackend.rpc(a.id, "tools/list", {}) as { tools: any[] };
    tools = res.tools.length;
    if (!tools) errs.push("MCP lists no tools");
    for (const t of res.tools) {
      const an = t.annotations ?? {};
      if (typeof an.readOnlyHint !== "boolean") errs.push(`${t.name}: no readOnlyHint`);
      else if (!an.readOnlyHint && /^(delete|remove|revoke|purge|destroy|archive)_/.test(t.name) && an.destructiveHint !== true) errs.push(`${t.name}: deletes but no destructiveHint`);
    }
  } catch (e) { errs.push(e instanceof NoMcp ? "no MCP endpoint" : `MCP ${(e as Error).message}`); }
  if (errs.length) bad++;
  console.log(`${errs.length ? "FAIL" : "ok  "} ${a.id.padEnd(9)} ops=${ops} tools=${tools}${errs.length ? " · " + errs.slice(0, 6).join("; ") + (errs.length > 6 ? ` (+${errs.length - 6})` : "") : ""}`);
}));
console.log(`${apps.length - bad}/${apps.length} apps pass`);
process.exit(bad ? 1 : 0);
