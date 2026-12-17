// vall pass: Pass items from the terminal. Downloads ciphertext and decrypts it here with your master password (and Secret Key);
// writes are encrypted here too: the server only ever gets ciphertext and keys sealed to public keys. crypto.ts is a copy of Pass's.
import { parse, has, str, UsageError } from "../core/args";
import { all, api } from "../core/http";
import { die, info, log, table } from "../core/out";
import { readJson, writeJson } from "../core/config";
import * as C from "./pass/crypto";

const HELP = `vall pass <command>

Read
  ls                                  every item as "Vault/Item"
  get "Vault/Item" [--field name]     one field (default password; username, url, notes, totp, …)
  otp "Vault/Item"                    the current 2FA code
  vaults                              your vaults, with your access
  members "Vault"                     a vault's members and groups, with key fingerprints

Write (needs pass:write: \`vall login\`, or a key with Read and write)
  add "Vault/Name" [--username U] [--url U] [--notes N] [--totp SECRET] [--generate [--length N] | --password-stdin] [--type login|note]
  edit "Vault/Item" [--set field=value …] [--generate [--length N] | --password-stdin]
  rm "Vault/Item" --yes
  mkvault "Name"                      a new shared vault (you're its Admin)
  share "Vault" EMAIL [--role view|edit|admin] [--yes]   seal the vault key to their public key (fingerprint shown first)
  role "Vault" EMAIL view|edit|admin
  unshare "Vault" EMAIL --yes         remove them: the vault gets a new key, every item is re-encrypted here

The master password is asked for in the terminal (not echoed), or read from VALL_PASS_MASTER_PASSWORD.
The Secret Key (from your Emergency Kit) is asked for once and kept in the config dir (0600), or read from VALL_PASS_SECRET_KEY.
Credentials: \`vall login\`, or VALL_PASS_API_KEY / VALL_API_KEY (a key from Pass → Settings → API keys).`;

function askPassword() {
  const env = process.env.VALL_PASS_MASTER_PASSWORD;
  if (env) return env;
  if (!process.stdin.isTTY) return die("No terminal to ask for the master password: set VALL_PASS_MASTER_PASSWORD.", 2);
  const stty = (a: string) => { try { Bun.spawnSync(["stty", a], { stdin: "inherit" }); } catch {} };
  process.stderr.write("Master password: ");
  stty("-echo");
  try { return (prompt("") ?? "").replace(/\r?\n$/, ""); } finally { stty("echo"); process.stderr.write("\n"); }
}

/** The Secret Key for this account: VALL_PASS_SECRET_KEY, else the one saved here (pass-secret-keys.json, by account id), else asked once. */
function secretKey(account: string) {
  const env = process.env.VALL_PASS_SECRET_KEY;
  if (env) return { sk: env, save: false };
  const saved = readJson<Record<string, string>>("pass-secret-keys.json", {})[account];
  if (saved) return { sk: saved, save: false };
  if (!process.stdin.isTTY) return die("No terminal to ask for your Secret Key: set VALL_PASS_SECRET_KEY (it's in your Emergency Kit).", 2);
  process.stderr.write(`Secret Key for account ${account} (from your Emergency Kit): `);
  return { sk: (prompt("") ?? "").trim(), save: true };
}
function rememberKey(account: string, sk: string) {
  writeJson("pass-secret-keys.json", { ...readJson<Record<string, string>>("pass-secret-keys.json", {}), [account]: sk });
  info("Secret Key saved in the vall config dir (readable only by you).");
}
async function confirm(q: string, p: ReturnType<typeof parse>) {
  if (has(p, "yes")) return;
  if (!process.stdin.isTTY) return die(`${q} Add --yes to go ahead.`, 2);
  process.stderr.write(`${q} [y/N] `);
  if (!/^y(es)?$/i.test((prompt("") ?? "").trim())) die("Stopped.", 1);
}
async function readStdin() { return (await new Response(Bun.stdin.stream()).text()).replace(/\r?\n$/, ""); }

type Vault = { id: string; kind: string; name: string; key: CryptoKey; raw: C.Bytes; key_version: number; role: "owner" | "write" | "read"; group_id: string | null };
type Item = { id: string; vault_id: string; revision: number; key_version: number; path: string; d: Record<string, any> };
const ROLE: Record<string, string> = { read: "View", write: "Edit", owner: "Admin" };
const ROLE_IN: Record<string, string> = { view: "read", edit: "write", admin: "owner", read: "read", write: "write", owner: "owner" };

/** Unlocks (password + Secret Key) and opens every vault you can see: directly, or through a group you're in. */
async function session(needItems = true) {
  const me = await api("pass", "GET", "/me");
  if (!me.keyset) return die("Pass isn't set up for this account yet. Open pass.vall.fyi in the browser first.");
  const account = C.accountOf(me.keyset);
  if (!account) return die("Pass needs a Secret Key for this account: unlock Pass in the browser once, then try again.");
  const { sk, save } = secretKey(account);
  const priv = await C.unlock(me.keyset, { pw: askPassword(), sk }).catch((e) => die(e instanceof Error ? e.message : "Couldn't unlock."));
  if (save) rememberKey(account, C.parseSecretKey(sk).text);
  const [vs, gs] = await Promise.all([api<{ data: any[] }>("pass", "GET", "/vaults"), api<{ data: any[] }>("pass", "GET", "/groups").catch(() => ({ data: [] }))]);
  const groups = new Map<string, { priv: CryptoKey; pub: string }>();
  for (const g of gs.data) if (g.my_key) try {
    groups.set(g.id, { pub: g.public_key, priv: await C.importPrivateKey(await C.unsealRaw(priv, me.keyset.public_key, g.my_key, C.groupKeyAad(g.id, g.my_key_version, me.keyset.public_key))) });
  } catch {}
  const vaults = new Map<string, Vault>();
  for (const v of vs.data) {
    const g = v.group_id ? groups.get(v.group_id) : null;
    if (v.group_id && !g) continue;
    try {
      const raw = g ? await C.unsealRaw(g.priv, g.pub, v.wrapped_key, C.vaultKeyAad(v.id, v.member_key_version, g.pub))
        : await C.unsealRaw(priv, me.keyset.public_key, v.wrapped_key, C.vaultKeyAad(v.id, v.member_key_version, me.keyset.public_key));
      const key = await C.vaultKey(raw);
      vaults.set(v.id, { id: v.id, kind: v.kind, key, raw, key_version: v.key_version, role: v.role, group_id: v.group_id ?? null, name: (await C.openJson(key, v.name, C.nameAad(v.id))).name });
    } catch { info(`warning: vault ${v.id} doesn't open`); }
  }
  const items: Item[] = [];
  if (needItems) for (const i of await all("pass", "/items")) {
    const v = vaults.get(i.vault_id);
    if (!v) continue;
    try { const d = await C.openJson(v.key, i.data, C.itemAad(i.id, i.vault_id)); items.push({ id: i.id, vault_id: i.vault_id, revision: i.revision, key_version: i.key_version, path: `${v.name}/${d.name}`, d }); }
    catch { info(`warning: item ${i.id} doesn't open`); }
  }
  return { me, priv, vaults, items };
}
type Session = Awaited<ReturnType<typeof session>>;
function vaultByName(s: Session, name: string) {
  const hits = [...s.vaults.values()].filter((v) => v.name.toLowerCase() === name.toLowerCase() || v.id === name);
  if (hits.length !== 1) return die(hits.length ? `"${name}" matches ${hits.length} vaults; use its id (vall pass vaults).` : `No vault "${name}" (vall pass vaults lists them).`);
  return hits[0]!;
}
function itemByRef(s: Session, ref: string) {
  const want = ref.toLowerCase();
  const hits = s.items.filter((i) => i.path.toLowerCase() === want || String(i.d.name).toLowerCase() === want || i.id === ref);
  if (hits.length !== 1) return die(hits.length ? `"${ref}" matches ${hits.length} items; use "Vault/Item".` : `No item "${ref}" (vall pass ls lists them).`);
  return hits[0]!;
}
function newPassword(p: ReturnType<typeof parse>) {
  if (has(p, "generate")) {
    const n = Number(str(p, "length") ?? 24);
    if (!Number.isInteger(n) || n < 8 || n > 128) throw new UsageError("--length 8 to 128");
    return C.generate({ length: n, upper: true, digits: true, symbols: true });
  }
  return null;
}
const split = (ref: string) => { const i = ref.indexOf("/"); if (i < 1 || i === ref.length - 1) throw new UsageError('Name it "Vault/Name".'); return [ref.slice(0, i), ref.slice(i + 1)] as const; };
const people = async () => (await api<{ data: any[] }>("pass", "GET", "/people")).data;
async function person(email: string) {
  const p = (await people()).find((x) => String(x.email).toLowerCase() === email.toLowerCase());
  if (!p) return die(`${email} isn't in this organization.`);
  if (!p.public_key) return die(`${email} hasn't set up Pass yet: they open Pass once in the browser.`);
  return p as { user_id: string; email: string; public_key: string; role: string };
}
/** New vault key: sealed to every remaining member and group, every item re-encrypted, in one call (as the browser does). */
async function rekey(s: Session, v: Vault, remove: string[]) {
  const ms = await api("pass", "GET", `/vaults/${v.id}/members`);
  const keep = ms.data.filter((m: any) => !remove.includes(m.user_id));
  if (keep.some((m: any) => !m.public_key)) return die("A member has no keys. Try again later.");
  if (ms.groups?.some((g: any) => g.rotate_pending)) return die("A group of this vault is getting a new key. Try again after its next member unlocks Pass.");
  const raw = C.newVaultKey(), key = await C.vaultKey(raw), next = v.key_version + 1;
  const its = (await all("pass", "/items")).filter((i: any) => i.vault_id === v.id);
  await api("pass", "POST", `/vaults/${v.id}/rotate`, { body: { from_version: v.key_version, remove, name: await C.sealJson(key, { name: v.name }, C.nameAad(v.id)),
    members: await Promise.all(keep.map(async (m: any) => ({ user_id: m.user_id, wrapped_key: await C.sealTo(m.public_key, raw, C.vaultKeyAad(v.id, next, m.public_key)) }))),
    groups: await Promise.all((ms.groups ?? []).map(async (g: any) => ({ group_id: g.group_id, wrapped_key: await C.sealTo(g.public_key, raw, C.vaultKeyAad(v.id, next, g.public_key)) }))),
    items: await Promise.all(its.map(async (i: any) => ({ id: i.id, data: await C.sealJson(key, await C.openJson(v.key, i.data, C.itemAad(i.id, v.id)), C.itemAad(i.id, v.id)) }))) } });
}

export async function pass(argv: string[]) {
  const p = parse(argv, { multi: ["set"], bool: ["yes", "password-stdin", "generate"] });
  const [cmd, ref, a3, a4] = p._;
  const CMDS = ["ls", "get", "otp", "vaults", "members", "add", "edit", "rm", "mkvault", "share", "role", "unshare"];
  if (has(p, "help") || !cmd || !CMDS.includes(cmd) || (!["ls", "vaults"].includes(cmd) && !ref)) return log(HELP);
  if (cmd === "share" && !a3) throw new UsageError("vall pass share \"Vault\" EMAIL [--role view|edit|admin]");
  if (cmd === "role" && (!a3 || !a4 || !ROLE_IN[a4])) throw new UsageError("vall pass role \"Vault\" EMAIL view|edit|admin");
  if (cmd === "unshare" && !a3) throw new UsageError("vall pass unshare \"Vault\" EMAIL --yes");
  const pwIn = has(p, "password-stdin") ? await readStdin() : null; // before the master password prompt takes the terminal
  const s = await session(!["vaults", "members", "mkvault", "share", "role"].includes(cmd));

  if (cmd === "ls") {
    const sorted = s.items.sort((a, b) => a.path.localeCompare(b.path));
    if (has(p, "json")) return log(JSON.stringify(sorted.map((i) => i.path), null, 2));
    for (const i of sorted) log(i.path);
    return;
  }
  if (cmd === "vaults") {
    const list = [...s.vaults.values()].map((v) => ({ id: v.id, name: v.name, kind: v.kind, access: ROLE[v.role], via: v.group_id ? "group" : "member" }));
    if (has(p, "json")) return log(JSON.stringify(list, null, 2));
    return table(list.map((v) => [v.name, v.kind, v.access, v.via, v.id]), ["VAULT", "KIND", "ACCESS", "VIA", "ID"]);
  }
  if (cmd === "members") {
    const v = vaultByName(s, ref!), ms = await api("pass", "GET", `/vaults/${v.id}/members`);
    const rows = await Promise.all(ms.data.map(async (m: any) => [m.email ?? m.user_id, ROLE[m.role], m.public_key ? await C.fingerprint(m.public_key) : "–"]));
    for (const g of ms.groups ?? []) rows.push([`group: ${g.name} (${g.people})`, ROLE[g.role], ""]);
    if (has(p, "json")) return log(JSON.stringify({ members: ms.data.map((m: any) => ({ email: m.email, role: ROLE[m.role] })), groups: (ms.groups ?? []).map((g: any) => ({ name: g.name, role: ROLE[g.role] })) }, null, 2));
    return table(rows, ["WHO", "ACCESS", "KEY FINGERPRINT"]);
  }
  if (cmd === "get" || cmd === "otp") {
    const d = itemByRef(s, ref!).d;
    if (cmd === "otp") {
      const t = d.totp ? C.parseTotp(d.totp) : null;
      if (!t) return die("That item has no 2FA secret.");
      return log((await C.totp(t)).code);
    }
    const field = str(p, "field") ?? "password";
    if (d[field] === undefined || d[field] === null || d[field] === "") return die(`That item has no ${field}.`);
    return log(String(d[field]));
  }
  if (cmd === "add") {
    const [vn, name] = split(ref!), v = vaultByName(s, vn);
    if (v.role === "read") return die("You can only read that vault.");
    if (s.items.some((i) => i.vault_id === v.id && String(i.d.name).toLowerCase() === name.toLowerCase())) return die(`"${v.name}/${name}" exists already: use vall pass edit.`);
    const type = str(p, "type") ?? "login";
    if (!["login", "note"].includes(type)) throw new UsageError("--type login or note");
    const d: Record<string, any> = { type, name };
    for (const k of ["username", "url", "notes", "totp"] as const) { const x = str(p, k); if (x) d[k] = x; }
    if (d.totp && !C.parseTotp(d.totp)) return die("--totp: not a base32 secret or otpauth:// link.");
    const pw = pwIn ?? newPassword(p);
    if (pw) d.password = pw;
    const id = (await api("pass", "POST", "/ids")).id as string;
    await api("pass", "POST", "/items", { body: { id, vault_id: v.id, key_version: v.key_version, data: await C.sealJson(v.key, d, C.itemAad(id, v.id)) } });
    if (has(p, "json")) return log(JSON.stringify({ id, path: `${v.name}/${name}` }));
    log(`Added ${v.name}/${name}`);
    if (has(p, "generate")) info("Password generated: vall pass get shows it.");
    return;
  }
  if (cmd === "edit") {
    const it = itemByRef(s, ref!), v = s.vaults.get(it.vault_id)!;
    if (v.role === "read") return die("You can only read that vault.");
    const d = { ...it.d };
    for (const kv of p.multi.set ?? []) {
      const i = kv.indexOf("=");
      if (i < 1) throw new UsageError("--set field=value");
      const k = kv.slice(0, i), val = kv.slice(i + 1);
      if (["type", "files", "custom"].includes(k)) return die(`${k} can't be set here: use Pass in the browser.`);
      if (k === "totp" && val && !C.parseTotp(val)) return die("totp: not a base32 secret or otpauth:// link.");
      if (val === "") delete d[k]; else d[k] = val;
    }
    const pw = pwIn ?? newPassword(p);
    if (pw) d.password = pw;
    if (!d.name) return die("An item needs a name.");
    await api("pass", "PUT", `/items/${it.id}`, { body: { key_version: v.key_version, revision: it.revision, data: await C.sealJson(v.key, d, C.itemAad(it.id, v.id)) } });
    return log(`Changed ${v.name}/${d.name}`);
  }
  if (cmd === "rm") {
    const it = itemByRef(s, ref!);
    await confirm(`Delete ${it.path} (and its files) for everyone in the vault?`, p);
    await api("pass", "DELETE", `/items/${it.id}`);
    return log(`Deleted ${it.path}`);
  }
  if (cmd === "mkvault") {
    const id = (await api("pass", "POST", "/ids")).id as string, raw = C.newVaultKey(), key = await C.vaultKey(raw);
    await api("pass", "POST", "/vaults", { body: { id, kind: "shared", name: await C.sealJson(key, { name: ref }, C.nameAad(id)),
      wrapped_key: await C.sealTo(s.me.keyset.public_key, raw, C.vaultKeyAad(id, 1, s.me.keyset.public_key)) } });
    return log(has(p, "json") ? JSON.stringify({ id, name: ref }) : `Created ${ref} (${id})`);
  }
  const v = vaultByName(s, ref!);
  if (v.role !== "owner") return die("Only the vault's Admins can change its members.");
  if (cmd === "share") {
    const who = await person(a3!), role = ROLE_IN[str(p, "role") ?? "edit"];
    if (!role) throw new UsageError("--role view, edit or admin");
    const fp = await C.fingerprint(who.public_key);
    info(`${who.email}: key fingerprint ${fp}. Check it with them (Pass → Settings shows theirs).`);
    await confirm(`Share ${v.name} with ${who.email} (${ROLE[role]})?`, p);
    const r = await api("pass", "POST", `/vaults/${v.id}/members`, { body: { user_id: who.user_id, role, key_version: v.key_version,
      wrapped_key: await C.sealTo(who.public_key, v.raw, C.vaultKeyAad(v.id, v.key_version, who.public_key)) } });
    return log(`Shared ${v.name} with ${who.email} (${ROLE[r.role]}${r.role !== role ? ": they're a viewer in the org" : ""})`);
  }
  if (cmd === "role") {
    const who = (await people()).find((x) => String(x.email).toLowerCase() === a3!.toLowerCase());
    if (!who) return die(`${a3} isn't in this organization.`);
    const r = await api("pass", "PUT", `/vaults/${v.id}/members/${who.user_id}`, { body: { role: ROLE_IN[a4!] } });
    return log(`${who.email}: ${ROLE[r.role]} in ${v.name}`);
  }
  // unshare
  const ms = await api("pass", "GET", `/vaults/${v.id}/members`);
  const m = ms.data.find((x: any) => String(x.email ?? "").toLowerCase() === a3!.toLowerCase());
  if (!m) return die(`${a3} isn't a member of ${v.name}.`);
  if (m.user_id === s.me.user) return die("You can't remove yourself here: leave the vault in the browser.");
  await confirm(`Remove ${m.email} from ${v.name}? The vault gets a new key; treat what they already saw as exposed.`, p);
  await rekey(s, v, [m.user_id]);
  log(`Removed ${m.email} from ${v.name}; the vault has a new key`);
}
