// vall pass: read-only access to Pass items. Downloads ciphertext and decrypts it here with your master password; the
// server never sees it. Folded in from vall-pass/src/cli.ts (crypto.ts is a copy of Pass's).
import { parse, has, str } from "../core/args";
import { all, api } from "../core/http";
import { die, info, log } from "../core/out";
import * as C from "./pass/crypto";

const HELP = `vall pass <command>

  ls                                  every item as "Vault/Item"
  get "Vault/Item" [--field name]     one field (default password; username, url, notes, totp, …)
  otp "Vault/Item"                    the current 2FA code

The master password is asked for in the terminal (not echoed), or read from VALL_PASS_MASTER_PASSWORD.
Credentials: \`vall login\`, or VALL_PASS_API_KEY / VALL_API_KEY (a pass:read key from Pass → Settings → API keys).`;

function askPassword() {
  const env = process.env.VALL_PASS_MASTER_PASSWORD;
  if (env) return env;
  if (!process.stdin.isTTY) return die("No terminal to ask for the master password: set VALL_PASS_MASTER_PASSWORD.", 2);
  const stty = (a: string) => { try { Bun.spawnSync(["stty", a], { stdin: "inherit" }); } catch {} };
  process.stderr.write("Master password: ");
  stty("-echo");
  try { return (prompt("") ?? "").replace(/\r?\n$/, ""); } finally { stty("echo"); process.stderr.write("\n"); }
}

export async function pass(argv: string[]) {
  const p = parse(argv);
  const [cmd, ref] = p._;
  if (has(p, "help") || !cmd || !["ls", "get", "otp"].includes(cmd) || (cmd !== "ls" && !ref)) return log(HELP);
  const field = str(p, "field") ?? "password";
  const me = await api("pass", "GET", "/me");
  if (!me.keyset) return die("Pass isn't set up for this account yet. Open pass.vall.fyi in the browser first.");
  const priv = await C.unlock(me.keyset, { pw: askPassword() }).catch(() => die("Wrong master password."));
  const vs = await api<{ data: any[] }>("pass", "GET", "/vaults");
  const its = await all("pass", "/items");
  const vaults = new Map<string, { name: string; key: CryptoKey }>();
  for (const v of vs.data) {
    const key = await C.vaultKey(await C.unsealRaw(priv, me.keyset.public_key, v.wrapped_key, C.vaultKeyAad(v.id, v.member_key_version, me.keyset.public_key)));
    vaults.set(v.id, { key, name: (await C.openJson(key, v.name, C.nameAad(v.id))).name });
  }
  const items = await Promise.all(its.filter((i: any) => vaults.has(i.vault_id)).map(async (i: any) => {
    const v = vaults.get(i.vault_id)!;
    const d = await C.openJson(v.key, i.data, C.itemAad(i.id, i.vault_id));
    return { path: `${v.name}/${d.name}`, d };
  }));
  if (cmd === "ls") {
    const sorted = items.sort((a, b) => a.path.localeCompare(b.path));
    if (has(p, "json")) return log(JSON.stringify(sorted.map((i) => i.path), null, 2));
    for (const i of sorted) log(i.path);
    return;
  }
  const want = ref!.toLowerCase();
  const hits = items.filter((i) => i.path.toLowerCase() === want || String(i.d.name).toLowerCase() === want);
  if (hits.length !== 1) return die(hits.length ? `"${ref}" matches ${hits.length} items; use "Vault/Item".` : `No item "${ref}" (vall pass ls lists them).`);
  const d = hits[0]!.d;
  if (cmd === "otp") {
    const t = d.totp ? C.parseTotp(d.totp) : null;
    if (!t) return die("That item has no 2FA secret.");
    return log((await C.totp(t)).code);
  }
  if (d[field] === undefined || d[field] === null || d[field] === "") return die(`That item has no ${field}.`);
  log(String(d[field]));
}
