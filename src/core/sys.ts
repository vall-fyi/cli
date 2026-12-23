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

/** A file's bytes, or stdin's for "-". */
async function readBytes(path: string): Promise<Buffer> {
  if (path !== "-") return readFileSync(path);
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(Buffer.from(c));
  return Buffer.concat(chunks);
}
/** A file's text, or stdin's for "-". */
export const readText = async (path: string) => (await readBytes(path)).toString("utf8");
/** The same for secrets: UTF-8 or UTF-16 (Windows PowerShell's `>`); null for anything else, which would be stored damaged without a word. */
export async function readExact(path: string): Promise<string | null> {
  const b = await readBytes(path), utf16 = b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "";
  try { return new TextDecoder(utf16 || "utf-8", { fatal: true }).decode(b); } catch { return null; }
}

/** Asks on the terminal without echoing (a secret value): stderr gets the label, stdin is read in raw mode until Enter.
 *  Ctrl-C aborts (exit 130). */
export function promptHidden(label: string): Promise<string> {
  return new Promise((resolve) => {
    const tin = process.stdin as NodeJS.ReadStream;
    process.stderr.write(label);
    tin.setRawMode?.(true); tin.resume(); tin.setEncoding("utf8");
    let v = "";
    const done = (ok: boolean) => { tin.setRawMode?.(false); tin.pause(); tin.off("data", on); process.stderr.write("\n"); if (ok) resolve(v); else process.exit(130); };
    const on = (s: string) => {
      for (const ch of s) {
        if (ch === "\r" || ch === "\n") return done(true);
        if (ch === "\u0003" || ch === "\u0004") return done(ch === "\u0004" && v.length > 0);
        if (ch === "\u007f" || ch === "\b") v = v.slice(0, -1); else if (ch >= " ") v += ch;
      }
    };
    tin.on("data", on);
  });
}
/** A line typed on the terminal (echoed), for menus. */
export function promptLine(label: string): Promise<string> {
  return new Promise((resolve) => {
    process.stderr.write(label);
    const tin = process.stdin; tin.resume(); tin.setEncoding("utf8");
    let v = "";
    const on = (s: string) => { v += s; const i = v.indexOf("\n"); if (i >= 0) { tin.off("data", on); tin.pause(); resolve(v.slice(0, i).trim()); } };
    tin.on("data", on);
  });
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
