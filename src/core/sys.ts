// Runtime helpers on node: APIs only, so the code `vall-env` shares with `vall` also runs on Node ≥ 18 (the npm bundle),
// not just Bun.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The full path of a program on PATH, or null. */
export function which(cmd: string): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const f = join(dir, cmd + ext);
      try { if (existsSync(f) && statSync(f).isFile()) return f; } catch {}
    }
  }
  return null;
}

/** Runs a program to completion; ok = exit 0. Never throws. */
export function run(cmd: string[], stdin?: string): { ok: boolean; out: string } {
  try {
    const p = spawnSync(cmd[0]!, cmd.slice(1), { input: stdin, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: process.env });
    return { ok: p.status === 0, out: p.stdout?.toString() ?? "" };
  } catch { return { ok: false, out: "" }; }
}

/** Starts a program in the background, detached from this process's output. */
export function launch(cmd: string[]) {
  try { spawn(cmd[0]!, cmd.slice(1), { stdio: "ignore", detached: true }).unref(); return true; } catch { return false; }
}

/** A file's text, or stdin's for "-". */
export async function readText(path: string): Promise<string> {
  if (path !== "-") return readFileSync(path, "utf8");
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks).toString("utf8");
}

/** Runs a command with stdio inherited, forwarding Ctrl-C / SIGTERM; resolves to its exit code (128+n for a signal). */
export function exec(cmd: string[], env: Record<string, string | undefined>): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd[0]!, cmd.slice(1), { stdio: "inherit", env });
    const fwd = (s: NodeJS.Signals) => () => { try { child.kill(s); } catch {} };
    const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((s) => [s, fwd(s)] as const);
    for (const [s, h] of handlers) process.on(s, h);
    child.on("error", (e) => { for (const [s, h] of handlers) process.off(s, h); reject(e); });
    child.on("exit", (code, sig) => {
      for (const [s, h] of handlers) process.off(s, h);
      const n: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };
      resolve(code ?? 128 + (sig ? n[sig] ?? 1 : 1));
    });
  });
}
