// vall review: AI review of a pull request (or a whole-repository audit) from the terminal or a coding agent, with a severity
// gate for CI. Queues through Review's public API (POST /api/v1/reviews, /api/v1/audits), waits, prints the findings.
import { parse, has, str } from "../core/args";
import { writeFile } from "node:fs/promises";
import { api, errorText, request } from "../core/http";
import { cut, die, info, json, log, table } from "../core/out";
import { readText, run } from "../core/sys";

const HELP = `vall review <owner/name> <pr> | <pull or merge request URL>   review a GitHub/Bitbucket/Azure DevOps PR or GitLab MR, wait, print findings
    [--depth quick|standard|deep] [--full] [--ai manual|own:<provider>:<model>] [--gate critical|major|minor|nit]
    [--no-wait] [--timeout seconds]
vall review audit <owner/name> [--ref branch|tag|sha] [--gate severity] [-o report.md] [--no-wait]
                                                       audit a whole repository (one a day; counts as a review)
vall review local [-r owner/name] [--staged] [--no-untracked] [--base branch] [--title text] [--diff-file path|-]
    [--gate severity] [--no-wait]                     review uncommitted changes (git diff HEAD + new files) before
                                                       you commit; nothing is posted to GitHub (counts as a review)
vall review show <review id>                           one review or audit with its findings
vall review list [-r owner/name] [--pr n]              recent reviews
vall review audits [-r owner/name]                     recent audits
vall review findings [-r owner/name] [--severity s] [--status open|fixed|dismissed]
vall review repos                                      connected repositories

--gate exits 1 when open findings at or above that severity remain, or when the code wasn't reviewed (skipped, cancelled); for CI and agents.
--timeout (seconds, default 1800): still running then → exit 3 (vall review show <id> picks it up later).`;

export const SEVERITIES = ["nit", "minor", "major", "critical"];
const DONE = new Set(["done", "skipped", "failed", "cancelled"]);

/** "owner/name 42", "owner/name#42", "group/sub/project!42", a GitHub, Bitbucket or Azure DevOps pull request URL or a GitLab merge request URL → { repo, pr }. */
export function prTarget(a?: string, b?: string): { repo: string; pr: number } | null {
  const m = /^(?:https?:\/\/github\.com\/)?([\w.-]+\/[\w.-]+?)(?:\/pull\/|#)(\d+)(?:[/?#].*)?$/i.exec(a ?? "");
  if (m) return { repo: m[1]!, pr: Number(m[2]) };
  const bb = /^https?:\/\/(?:www\.)?bitbucket\.org\/([\w.-]+\/[\w.-]+)\/pull-requests\/(\d+)(?:[/?#].*)?$/i.exec(a ?? "");
  if (bb) return { repo: bb[1]!, pr: Number(bb[2]) };
  // Azure DevOps: organization/project/repository (names may hold spaces, %20 in links)
  const az = /^https?:\/\/dev\.azure\.com\/([^/\s]+)\/([^/\s]+)\/_git\/([^/\s?#]+)\/pullrequest\/(\d+)(?:[/?#].*)?$/i.exec(a ?? "")
    ?? /^https?:\/\/([^./\s]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/\s]+)\/_git\/([^/\s?#]+)\/pullrequest\/(\d+)(?:[/?#].*)?$/i.exec(a ?? "");
  if (az) { try { return { repo: `${decodeURIComponent(az[1]!).toLowerCase()}/${decodeURIComponent(az[2]!)}/${decodeURIComponent(az[3]!)}`, pr: Number(az[4]) }; } catch { return null; } }
  const g = /^https?:\/\/[^/\s]+\/([\w.-]+(?:\/[\w.-]+)+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/i.exec(a ?? "") ?? /^([\w.-]+(?:\/[\w.-]+)+)!(\d+)$/.exec(a ?? "");
  if (g) return { repo: g[1]!, pr: Number(g[2]) };
  if (a && /^[\w.-]+(?:\/[\w.-]+)+$/.test(a) && b && /^[1-9][0-9]*$/.test(b)) return { repo: a, pr: Number(b) };
  return null;
}
/** A git remote URL (https, ssh, git@) → "owner/name" on GitHub, "group/sub/project" on GitLab or another host, or null. */
export function remoteRepo(url: string): string | null {
  // Azure DevOps: https://[user@]dev.azure.com/org/project/_git/repo, git@ssh.dev.azure.com:v3/org/project/repo, org.visualstudio.com
  const az = /^https:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/\s]+)\/([^/\s]+)\/_git\/([^/\s]+?)\/?$/i.exec(url.trim())
    ?? /^(?:[^@/\s]+@)?(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com):v3\/([^/\s]+)\/([^/\s]+)\/([^/\s]+?)\/?$/i.exec(url.trim())
    ?? /^https:\/\/(?:[^@/]+@)?([^./\s]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/\s]+)\/_git\/([^/\s]+?)\/?$/i.exec(url.trim());
  if (az) { try { return `${decodeURIComponent(az[1]!).toLowerCase()}/${decodeURIComponent(az[2]!)}/${decodeURIComponent(az[3]!)}`; } catch { return null; } }
  const m = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (m) return m[1]!;
  const g = /^(?:https?:\/\/(?:[^@/]+@)?[^/:\s]+(?::\d+)?\/|[\w.-]+@[^:\s]+:|ssh:\/\/[^/\s]+\/)([\w.-]+(?:\/[\w.-]+)+?)(?:\.git)?\/?$/i.exec(url.trim());
  return g ? g[1]!.replace(/\.git$/, "") : null;
}
const MAX_UNTRACKED = 200_000;
/** The working copy's changes as one unified diff: `git diff HEAD` (or `--cached`), plus new untracked text files. */
export function localDiff(o: { staged: boolean; untracked: boolean; /** gets the new files that are left out, with the reason */ left?: string[] }): string {
  if (run(["git", "rev-parse", "--is-inside-work-tree"]).out.trim() !== "true") throw new Error("Not inside a git repository.");
  const top = run(["git", "rev-parse", "--show-toplevel"]).out.replace(/\n$/, ""); // from a folder, ls-files knows only that folder
  const git = (...a: string[]) => run(["git", "-c", "core.quotePath=off", "-C", top, ...a]);
  const head = git("rev-parse", "--verify", "HEAD").ok;
  const base = head ? "HEAD" : git("hash-object", "-t", "tree", "/dev/null").out.trim(); // no commit yet: git's empty tree
  const plain = ["--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"]; // whatever this person's git is set to
  const d = git("diff", o.staged ? "--cached" : base, ...plain);
  let out = d.out;
  if (o.untracked && !o.staged) {
    const files = git("ls-files", "--others", "--exclude-standard", "-z").out.split("\0").filter(Boolean);
    if (files.length > 300) o.left?.push(`${files.length - 300} new files after the first 300`);
    for (const f of files.slice(0, 300)) {
      const u = git("diff", "--no-index", ...plain, "--", "/dev/null", f); // exits 1 when there is a difference
      const bin = /^Binary files .* differ$/m.test(u.out) && !u.out.includes("\n@@ ");
      if (bin || u.out.length > MAX_UNTRACKED) o.left?.push(`${f} (${bin ? "binary" : `over ${MAX_UNTRACKED / 1000} KB`})`);
      else out += (out && !out.endsWith("\n") ? "\n" : "") + u.out;
    }
  }
  return out;
}
/** Open findings at or above `gate` (posted ones; filtered findings never count). */
export function gateHits(findings: any[], gate: string) {
  const floor = SEVERITIES.indexOf(gate);
  return findings.filter((f) => f.status === "open" && f.posted !== "filtered" && SEVERITIES.indexOf(f.severity) >= floor);
}
const sevRank = (f: any) => -SEVERITIES.indexOf(f.severity);
function printFindings(fs: any[]) {
  const shown = fs.filter((f) => f.posted !== "filtered").sort((a, b) => sevRank(a) - sevRank(b));
  if (!shown.length) return log("No findings.");
  for (const f of shown) log(`${f.severity.toUpperCase().padEnd(8)} ${f.path}${f.line ? `:${f.line}` : ""}  ${f.title}${f.status !== "open" ? ` (${f.status})` : ""}`);
}

async function wait(path: string, timeoutS: number) {
  const t = Date.now();
  let told = "";
  for (;;) {
    const x = await api("review", "GET", path);
    if (DONE.has(x.status)) return x;
    if (x.status !== told) {
      told = x.status;
      info(x.status === "waiting" ? `waiting for a Manual reply (AI task ${x.aiTask ?? "?"}: answer it in Org → AI or with your agent)` : `${x.status}…`);
    }
    if (Date.now() - t > timeoutS * 1000) return die(`still ${x.status} after ${timeoutS}s (id ${x.id}); vall review show ${x.id}`, 3);
    await new Promise((r) => setTimeout(r, 3000));
  }
}
function finish(x: any, gate: string | undefined, asJson: boolean) {
  if (asJson) json(x);
  else {
    log(`${x.repo}${x.prNumber ? `#${x.prNumber}` : ""}: ${x.status}${x.outcome ? `, ${x.outcome}` : ""}${x.mergeRisk || x.risk ? ` · risk ${x.mergeRisk ?? x.risk}` : ""}`);
    if (x.error) log(`error: ${x.error}`);
    if (x.summary) log(`\n${x.summary}\n`);
    printFindings(x.findingList ?? []);
  }
  if (x.status === "failed") process.exitCode = 1;
  if (gate && x.status !== "done") { info(`gate: not reviewed (${x.status}${x.error ? `: ${x.error}` : ""})`); process.exitCode = 1; } // skipped, cancelled, still running: nobody read this code
  else if (gate) {
    if (x.leftOut?.length) info(`gate: not part of this review: ${x.leftOut.join(", ")}`);
    const hits = gateHits(x.findingList ?? [], gate);
    if (hits.length) { info(`gate: ${hits.length} open finding${hits.length === 1 ? "" : "s"} at ${gate} or above`); process.exitCode = 1; }
  }
}

export async function review(argv: string[]) {
  const p = parse(argv, { bool: ["full", "no-wait", "staged", "no-untracked"], alias: { r: "repo", o: "out" }, cmds: { "repos show": "", "list ls": "repo pr", audits: "repo", findings: "repo severity status category",
    local: "repo staged no-untracked base title diff-file gate no-wait timeout depth ai", audit: "ref gate out no-wait timeout", "": "depth full ai gate no-wait timeout" } });
  const [cmd, a, b] = p._;
  if (has(p, "help") || !cmd) return log(HELP);
  const gate = str(p, "gate");
  if (gate && !SEVERITIES.includes(gate)) return die("--gate is critical, major, minor or nit", 2);
  if (gate && has(p, "no-wait")) return die("--gate needs the result: leave out --no-wait.", 2);
  const timeout = Number(str(p, "timeout") ?? 1800); // "30s" was NaN: the wait never timed out (a CI job hung)
  if (!(timeout > 0)) return die("--timeout takes seconds, like 600.", 2);
  const enc = encodeURIComponent;
  switch (cmd) {
    case "repos": {
      const r = await api("review", "GET", "/repos");
      return has(p, "json") ? json(r.data) : table(r.data.map((x: any) => [x.fullName, x.paused ? "paused" : "active", x.reviews, x.settings?.depth ?? ""]), ["REPOSITORY", "STATE", "REVIEWS", "DEPTH"]);
    }
    case "list": case "ls": {
      const r = cut(await api("review", "GET", "/reviews", { query: { repo: str(p, "repo"), pr: str(p, "pr"), limit: 30 } }), "narrow it with --repo or --pr");
      return has(p, "json") ? json(r.data) : table(r.data.map((x: any) => [x.id, `${x.repo}#${x.prNumber}`, x.status, x.findings ?? "", x.mergeRisk ?? "", String(x.createdAt).slice(0, 16).replace("T", " ")]),
        ["ID", "PULL REQUEST", "STATUS", "FINDINGS", "RISK", "CREATED"]);
    }
    case "audits": {
      const r = await api("review", "GET", "/audits", { query: { repo: str(p, "repo") } });
      return has(p, "json") ? json(r.data) : table(r.data.map((x: any) => [x.id, x.repo, x.ref ?? "", x.status, x.risk ?? "", `${x.findings} (${x.critical} critical)`, String(x.createdAt).slice(0, 16).replace("T", " ")]),
        ["ID", "REPOSITORY", "REF", "STATUS", "RISK", "FINDINGS", "CREATED"]);
    }
    case "findings": {
      const r = cut(await api("review", "GET", "/findings", { query: { repo: str(p, "repo"), severity: str(p, "severity"), status: str(p, "status"), category: str(p, "category"), limit: 50 } }), "narrow it with --repo, --severity, --status or --category");
      return has(p, "json") ? json(r.data) : table(r.data.map((f: any) => [f.severity, f.status, f.prNumber ? `${f.repo}#${f.prNumber}` : `${f.repo} audit`, `${f.path}${f.line ? `:${f.line}` : ""}`, f.title]),
        ["SEVERITY", "STATUS", "WHERE", "FILE", "TITLE"]);
    }
    case "local": {
      let repo = str(p, "repo");
      if (!repo) {
        const url = run(["git", "remote", "get-url", "origin"]).out.trim();
        repo = remoteRepo(url) ?? undefined;
        if (!repo) return die("No GitHub origin remote here. Pass the connected repository: vall review local -r owner/name", 2);
      }
      const file = str(p, "diff-file");
      let diff: string; const left: string[] = [];
      try { diff = file ? await readText(file) : localDiff({ staged: has(p, "staged"), untracked: !has(p, "no-untracked"), left }); }
      catch (e) { return die((e as Error).message, 2); }
      if (left.length) info(`left out of the review: ${left.slice(0, 20).join(", ")}${left.length > 20 ? ` and ${left.length - 20} more` : ""}`);
      if (!diff.trim()) { if (left.length && gate) return die("Nothing was reviewed: every change was left out."); log("No changes to review."); return; }
      const depth = str(p, "depth");
      if (depth && !["quick", "standard", "deep"].includes(depth)) return die("--depth is quick, standard or deep", 2);
      const branch = run(["git", "rev-parse", "--abbrev-ref", "HEAD"]).out.trim();
      const q = await api("review", "POST", "/diff-reviews", { body: { repo, diff, title: str(p, "title") ?? (branch && branch !== "HEAD" ? `Local changes on ${branch}` : "Local changes"),
        ...(str(p, "base") ? { base: str(p, "base") } : {}), ...(depth ? { depth } : {}), ...(str(p, "ai") ? { ai: str(p, "ai") } : {}) } });
      info(`local review queued: ${q.url}`);
      if (has(p, "no-wait")) return has(p, "json") ? json(q) : log(q.id);
      const x = await wait(`/diff-reviews/${enc(q.id)}`, timeout);
      return finish({ ...x, ...(left.length ? { leftOut: left } : {}), findingList: (x.findings ?? []).map((f: any) => ({ ...f, status: "open", posted: "local" })) }, gate, has(p, "json"));
    }
    case "show": {
      if (!a) return die("vall review show <review id>", 2);
      const x = await api("review", "GET", `/reviews/${enc(a)}`);
      if (x.kind === "local") { const d = await api("review", "GET", `/diff-reviews/${enc(a)}`); return finish({ ...d, findingList: (d.findings ?? []).map((f: any) => ({ ...f, status: "open", posted: "local" })) }, gate, has(p, "json")); }
      return finish(x.prNumber === 0 ? await api("review", "GET", `/audits/${enc(a)}`) : x, gate, has(p, "json"));
    }
    case "audit": {
      if (!a || !/^[\w.-]+\/[\w.-]+$/.test(a)) return die("vall review audit <owner/name> [--ref main]", 2);
      const q = await api("review", "POST", "/audits", { body: { repo: a, ...(str(p, "ref") ? { ref: str(p, "ref") } : {}) } });
      info(`audit queued: ${q.url}`);
      if (has(p, "no-wait")) return has(p, "json") ? json(q) : log(q.id);
      const x = await wait(`/audits/${enc(q.id)}`, timeout);
      const out = str(p, "out");
      if (out && x.status === "done") {
        const res = await request("review", "GET", `/audits/${enc(q.id)}`, { query: { format: "markdown" }, headers: { accept: "text/markdown" } });
        if (!res.ok) return die(`The audit is done, its report couldn't be read: ${await errorText("review", res)}\nvall review show ${q.id} has the findings.`, 1);
        await writeFile(out, Buffer.from(await res.arrayBuffer()));
        info(`report: ${out}`);
      }
      return finish(x, gate, has(p, "json"));
    }
    default: {
      const t = prTarget(cmd, a);
      if (!t) return die(`Unknown command "${cmd}".\n\n${HELP}`, 2);
      const depth = str(p, "depth");
      if (depth && !["quick", "standard", "deep"].includes(depth)) return die("--depth is quick, standard or deep", 2);
      const q = await api("review", "POST", "/reviews", { body: { repo: t.repo, prNumber: t.pr, mode: has(p, "full") ? "full" : "incremental", ...(depth ? { depth } : {}), ...(str(p, "ai") ? { ai: str(p, "ai") } : {}) } });
      if (has(p, "no-wait")) return has(p, "json") ? json(q) : log(q.id);
      info(`review queued (${q.id})`);
      return finish(await wait(`/reviews/${enc(q.id)}`, timeout), gate, has(p, "json"));
    }
  }
}
