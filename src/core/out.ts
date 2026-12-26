// Output helpers: errors on stderr with a stable exit code, aligned tables, --json passthrough.
import { accessSync, chmodSync, constants, createWriteStream, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
export class CliError extends Error { constructor(message: string, public code = 1) { super(message); } }
export const die = (msg: string, code = 1): never => { throw new CliError(msg, code); };
export const log = (s = "") => process.stdout.write(s + "\n");
export const info = (s = "") => process.stderr.write(s + "\n");
/** A list that goes on after what is shown says so (on stderr, so --json stays clean) instead of looking complete. */
export const cut = <T extends { data: unknown[]; nextCursor?: string | null }>(r: T, how = "the app lists them all"): T => { if (r.nextCursor) info(`Showing ${r.data.length}; there are more: ${how}.`); return r; };
/** Ends the program once everything printed has reached the reader: a pipe holds 64 KB, and process.exit drops what still waits.
 *  A reader that is gone (`| head`) ends it too. */
export async function finish(code: number): Promise<never> {
  await Promise.all([process.stdout, process.stderr].map((s) => new Promise<void>((done) => { s.once("error", () => done()); s.end(() => done()); }))); // end, not an empty write: Bun calls that one back at once
  process.exit(code);
}
export function table(rows: (string | number | null | undefined)[][], header?: string[]) {
  const all = (header ? [header, ...rows] : rows).map((r) => r.map((c) => String(c ?? "")));
  if (!all.length) return;
  const w = all[0]!.map((_, i) => Math.max(...all.map((r) => r[i]?.length ?? 0)));
  for (const r of all) log(r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!))).join("  ").trimEnd());
}
export const json = (x: unknown) => log(JSON.stringify(x, null, 2));
export const isTTY = () => !!process.stdout.isTTY;
/** A download to a file, or to stdout for "-", piece by piece: Bun.write(file, response) holds all of it in memory first. The file
 *  gets its name once it is whole, so a cut connection leaves what was there. */
export async function save(res: Response, out: string) {
  const body = res.body ? Readable.fromWeb(res.body as never) : Readable.from([]);
  if (out === "-") { for await (const c of body) await new Promise<void>((ok, no) => process.stdout.write(c, (e) => e ? no(e) : ok())); return; }
  const old = statSync(out, { throwIfNoEntry: false }), to = old ? realpathSync(out) : out;
  const beside = (!old || old.isFile()) && (() => { try { accessSync(dirname(to), constants.W_OK); return true; } catch { return false; } })();
  if (!beside) return void await pipeline(body, createWriteStream(out)); // a device or pipe, or a folder that takes no new file
  const part = `${to}.${process.pid}.part`;
  try { await pipeline(body, createWriteStream(part)); if (old) chmodSync(part, old.mode & 0o777); renameSync(part, to); }
  catch (e) { rmSync(part, { force: true }); throw e; }
}
