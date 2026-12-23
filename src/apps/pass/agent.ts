// `vall pass ssh-agent`: an SSH agent (draft-miller-ssh-agent) on a Unix socket that serves the SSH keys stored in Pass. Keys are
// decrypted here at unlock and kept in this process's memory only; nothing is written to disk. Ed25519, ECDSA P-256/384 and RSA
// (rsa-sha2-256/512) from unencrypted OpenSSH private keys (what Pass's generator makes and what Pass stores: the vault encrypts them).
// Only list and sign are answered; adding, removing, locking and extensions are refused.
import { chmodSync, existsSync, lstatSync, unlinkSync } from "node:fs";
type Bytes = Uint8Array<ArrayBuffer>;
const S = crypto.subtle, te = new TextEncoder(), td = new TextDecoder();

// ---- SSH wire format ----
const cat = (...xs: Uint8Array[]) => { const o = new Uint8Array(xs.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of xs) { o.set(x, i); i += x.length; } return o as Bytes; };
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const sshStr = (x: Uint8Array | string) => { const b = typeof x === "string" ? te.encode(x) : x; return cat(u32(b.length), b); };
/** An mpint: big-endian, leading zeros dropped, a 0 byte added when the top bit is set. */
const mpint = (b: Uint8Array) => { let i = 0; while (i < b.length && b[i] === 0) i++; let x = b.slice(i); if (x.length && x[0] & 0x80) x = cat(new Uint8Array([0]), x); return sshStr(x); };
class Reader {
  i = 0;
  constructor(public b: Uint8Array) {}
  u32() { if (this.i + 4 > this.b.length) throw new Error("short"); const n = new DataView(this.b.buffer, this.b.byteOffset).getUint32(this.i); this.i += 4; return n; }
  bytes() { const n = this.u32(); if (this.i + n > this.b.length) throw new Error("short"); const x = this.b.slice(this.i, this.i + n); this.i += n; return x; }
  str() { return td.decode(this.bytes()); }
}
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const b64u = (u: Uint8Array) => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const unmp = (b: Uint8Array) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; return b.slice(i); };
const pad = (b: Uint8Array, n: number) => { const x = unmp(b); const o = new Uint8Array(n); o.set(x.slice(-n), n - Math.min(n, x.length)); return o; };
const big = (b: Uint8Array) => BigInt(`0x${Array.from(unmp(b), (x) => x.toString(16).padStart(2, "0")).join("") || "0"}`);
const unbig = (n: bigint) => { let h = n.toString(16); if (h.length % 2) h = `0${h}`; return Uint8Array.from(h.match(/../g)!, (x) => parseInt(x, 16)); };

export type AgentKey = { blob: Bytes; comment: string; type: string; sign: (data: Uint8Array, flags: number) => Promise<Bytes> };
const CURVES: Record<string, { curve: "P-256" | "P-384"; hash: string; n: number }> = {
  "ecdsa-sha2-nistp256": { curve: "P-256", hash: "SHA-256", n: 32 }, "ecdsa-sha2-nistp384": { curve: "P-384", hash: "SHA-384", n: 48 } };

/** Reads an OpenSSH private key ("-----BEGIN OPENSSH PRIVATE KEY-----", not passphrase-protected) into an agent key. */
export async function loadKey(pem: string, fallbackComment = ""): Promise<AgentKey> {
  const m = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]+?)-----END OPENSSH PRIVATE KEY-----/.exec(pem);
  if (!m) throw new Error("not an OpenSSH private key");
  const raw = unb64(m[1].replace(/\s+/g, ""));
  const magic = "openssh-key-v1\0";
  if (td.decode(raw.slice(0, magic.length)) !== magic) throw new Error("not an OpenSSH private key");
  const r = new Reader(raw.slice(magic.length));
  const cipher = r.str(); r.str(); r.bytes();
  if (cipher !== "none") throw new Error("protected with a passphrase (not supported: store it without one, the vault encrypts it)");
  if (r.u32() !== 1) throw new Error("more than one key in the file");
  const blob = r.bytes() as Bytes, p = new Reader(r.bytes());
  if (p.u32() !== p.u32()) throw new Error("damaged key (check bytes differ)");
  const type = p.str();
  if (type === "ssh-ed25519") {
    const pub = p.bytes(), sec = p.bytes(), comment = p.str() || fallbackComment;
    const key = await S.importKey("jwk", { kty: "OKP", crv: "Ed25519", x: b64u(pub), d: b64u(sec.slice(0, 32)) }, { name: "Ed25519" } as any, false, ["sign"]);
    return { blob, comment, type, sign: async (data) => cat(sshStr(type), sshStr(new Uint8Array(await S.sign({ name: "Ed25519" } as any, key, data as Bytes)))) };
  }
  if (CURVES[type]) {
    const c = CURVES[type]; p.str(); const q = p.bytes(), d = p.bytes(), comment = p.str() || fallbackComment;
    const key = await S.importKey("jwk", { kty: "EC", crv: c.curve, x: b64u(q.slice(1, 1 + c.n)), y: b64u(q.slice(1 + c.n)), d: b64u(pad(d, c.n)) }, { name: "ECDSA", namedCurve: c.curve }, false, ["sign"]);
    return { blob, comment, type, sign: async (data) => {
      const sig = new Uint8Array(await S.sign({ name: "ECDSA", hash: c.hash }, key, data as Bytes));
      return cat(sshStr(type), sshStr(cat(mpint(sig.slice(0, c.n)), mpint(sig.slice(c.n)))));
    } };
  }
  if (type === "ssh-rsa") {
    const n = p.bytes(), e = p.bytes(), d = p.bytes(), iqmp = p.bytes(), pp = p.bytes(), qq = p.bytes(), comment = p.str() || fallbackComment;
    const D = big(d), jwk = { kty: "RSA", n: b64u(unmp(n)), e: b64u(unmp(e)), d: b64u(unmp(d)), p: b64u(unmp(pp)), q: b64u(unmp(qq)),
      dp: b64u(unbig(D % (big(pp) - 1n))), dq: b64u(unbig(D % (big(qq) - 1n))), qi: b64u(unmp(iqmp)) };
    const k256 = await S.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
    const k512 = await S.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, false, ["sign"]);
    return { blob, comment, type, sign: async (data, flags) => {
      if (!(flags & 6)) throw new Error("ssh-rsa (SHA-1) signatures are refused: use rsa-sha2-256 or -512");
      const alg = flags & 4 ? "rsa-sha2-512" : "rsa-sha2-256";
      return cat(sshStr(alg), sshStr(new Uint8Array(await S.sign("RSASSA-PKCS1-v1_5", alg === "rsa-sha2-512" ? k512 : k256, data as Bytes))));
    } };
  }
  throw new Error(`key type ${type} isn't supported`);
}

/** Answers one agent request (type byte + payload). Unknown or refused requests: SSH_AGENT_FAILURE (5). */
export async function answer(keys: AgentKey[], msg: Uint8Array, onSign?: (k: AgentKey) => Promise<boolean> | boolean): Promise<Bytes> {
  const FAILURE = new Uint8Array([5]) as Bytes;
  try {
    if (msg[0] === 11) { // SSH_AGENTC_REQUEST_IDENTITIES → SSH_AGENT_IDENTITIES_ANSWER
      return cat(new Uint8Array([12]), u32(keys.length), ...keys.flatMap((k) => [sshStr(k.blob), sshStr(k.comment)]));
    }
    if (msg[0] === 13) { // SSH_AGENTC_SIGN_REQUEST → SSH_AGENT_SIGN_RESPONSE
      const r = new Reader(msg.slice(1)), blob = r.bytes(), data = r.bytes(), flags = r.u32();
      const k = keys.find((x) => x.blob.length === blob.length && x.blob.every((v, i) => v === blob[i]));
      if (!k || (onSign && !(await onSign(k)))) return FAILURE;
      return cat(new Uint8Array([14]), sshStr(await k.sign(data, flags)));
    }
  } catch { /* malformed: failure */ }
  return FAILURE;
}

/** Serves the agent protocol on a Unix socket (0600). Returns a stop function. */
export function serve(path: string, keys: () => AgentKey[], onSign?: (k: AgentKey) => Promise<boolean> | boolean) {
  const old = lstatSync(path, { throwIfNoEntry: false });
  if (old && !old.isSocket()) throw new Error(`${path} exists and isn't a socket`); // --socket <a file of yours> deleted it
  if (old) unlinkSync(path);
  const bufs = new WeakMap<object, Uint8Array>();
  const server = Bun.listen<{}>({ unix: path, socket: {
    open(s) { s.data = {}; bufs.set(s, new Uint8Array(0)); },
    async data(s, chunk) {
      let buf = cat(bufs.get(s) ?? new Uint8Array(0), chunk);
      while (buf.length >= 4) {
        const n = new DataView(buf.buffer, buf.byteOffset).getUint32(0);
        if (n > 256 * 1024) { s.end(); return; }
        if (buf.length < 4 + n) break;
        const msg = buf.slice(4, 4 + n); buf = buf.slice(4 + n);
        bufs.set(s, buf);
        const out = await answer(keys(), msg, onSign);
        s.write(cat(u32(out.length), out));
      }
      bufs.set(s, buf);
    },
  } });
  chmodSync(path, 0o600);
  return () => { server.stop(true); if (existsSync(path)) unlinkSync(path); };
}
/** "SHA256:…" of a key blob, like ssh-keygen -l. */
export const fingerprint = async (blob: Uint8Array) => `SHA256:${b64(new Uint8Array(await S.digest("SHA-256", blob as Bytes))).replace(/=+$/, "")}`;
