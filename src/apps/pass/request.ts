// Pass agent access (vall pass request, and pass_request_item in `vall mcp`): ask for ONE item; a person approves in Pass and their browser
// seals the answer to a one-time key made here. The private half never leaves this process, so neither Pass nor the network sees the secret.
import { api } from "../../core/http";
import { readJson, writeJson } from "../../core/config";
import * as C from "./crypto";

export type AgentAsk = { item?: string; vault?: string; query?: string; field?: string; reason: string; client?: string };
/** `codeRequired`: the vault or org wants the approver to type the code, so whoever asks must show it to them. */
export type Pending = { id: string; code: string; codeRequired: boolean; approveUrl: string; priv: CryptoKey; pub: string };
const pending = new Map<string, Pending>(); // request id → its one-time key (this process only)

/** Sends the request with a fresh one-time key. */
export async function ask(a: AgentAsk): Promise<Pending> {
  const kp = await C.newKeyPair();
  const r = await api("pass", "POST", "/agent-requests", { body: { ...a, public_key: kp.publicKey } });
  const code = await C.requestCode(kp.publicKey); // computed here: the approver's page shows the same code unless Pass swapped the key
  const p = { id: r.id as string, code, codeRequired: r.code_required === true, approveUrl: String(r.approve_url ?? ""), priv: await C.importPrivateKey(kp.pkcs8), pub: kp.publicKey };
  pending.set(p.id, p);
  return p;
}
export type Outcome = { id: string; status: string; answer?: C.AgentAnswer; itemId?: string };
/** Waits up to `seconds` (in 25 s long polls) and opens the answer once it comes. */
export async function wait(id: string, seconds: number): Promise<Outcome> {
  const p = pending.get(id);
  const until = Date.now() + seconds * 1000;
  for (;;) {
    const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    const r = await api("pass", "GET", `/agent-requests/${id}`, { query: { wait: Math.min(25, left) } });
    if (r.sealed) {
      if (!p) return { id, status: "delivered" }; // asked from another process: its key is gone with it
      const raw = await C.unsealRaw(p.priv, p.pub, r.sealed, C.agentAad(id, r.item_id, p.pub));
      pending.delete(id);
      return { id, status: "delivered", answer: JSON.parse(new TextDecoder().decode(raw)), itemId: r.item_id };
    }
    if (r.status !== "pending") { if (r.status !== "approved") pending.delete(id); return { id, status: r.status }; }
    if (Date.now() >= until) return { id, status: "pending" };
  }
}

export type SaveAsk = { name: string; reason: string; username?: string; url?: string; vault?: string; client?: string; password?: string; totp?: string; notes?: string; generate?: boolean };
export type Saved = { id: string; status: string; approveUrl: string; password?: string };
/** Asks the person to save a login. A password, 2FA secret or notes are sealed here to their public key, so Pass can't read them; `generate`
 *  makes a password here and returns it. The key is remembered (the pins of vall pass share): another one later stops it unless `trust`. */
export async function save(a: SaveAsk, trust = false): Promise<Saved> {
  const { password: typed, totp, notes, generate, ...shown } = a;
  const password = typed || (generate ? C.generate() : undefined);
  if (!password && !totp && !notes) return done(await api("pass", "POST", "/save-requests", { body: shown }));
  const me = await api("pass", "GET", "/me"), pub = me.keyset?.public_key as string | undefined;
  if (!pub) throw new Error("This person hasn't set up Pass yet. They open Pass once in the browser first.");
  const file = `pass-pins-${me.user}.json`, pins = readJson<Record<string, string>>(file, {});
  const kh = new Bun.CryptoHasher("sha256").update(C.unb64(pub)).digest("hex");
  if (pins[me.user] && pins[me.user] !== kh && !trust)
    throw new Error("Pass gave another key for this person than this computer saw before, so nothing was sent. If they started over in Pass, they run `vall pass save` once with --yes.");
  if (pins[me.user] !== kh) writeJson(file, { ...pins, [me.user]: kh });
  const sealed = await C.sealSave(pub, { name: a.name, username: a.username, url: a.url, password, totp, notes });
  return { ...done(await api("pass", "POST", "/save-requests", { body: { ...shown, sealed, public_key: pub } })), ...(typed ? {} : { password }) };
}
const done = (r: any): Saved => ({ id: String(r.id), status: String(r.status), approveUrl: String(r.approve_url ?? "") });
/** Waits up to `seconds` for the person's answer: saved, denied, expired, cancelled, or still pending. */
export async function saveStatus(id: string, seconds: number): Promise<string> {
  for (const until = Date.now() + seconds * 1000; ;) {
    const left = Math.max(0, Math.ceil((until - Date.now()) / 1000));
    const r = await api("pass", "GET", `/save-requests/${id}`, { query: { wait: Math.min(25, left) } });
    if (r.status !== "pending" || Date.now() >= until) return String(r.status);
  }
}
export const known = (id: string) => pending.has(id);
export const codeToType = (id: string) => { const p = pending.get(id); return p?.codeRequired ? p.code : null; };
