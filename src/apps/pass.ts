// vall pass: Pass items from the terminal. Downloads ciphertext and decrypts it here with your master password (and Secret Key);
// writes are encrypted here too: the server only ever gets ciphertext and keys sealed to public keys. crypto.ts is a copy of Pass's.
import { parse, has, str, whole, UsageError } from "../core/args";
import { all, api } from "../core/http";
import { die, info, log, table } from "../core/out";
import { configDir, readJson, writeJson } from "../core/config";
import * as C from "./pass/crypto";
import * as A from "./pass/agent";
import * as R from "./pass/request";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const HELP = `vall pass <command>

Read
  ls                                  every item as "Vault/Item"
  get "Vault/Item" [--field name]     one field (default password; username, url, notes, totp, custom:LABEL)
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

SSH
  ssh-agent [--vault V] [--socket PATH] [--confirm] [--idle MIN]
                                      an SSH agent with the SSH keys in Pass (memory only; prints SSH_AUTH_SOCK=…).
                                      --confirm asks here before each signature; stops after MIN idle minutes
                                      (default 60, capped by your organization's session policy) or Ctrl+C

AI agents (no master password: a person approves each reveal in Pass; the vault must allow agents)
  request ITEM_ID | --query "what" [--vault ID] [--field password|username|url|notes|totp|item|custom:LABEL]
          --reason "why" [--wait SECONDS] [--json]
                                      prints the field once approved. Needs pass:agent (\`vall login\` has it)
  save "Name" --reason "why" [--username U] [--url U] [--vault ID] [--generate | --password-stdin] [--wait SECONDS] [--json]
                                      asks you to save a new login: you pick the vault in Pass. --generate prints the password.
                                      It's encrypted here; only your unlocked Pass opens it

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
  // Tamper protection (as the browser): the AAD names item, vault and revision; the newest revision seen here is remembered per item
  // (pass-revisions.json), and an older one served later is skipped with a warning.
  const seen = needItems ? readJson<Record<string, number>>(`pass-revisions-${account}.json`, {}) : {};
  if (needItems) for (const i of await all("pass", "/items", {}, Infinity)) { // every item: a missing one would look deleted
    const v = vaults.get(i.vault_id);
    if (!v) continue;
    let d: Record<string, any>;
    try { d = await C.openJson(v.key, i.data, i.bound === false ? C.itemAadV1(i.id, i.vault_id) : C.itemAad(i.id, i.vault_id, i.revision)); } // MIGRATION: itemAadV1
    catch { info(`warning: item ${i.id} doesn't open (integrity check failed)`); continue; }
    if ((seen[i.id] ?? 0) > i.revision) { info(`warning: item ${i.id} is older than this computer saw before (rolled back?): skipped`); continue; }
    seen[i.id] = i.revision;
    items.push({ id: i.id, vault_id: i.vault_id, revision: i.revision, key_version: i.key_version, path: `${v.name}/${d.name}`, d });
  }
  if (needItems) writeJson(`pass-revisions-${account}.json`, Object.keys(seen).length > 20000 ? {} : seen);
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
/** A generated password (always within the org's password rules), or a typed one checked against them; null when neither was asked for. */
function newPassword(p: ReturnType<typeof parse>, s: Session, typed: string | null) {
  const rules = s.me.policy?.pwRules as C.PwRules | null | undefined;
  if (typed != null) {
    const e = C.pwRuleError(typed, rules);
    if (e) return die(e);
    return typed;
  }
  if (has(p, "generate")) {
    const n = Number(str(p, "length") ?? 24);
    if (!Number.isInteger(n) || n < 8 || n > 128) throw new UsageError("--length 8 to 128");
    const o = C.genOpts({ length: n, upper: true, digits: true, symbols: true }, rules);
    if (o.length > n) info(`Your organization needs at least ${o.length} characters: generated ${o.length}.`);
    return C.generate(o);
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
/** Public key pinning (as the browser): the first key seen for a person is kept here (pass-pins.json, SHA-256 per user id); a different
 *  key later stops the command unless --yes says the person compared fingerprints. */
async function checkKeys(s: Session, list: { user_id: string; email?: string; public_key: string }[], p: ReturnType<typeof parse>) {
  const file = `pass-pins-${s.me.user}.json`, pins = readJson<Record<string, string>>(file, {});
  for (const x of list) {
    if (x.user_id === s.me.user || !x.public_key) continue;
    const kh = new Bun.CryptoHasher("sha256").update(C.unb64(x.public_key)).digest("hex");
    if (pins[x.user_id] && pins[x.user_id] !== kh) {
      info(`${x.email ?? x.user_id} has a different key than this computer saw before (fingerprint now ${await C.fingerprint(x.public_key)}). That happens when someone starts over, or if someone swapped in their own key.`);
      await confirm("Compared the fingerprint with them, and trust the new key?", p);
    }
    pins[x.user_id] = kh;
  }
  writeJson(file, pins);
}
/** New vault key: sealed to every remaining member and group, every item re-encrypted, in one call (as the browser does). */
async function rekey(s: Session, v: Vault, remove: string[], p: ReturnType<typeof parse>) {
  const ms = await api("pass", "GET", `/vaults/${v.id}/members`);
  const keep = ms.data.filter((m: any) => !remove.includes(m.user_id));
  if (keep.some((m: any) => !m.public_key)) return die("A member has no keys. Try again later.");
  await checkKeys(s, keep, p);
  if (ms.groups?.some((g: any) => g.rotate_pending)) return die("A group of this vault is getting a new key. Try again after its next member unlocks Pass.");
  const raw = C.newVaultKey(), key = await C.vaultKey(raw), next = v.key_version + 1;
  // what waits in the bin too: under the old key a restored item could not be opened
  const its = (await Promise.all([all("pass", "/items", {}, Infinity), all("pass", "/items", { bin: "1" }, Infinity)])).flat().filter((i: any) => i.vault_id === v.id);
  await api("pass", "POST", `/vaults/${v.id}/rotate`, { body: { from_version: v.key_version, remove, name: await C.sealJson(key, { name: v.name }, C.nameAad(v.id)),
    members: await Promise.all(keep.map(async (m: any) => ({ user_id: m.user_id, wrapped_key: await C.sealTo(m.public_key, raw, C.vaultKeyAad(v.id, next, m.public_key)) }))),
    groups: await Promise.all((ms.groups ?? []).map(async (g: any) => ({ group_id: g.group_id, public_key: g.public_key, wrapped_key: await C.sealTo(g.public_key, raw, C.vaultKeyAad(v.id, next, g.public_key)) }))),
    items: await Promise.all(its.map(async (i: any) => {
      const d = await C.openJson(v.key, i.data, i.bound === false ? C.itemAadV1(i.id, v.id) : C.itemAad(i.id, v.id, i.revision)).catch(() => die(`Item ${i.id}${i.deleted_at ? " in the bin" : ""} doesn't open (integrity check): nothing changed.`));
      return { id: i.id, revision: i.revision, data: await C.sealJson(key, d, C.itemAad(i.id, v.id, i.revision + 1)) };
    })), aad: 2 } });
}

/** vall pass ssh-agent: serves the SSH key items you can open (or one vault's) until Ctrl+C or the idle limit. */
async function sshAgent(s: Session, p: ReturnType<typeof parse>) {
  const only = str(p, "vault") ? vaultByName(s, str(p, "vault")!) : null;
  const keys: A.AgentKey[] = [];
  for (const it of s.items.filter((i) => i.d.type === "ssh_key" && i.d.private_key && (!only || i.vault_id === only.id))) {
    try { keys.push(await A.loadKey(String(it.d.private_key), it.path)); } catch (e) { info(`skipped ${it.path}: ${(e as Error).message}`); }
  }
  if (!keys.length) return die(only ? `No usable SSH keys in ${only.name}.` : "No usable SSH keys in your vaults (Pass → New item → SSH key).");
  const idleMax = s.me.policy?.idleMax as number | null | undefined, want = Number(str(p, "idle") ?? 60);
  if (!Number.isInteger(want) || want < 1 || want > 1440) throw new UsageError("--idle 1 to 1440 minutes");
  const idle = Math.min(want, idleMax ?? 1440);
  const fallback = join(configDir(), "pass-agent.sock");
  const path = str(p, "socket") ?? (process.env.XDG_RUNTIME_DIR ? join(process.env.XDG_RUNTIME_DIR, "vall-pass-agent.sock") : fallback);
  if (path === fallback && !existsSync(configDir())) mkdirSync(configDir(), { recursive: true, mode: 0o700 });
  const confirmEach = has(p, "confirm");
  if (confirmEach && !process.stdin.isTTY) return die("--confirm needs a terminal to ask in.", 2);
  let last = Date.now(), asking: Promise<boolean> = Promise.resolve(true);
  const stop = A.serve(path, () => keys, async (k) => {
    last = Date.now();
    if (confirmEach) { // one question at a time
      asking = asking.then(() => { process.stderr.write(`Sign with ${k.comment}? [y/N] `); return /^y(es)?$/i.test((prompt("") ?? "").trim()); });
      if (!(await asking)) { info(`refused: ${k.comment}`); return false; }
    }
    info(`${new Date().toISOString().slice(11, 19)} signed with ${k.comment}`);
    return true;
  });
  for (const k of keys) info(`${k.comment}  ${await A.fingerprint(k.blob)}`);
  log(`SSH_AUTH_SOCK=${path}; export SSH_AUTH_SOCK;`);
  info(`${keys.length} key${keys.length === 1 ? "" : "s"} served. Stops after ${idle} idle minutes, or Ctrl+C. Keys are in memory only.`);
  const end = (why: string) => { stop(); info(why); process.exit(0); };
  process.on("SIGINT", () => end("Stopped.")); process.on("SIGTERM", () => end("Stopped."));
  setInterval(() => { if (Date.now() - last > idle * 60_000) end(`Stopped after ${idle} idle minutes.`); }, 15_000);
  await new Promise(() => {});
}
/** vall pass request: an agent asks for one item without the master password; a person approves in Pass. */
/** vall pass save: an agent or script hands over a login it made; the person saves it in Pass. No master password here. */
async function save(name: string | undefined, p: ReturnType<typeof parse>) {
  const reason = str(p, "reason");
  if (!name || !reason) throw new UsageError("vall pass save \"Name\" --reason \"why\" [--username U] [--url U] [--generate | --password-stdin] [--wait 600]");
  if (has(p, "generate") && has(p, "password-stdin")) throw new UsageError("--generate or --password-stdin, not both");
  const wait = whole(p, "wait") ?? 0; // before anything is asked: "2m" was NaN, and it didn't wait
  const password = has(p, "password-stdin") ? await readStdin() : undefined;
  if (password === "") return die("No password on stdin.", 2);
  const r = await R.save({ name, reason, username: str(p, "username"), url: str(p, "url"), vault: str(p, "vault"), client: process.env.VALL_AGENT_NAME || "vall CLI", password, generate: has(p, "generate") }, has(p, "yes"));
  info(`Save it in Pass: ${r.approveUrl}`);
  if (r.password && !has(p, "json")) log(r.password); // before waiting: it's needed to sign up
  const status = wait > 0 ? await R.saveStatus(r.id, Math.min(3600, wait)) : r.status;
  if (has(p, "json")) log(JSON.stringify({ id: r.id, status, approve_url: r.approveUrl, ...(r.password ? { password: r.password } : {}) }, null, 2));
  if (wait > 0 && status !== "saved") return die(status === "pending" ? "Not saved yet. The request waits 7 days." : `Request ${status}.`, 1);
}
async function request(item: string | undefined, p: ReturnType<typeof parse>) {
  const reason = str(p, "reason"), query = str(p, "query");
  if (!reason || (!item && !query)) throw new UsageError("vall pass request ITEM_ID | --query \"what\" --reason \"why\" [--field password] [--wait 600]");
  const wait = whole(p, "wait") ?? 600;
  const r = await R.ask({ item, query, vault: str(p, "vault"), field: str(p, "field"), reason, client: process.env.VALL_AGENT_NAME || "vall CLI" });
  info(r.codeRequired ? `Waiting for approval in Pass. Type this code there to approve:\n\n    ${r.code}\n\n${r.approveUrl}` : `Waiting for approval in Pass. Code: ${r.code}\n${r.approveUrl}`);
  const out = await R.wait(r.id, Math.min(3600, Math.max(10, wait)));
  if (!out.answer) {
    if (out.status === "pending") await api("pass", "DELETE", `/agent-requests/${r.id}`).catch(() => {});
    return die(out.status === "pending" ? "Not approved in time (request cancelled)." : `Request ${out.status}.`, 1);
  }
  if (has(p, "json")) return log(JSON.stringify(out.answer, null, 2));
  const v = out.answer.value;
  log(typeof v === "string" ? v : JSON.stringify(v, null, 2));
}
export async function pass(argv: string[]) {
  const p = parse(argv, { multi: ["set"], bool: ["yes", "password-stdin", "generate", "confirm", "json"], cmds: { "ls otp vaults members mkvault": "", get: "field",
    add: "username url notes totp generate length password-stdin type", edit: "set generate length password-stdin", "rm unshare role": "yes", share: "role yes", "ssh-agent": "vault socket confirm idle",
    request: "query vault field reason wait", save: "reason username url vault generate password-stdin wait yes" } });
  const [cmd, ref, a3, a4] = p._;
  if (cmd === "request" && !has(p, "help")) return request(ref, p);
  if (cmd === "save" && !has(p, "help")) return save(ref, p);
  const CMDS = ["ls", "get", "otp", "vaults", "members", "add", "edit", "rm", "mkvault", "share", "role", "unshare", "ssh-agent"];
  if (has(p, "help") || !cmd || !CMDS.includes(cmd) || (!["ls", "vaults", "ssh-agent"].includes(cmd) && !ref)) return log(HELP);
  if (cmd === "share" && !a3) throw new UsageError("vall pass share \"Vault\" EMAIL [--role view|edit|admin]");
  if (cmd === "role" && (!a3 || !a4 || !ROLE_IN[a4])) throw new UsageError("vall pass role \"Vault\" EMAIL view|edit|admin");
  if (cmd === "unshare" && !a3) throw new UsageError("vall pass unshare \"Vault\" EMAIL --yes");
  const pwIn = has(p, "password-stdin") ? await readStdin() : null; // before the master password prompt takes the terminal
  const s = await session(!["vaults", "members", "mkvault", "share", "role"].includes(cmd));
  // (ssh-agent needs the items: the SSH keys are in them)

  if (cmd === "ssh-agent") return sshAgent(s, p);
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
    if (field.startsWith("custom:")) { // the same name request and the approval page use
      const x = (d.custom ?? []).find((c: any) => c.label === field.slice(7));
      return x ? log(String(x.value)) : die(`That item has no field "${field.slice(7)}".`);
    }
    if (typeof d[field] === "object" && d[field]) return die(`${field} isn't one value: --field custom:LABEL for a custom field.`, 2);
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
    const pw = newPassword(p, s, pwIn);
    if (pw) d.password = pw;
    const id = (await api("pass", "POST", "/ids")).id as string;
    await api("pass", "POST", "/items", { body: { aad: 2, id, vault_id: v.id, key_version: v.key_version, data: await C.sealJson(v.key, d, C.itemAad(id, v.id, 1)) } });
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
      if (["type", "files", "custom", "history", "passkeys"].includes(k) || (d[k] && typeof d[k] === "object")) return die(`${k} can't be set here: use Pass in the browser.`);
      if (k === "totp" && val && !C.parseTotp(val)) return die("totp: not a base32 secret or otpauth:// link.");
      if (val === "") delete d[k]; else d[k] = val;
    }
    const pw = newPassword(p, s, pwIn);
    if (pw) d.password = pw;
    if (!d.name) return die("An item needs a name.");
    if (d.password && d.password !== it.d.password) { const e = C.pwRuleError(d.password, s.me.policy?.pwRules as C.PwRules | null | undefined); if (e) return die(e); }
    const history = C.passwordHistory(it.d, d.password);
    if (history.length) d.history = history;
    await api("pass", "PUT", `/items/${it.id}`, { body: { aad: 2, key_version: v.key_version, revision: it.revision, data: await C.sealJson(v.key, d, C.itemAad(it.id, v.id, it.revision + 1)) } });
    return log(has(p, "json") ? JSON.stringify({ id: it.id, path: `${v.name}/${d.name}` }) : `Changed ${v.name}/${d.name}`);
  }
  if (cmd === "rm") {
    const it = itemByRef(s, ref!);
    await confirm(`Delete ${it.path} (and its files) for everyone in the vault? It stays in the bin in Pass for 30 days.`, p);
    await api("pass", "DELETE", `/items/${it.id}`);
    return log(has(p, "json") ? JSON.stringify({ id: it.id, path: it.path, deleted: true }) : `Deleted ${it.path}`);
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
    await checkKeys(s, [who], p);
    const r = await api("pass", "POST", `/vaults/${v.id}/members`, { body: { user_id: who.user_id, role, key_version: v.key_version,
      wrapped_key: await C.sealTo(who.public_key, v.raw, C.vaultKeyAad(v.id, v.key_version, who.public_key)) } });
    if (has(p, "json")) return log(JSON.stringify({ vault: v.name, email: who.email, role: ROLE[r.role] }));
    return log(`Shared ${v.name} with ${who.email} (${ROLE[r.role]}${r.role !== role ? ": they're a viewer in the org" : ""})`);
  }
  if (cmd === "role") {
    const who = (await people()).find((x) => String(x.email).toLowerCase() === a3!.toLowerCase());
    if (!who) return die(`${a3} isn't in this organization.`);
    const r = await api("pass", "PUT", `/vaults/${v.id}/members/${who.user_id}`, { body: { role: ROLE_IN[a4!] } });
    return log(has(p, "json") ? JSON.stringify({ vault: v.name, email: who.email, role: ROLE[r.role] }) : `${who.email}: ${ROLE[r.role]} in ${v.name}`);
  }
  // unshare
  const ms = await api("pass", "GET", `/vaults/${v.id}/members`);
  const m = ms.data.find((x: any) => String(x.email ?? "").toLowerCase() === a3!.toLowerCase());
  if (!m) return die(`${a3} isn't a member of ${v.name}.`);
  if (m.user_id === s.me.user) return die("You can't remove yourself here: leave the vault in the browser.");
  await confirm(`Remove ${m.email} from ${v.name}? The vault gets a new key; treat what they already saw as exposed.`, p);
  await rekey(s, v, [m.user_id], p);
  log(has(p, "json") ? JSON.stringify({ vault: v.name, email: m.email, removed: true }) : `Removed ${m.email} from ${v.name}; the vault has a new key`);
}
