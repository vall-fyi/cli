// vall cron: jobs and heartbeats on cron.vall.fyi (/api/v1). `sync` puts this machine's crontab under heartbeats (like
// `cronitor sync`): each line gets a heartbeat (slug from its command, updated on the next sync) and comes back wrapped in
// pings. `exec` wraps one command: /start, then its exit code with the end of its output.
import { parse, has, str, whole } from "../core/args";
import { api } from "../core/http";
import { die, info, json, log, table } from "../core/out";
import { sleep } from "../core/sys";

const HELP = `vall cron <command>

  ls [--env e] [--project p] [--tag t]      jobs and heartbeats
  run <job id>                              run a job now
  sync [--env e] [--project p] [--tz zone] [--grace seconds] [--file crontab] [--apply]
                                            a heartbeat per line of crontab -l (updated on the next sync); prints the
                                            wrapped crontab, --apply installs it with crontab -
  exec <slug | heartbeat id | ping URL> [--env e] -- <command…>
                                            run a command, ping /start, then its exit code and the last 100 KB of output;
                                            the command also runs when Cron can't be reached
  projects                                  vAll Env projects, their environments and your role

Wrapping without vall: curl -fsSL https://cron.vall.fyi/wrap.sh -o /usr/local/bin/vall-cron-wrap (sh + curl).
In CI and on servers: VALL_CRON_API_KEY=vk_live_… (Cron → Settings → API keys). Global: --json prints raw JSON.`;

/** The last `max` bytes of what a stream wrote, passed through to `to` as it comes. */
async function tee(stream: ReadableStream<Uint8Array>, to: NodeJS.WriteStream, keep: Uint8Array[], max: number) {
  let size = 0;
  for await (const chunk of stream) {
    to.write(chunk);
    keep.push(chunk); size += chunk.length;
    while (size - (keep[0]?.length ?? 0) > max && keep.length > 1) size -= keep.shift()!.length;
  }
}
/** A ping URL from a slug, heartbeat id or URL (slugs and ids are looked up with the API, so no ping key is needed). */
export async function pingUrlOf(target: string, env?: string) {
  if (/^https?:\/\//.test(target)) return target.replace(/\/+$/, "");
  const r = await api("cron", "GET", "/heartbeats", { query: { env }, signal: AbortSignal.timeout(10_000) });
  const h = r.data.find((x: any) => x.id === target || x.gid === target || x.slug === target) ?? r.data.find((x: any) => x.name === target);
  if (!h) return die(`No heartbeat "${target}"${env ? ` in ${env}` : ""}. vall cron ls lists them.`, 1);
  if (!h.pingUrl) return die(`This key can only read, so it isn't given the ping address of "${target}". Use a key that can change heartbeats, or the ping URL itself.`, 1);
  return h.pingUrl as string;
}
/** Appends `path` before any query string: https://…/ping/T?env=prod + /start → https://…/ping/T/start?env=prod */
export const withPath = (url: string, path: string, rid?: string) => {
  const u = new URL(url);
  u.pathname = `${u.pathname.replace(/\/+$/, "")}${path}`;
  if (rid) u.searchParams.set("rid", rid);
  return u.toString();
};
/** One ping; the one at the end gets three tries, since a lost one raises a false alarm (or hides a failure until the grace time is over). */
async function ping(url: string, body?: Uint8Array, tries = 1) {
  for (let i = 1; ; i++) {
    const said = await fetch(url, { method: body ? "POST" : "GET", body: body as BodyInit | undefined, signal: AbortSignal.timeout(10_000) })
      .then((r) => r.ok ? null : { why: `ping answered ${r.status}`, again: r.status >= 500 || r.status === 429 }, (e) => ({ why: `ping failed: ${(e as Error).message}`, again: true }));
    if (!said) return;
    if (!said.again || i >= tries) return info(`vall cron: ${said.why}`);
    await sleep(i * 1000);
  }
}
const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;

export async function cron(argv: string[]) {
  const p = parse(argv, { bool: ["apply"], alias: { e: "env", p: "project", t: "tag" }, cmds: { "ls list": "env project tag", "run projects": "", sync: "env project tz grace file apply", exec: "env" } });
  const [cmd, a1] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  const out = (x: unknown, text: () => void) => (has(p, "json") ? json(x) : text());
  const where = { env: str(p, "env"), project: str(p, "project"), tag: str(p, "tag") };
  switch (cmd) {
    case "ls": case "list": {
      const [jobs, hbs] = await Promise.all([api("cron", "GET", "/jobs", { query: where }), api("cron", "GET", "/heartbeats", { query: where })]);
      return out({ jobs: jobs.data, heartbeats: hbs.data }, () => {
        const rows = [...jobs.data.map((j: any) => ["job", j.id, j.name, j.environment ?? "", j.schedule, j.enabled ? j.lastStatus ?? "new" : "paused"]),
          ...hbs.data.map((h: any) => ["heartbeat", h.id, h.name, h.environment ?? "", h.schedule ?? `every ${h.periodSec}s`, h.state])];
        return rows.length ? table(rows, ["KIND", "ID", "NAME", "ENV", "SCHEDULE", "STATE"]) : log("No jobs or heartbeats.");
      });
    }
    case "run": {
      const r = await api("cron", "POST", `/jobs/${encodeURIComponent(a1 ?? die("vall cron run <job id>", 2))}/run`);
      return out(r, () => log(`Run ${r.id} queued`));
    }
    case "projects": {
      const r = await api("cron", "GET", "/projects");
      return out(r.data, () => r.data.length ? table(r.data.map((x: any) => [x.slug, x.environments.join(", "), x.restricted ? "restricted" : "open", x.role]), ["PROJECT", "ENVIRONMENTS", "ACCESS", "YOU"]) : log("No projects in vAll Env."));
    }
    case "sync": {
      const file = str(p, "file");
      let text: string;
      if (file) text = await Bun.file(file).text();
      else {
        const r = Bun.spawnSync(["crontab", "-l"], { stderr: "pipe" });
        if (r.exitCode !== 0 && !/no crontab/i.test(r.stderr.toString())) return die(`crontab -l failed: ${r.stderr.toString().trim()}`, 1);
        text = r.stdout.toString();
      }
      if (!text.trim()) return die("The crontab is empty: nothing to sync.", 1);
      const tz = str(p, "tz") ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
      const r = await api("cron", "POST", "/heartbeats/import", { body: { crontab: text, sync: true, timezone: tz, environment: where.env, project: where.project,
        graceSec: whole(p, "grace") } });
      // Lines that aren't jobs (comments, VAR=…, @reboot, skipped ones) stay as they were; job lines are replaced in place.
      const byLine = new Map<number, string>(r.crontab.trim().split("\n").map((l: string, i: number) => [r.data[i].line, l]));
      const merged = text.replace(/\n$/, "").split("\n").map((l, i) => byLine.get(i + 1) ?? l).join("\n") + "\n";
      for (const s of r.skipped) info(`line ${s.line} skipped: ${s.reason}`);
      if (!has(p, "apply")) return out({ ...r, crontab: merged }, () => { info(`${r.data.length} heartbeats synced. Install with --apply, or:`); log(merged.trimEnd()); });
      if (file) { await Bun.write(file, merged); return out({ ...r, crontab: merged, file }, () => info(`${r.data.length} heartbeats synced; ${file} rewritten.`)); }
      const w = Bun.spawnSync(["crontab", "-"], { stdin: new TextEncoder().encode(merged), stderr: "pipe" });
      if (w.exitCode !== 0) return die(`crontab - failed: ${w.stderr.toString().trim()}`, 1);
      return out({ ...r, crontab: merged, installed: true }, () => info(`${r.data.length} heartbeats synced; crontab installed.`));
    }
    case "exec": {
      if (!a1 || !p.rest?.length) return die("vall cron exec <slug | heartbeat id | ping URL> -- <command…>", 2);
      // The command comes first: a job that can't be watched (Cron away, a revoked key, a renamed heartbeat) still runs.
      const rid = crypto.randomUUID();
      const slugEnv = await pingUrlOf(a1, where.env).then((url) => { new URL(url);
        return where.env && /\/ping\/pk_/.test(url) && !url.includes("env=") ? `${url}${url.includes("?") ? "&" : "?"}env=${where.env}` : url; })
        .catch((e) => { info(`vall cron: ${(e as Error).message}\nvall cron: running the command without pings`); return null; });
      if (slugEnv) await ping(withPath(slugEnv, "/start", rid));
      let code: number, got: keyof typeof SIGNALS | null = null;
      const keep: Uint8Array[] = [], off: (() => void)[] = [];
      try {
        const child = Bun.spawn(p.rest, { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
        for (const s of Object.keys(SIGNALS) as (keyof typeof SIGNALS)[]) { const h = () => { got = s; child.kill(s); }; process.on(s, h); off.push(() => process.off(s, h)); } // a stopped job: the command is told, and the end is pinged
        await Promise.all([tee(child.stdout, process.stdout, keep, 100_000), tee(child.stderr, process.stderr, keep, 100_000)]);
        code = await child.exited;
        if (child.signalCode) code = 128 + (SIGNALS[child.signalCode as keyof typeof SIGNALS] ?? (child.signalCode === "SIGKILL" ? 9 : 1));
      } catch (e) { info(`vall cron: can't run ${p.rest[0]}: ${(e as Error).message}`); code = 127; }
      if (got && code === 0) code = 128 + SIGNALS[got]; // stopped halfway isn't done, however quietly the command ended
      const body = Buffer.concat(keep);
      if (slugEnv) await ping(withPath(slugEnv, `/${Math.min(255, Math.max(0, code))}`, rid), body.subarray(Math.max(0, body.length - 100_000)), 3);
      off.forEach((f) => f());
      process.exitCode = code;
      return;
    }
    default: return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
  }
}
