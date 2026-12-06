// Output helpers: errors on stderr with a stable exit code, aligned tables, --json passthrough.
export class CliError extends Error { constructor(message: string, public code = 1) { super(message); } }
export const die = (msg: string, code = 1): never => { throw new CliError(msg, code); };
export const log = (s = "") => process.stdout.write(s + "\n");
export const info = (s = "") => process.stderr.write(s + "\n");
export function table(rows: (string | number | null | undefined)[][], header?: string[]) {
  const all = (header ? [header, ...rows] : rows).map((r) => r.map((c) => String(c ?? "")));
  if (!all.length) return;
  const w = all[0]!.map((_, i) => Math.max(...all.map((r) => r[i]?.length ?? 0)));
  for (const r of all) log(r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]!))).join("  ").trimEnd());
}
export const json = (x: unknown) => log(JSON.stringify(x, null, 2));
export const isTTY = () => !!process.stdout.isTTY;
