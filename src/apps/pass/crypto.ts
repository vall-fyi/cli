// Copied from vall-pass/src/crypto.ts (the source of truth: browser client, server tests and this CLI must agree).
// Re-copy it when Pass changes its scheme; test/unit.test.ts checks a sealed round trip.
// Pass crypto: WebCrypto only, no hand-rolled primitives. Runs in the browser (bundled into /app.js), in Bun (CLI, e2e).
// Scheme (README "Encryption"):
//   master password --PBKDF2-SHA256(600k, salt)--> password key --AES-GCM--> account key (32 random bytes)
//   recovery key (160 random bits) --HKDF-SHA256--> recovery key key --AES-GCM--> the same account key
//   account key --AES-GCM--> ECDH P-256 private key (pkcs8); the public key (spki) is stored in the clear
//   vault key (32 random bytes) --ECIES: ephemeral ECDH P-256 + HKDF-SHA256 + AES-GCM--> one copy per member
//   vault key --AES-GCM--> every item (JSON) and the vault name
// Every ciphertext carries AAD naming what it is (keyset, vault, version, member, item), so the server can't swap blobs around.
// People are named by their public key, not their user id: user ids belong to accounts and may change (ADR 0011), and the
// public key identifies whose keys these are just as well (vault keys are sealed to it anyway). Vault and item ids are Pass's own.
type Bytes = Uint8Array<ArrayBuffer>;
const te = new TextEncoder(), td = new TextDecoder();
const S = crypto.subtle;
export const b64 = (b: ArrayBuffer | Uint8Array) => {
  const u = b instanceof Uint8Array ? b : new Uint8Array(b);
  let s = ""; for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s);
};
export const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n));

export type Box = { iv: string; ct: string };
export type Sealed = { epk: string; iv: string; ct: string };
export type Kdf = { alg: "PBKDF2-SHA256"; iter: number; salt: string };
export type Keyset = { kdf: Kdf; wrapped_pw: Box; wrapped_rk: Box; public_key: string; private_key: Box };
export const KDF_ITER = 600_000;
const EC = { name: "ECDH", namedCurve: "P-256" } as const;

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(s: string) {
  const clean = s.toUpperCase().replace(/[\s=-]/g, "");
  if (!/^[A-Z2-7]+$/.test(clean)) throw new Error("Not base32.");
  const out: number[] = [];
  let bits = 0, val = 0;
  for (const ch of clean) { val = (val << 5) | B32.indexOf(ch); bits += 5; if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
const toBase32 = (u: Bytes) => {
  let bits = 0, val = 0, s = "";
  for (const x of u) { val = (val << 8) | x; bits += 8; while (bits >= 5) { s += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  return bits ? s + B32[(val << (5 - bits)) & 31] : s;
};

const aesKey = (raw: Bytes) => S.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
export async function seal(key: CryptoKey, data: Bytes, aad: string): Promise<Box> {
  const iv = rand(12);
  return { iv: b64(iv), ct: b64(await S.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(aad) }, key, data)) };
}
export async function open(key: CryptoKey, box: Box, aad: string) {
  return new Uint8Array(await S.decrypt({ name: "AES-GCM", iv: unb64(box.iv), additionalData: te.encode(aad) }, key, unb64(box.ct)));
}
export const sealJson = (key: CryptoKey, v: unknown, aad: string) => seal(key, te.encode(JSON.stringify(v)), aad);
export const openJson = async <T = any>(key: CryptoKey, box: Box, aad: string): Promise<T> => JSON.parse(td.decode(await open(key, box, aad)));

// ---- account: master password, recovery key, key pair ----
async function passwordKey(pw: string, kdf: Kdf) {
  const base = await S.importKey("raw", te.encode(pw.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return S.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: unb64(kdf.salt), iterations: kdf.iter }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function recoveryKey(rk: string) {
  const base = await S.importKey("raw", base32(rk), "HKDF", false, ["deriveKey"]);
  return S.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode("vall-pass recovery v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const aad = { pw: (pk: string) => `keyset:${pk}:password`, rk: (pk: string) => `keyset:${pk}:recovery`, sk: (pk: string) => `keyset:${pk}:private` };
const newKdf = (): Kdf => ({ alg: "PBKDF2-SHA256", iter: KDF_ITER, salt: b64(rand(16)) });
const importPrivate = (pkcs8: Bytes) => S.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]);

/** New account: returns what the server stores, the one-time recovery key, and the unlocked private key. */
export async function createKeyset(pw: string) {
  const ku = rand(32), kdf = newKdf();
  const rk = toBase32(rand(20)).match(/.{4}/g)!.join("-");
  const pair = await S.generateKey(EC, true, ["deriveBits"]) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await S.exportKey("pkcs8", pair.privateKey));
  const pk = b64(await S.exportKey("spki", pair.publicKey));
  const keyset: Keyset = {
    kdf, wrapped_pw: await seal(await passwordKey(pw, kdf), ku, aad.pw(pk)),
    wrapped_rk: await seal(await recoveryKey(rk), ku, aad.rk(pk)),
    public_key: pk, private_key: await seal(await aesKey(ku), pkcs8, aad.sk(pk)),
  };
  return { keyset, recoveryKey: rk, privateKey: await importPrivate(pkcs8) };
}
async function accountKey(k: Keyset, secret: { pw: string } | { rk: string }) {
  try {
    return "pw" in secret ? await open(await passwordKey(secret.pw, k.kdf), k.wrapped_pw, aad.pw(k.public_key))
      : await open(await recoveryKey(secret.rk), k.wrapped_rk, aad.rk(k.public_key));
  } catch { throw new Error("pw" in secret ? "Wrong master password." : "That recovery key doesn't match."); }
}
/** Unlock with the master password (or the recovery key). Throws on a wrong secret. */
export async function unlock(k: Keyset, secret: { pw: string } | { rk: string }) {
  const ku = await accountKey(k, secret);
  return importPrivate(await open(await aesKey(ku), k.private_key, aad.sk(k.public_key)));
}
/** New master password, given the old one or the recovery key. Returns the fields to store. */
export async function rewrapPassword(k: Keyset, secret: { pw: string } | { rk: string }, newPw: string) {
  const ku = await accountKey(k, secret), kdf = newKdf();
  return { kdf, wrapped_pw: await seal(await passwordKey(newPw, kdf), ku, aad.pw(k.public_key)) };
}

// ---- vault keys sealed to a member's public key (ECIES) ----
async function ecdhAes(priv: CryptoKey, pub: CryptoKey, salt: Bytes) {
  const shared = await S.deriveBits({ name: "ECDH", public: pub }, priv, 256);
  const base = await S.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return S.deriveKey({ name: "HKDF", hash: "SHA-256", salt, info: te.encode("vall-pass vault key v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const cat = (a: Bytes, b: Bytes) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o; };
/** A vault key sealed to one member: names the vault, key version and the member's public key. */
export const vaultKeyAad = (vaultId: string, version: number, memberPublicKey: string) => `vault:${vaultId}:v${version}:member:${memberPublicKey}`;
export async function sealTo(publicKey: string, data: Bytes, aadStr: string): Promise<Sealed> {
  const pub = await S.importKey("spki", unb64(publicKey), EC, false, []);
  const eph = await S.generateKey(EC, true, ["deriveBits"]) as CryptoKeyPair;
  const epk = new Uint8Array(await S.exportKey("raw", eph.publicKey));
  const box = await seal(await ecdhAes(eph.privateKey, pub, cat(epk, unb64(publicKey))), data, aadStr);
  return { epk: b64(epk), ...box };
}
export async function unsealRaw(priv: CryptoKey, myPublicKey: string, s: Sealed, aadStr: string) {
  const epk = await S.importKey("raw", unb64(s.epk), EC, false, []);
  return open(await ecdhAes(priv, epk, cat(unb64(s.epk), unb64(myPublicKey))), s, aadStr);
}
export const newVaultKey = () => rand(32);
export const vaultKey = aesKey;
export const itemAad = (itemId: string, vaultId: string) => `item:${itemId}:vault:${vaultId}`;
export const nameAad = (vaultId: string) => `vault:${vaultId}:name`;

/** Short public-key fingerprint to compare out of band. */
export async function fingerprint(publicKey: string) {
  const h = new Uint8Array(await S.digest("SHA-256", unb64(publicKey)));
  return Array.from(h.slice(0, 10), (x) => x.toString(16).padStart(2, "0")).join("").match(/.{4}/g)!.join(" ");
}

// ---- password generator (uniform: rejection sampling) ----
const SETS = { lower: "abcdefghijkmnopqrstuvwxyz", upper: "ABCDEFGHJKLMNPQRSTUVWXYZ", digits: "23456789", symbols: "!#$%&*+-=?@^_~" };
export type GenOpts = { length: number; upper: boolean; digits: boolean; symbols: boolean };
function pick(n: number) {
  const lim = Math.floor(2 ** 32 / n) * n, buf = new Uint32Array(1);
  for (;;) { crypto.getRandomValues(buf); if (buf[0] < lim) return buf[0] % n; }
}
export function generate(o: GenOpts = { length: 20, upper: true, digits: true, symbols: true }) {
  const sets = [SETS.lower, o.upper && SETS.upper, o.digits && SETS.digits, o.symbols && SETS.symbols].filter(Boolean) as string[];
  const all = sets.join(""), len = Math.max(8, Math.min(128, o.length | 0));
  for (;;) {
    const s = Array.from({ length: len }, () => all[pick(all.length)]).join("");
    if (sets.every((set) => [...s].some((ch) => set.includes(ch)))) return s;
  }
}

// ---- TOTP (RFC 6238), computed on the device ----
export type Totp = { secret: Bytes; digits: number; period: number; algo: "SHA-1" | "SHA-256" | "SHA-512" };
/** Accepts an otpauth:// URI or a bare base32 secret. */
export function parseTotp(s: string): Totp | null {
  s = s.trim();
  if (!s) return null;
  try {
    if (s.startsWith("otpauth://")) {
      const u = new URL(s), q = u.searchParams;
      const algo = (q.get("algorithm") ?? "SHA1").toUpperCase().replace("SHA", "SHA-") as Totp["algo"];
      if (!["SHA-1", "SHA-256", "SHA-512"].includes(algo)) return null;
      const digits = Number(q.get("digits") ?? 6), period = Number(q.get("period") ?? 30);
      if (!(digits >= 6 && digits <= 8 && period > 0 && period <= 300)) return null;
      return { secret: base32(q.get("secret") ?? ""), digits, period, algo };
    }
    return { secret: base32(s), digits: 6, period: 30, algo: "SHA-1" };
  } catch { return null; }
}
export async function totp(t: Totp, now = Date.now()) {
  const counter = Math.floor(now / 1000 / t.period);
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(4, counter >>> 0); new DataView(msg.buffer).setUint32(0, Math.floor(counter / 2 ** 32));
  const key = await S.importKey("raw", t.secret, { name: "HMAC", hash: t.algo }, false, ["sign"]);
  const h = new Uint8Array(await S.sign("HMAC", key, msg));
  const o = h[h.length - 1] & 15;
  const bin = ((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return { code: String(bin % 10 ** t.digits).padStart(t.digits, "0"), remaining: t.period - (Math.floor(now / 1000) % t.period) };
}

// Self-check: bun src/crypto.ts
if (typeof process !== "undefined" && import.meta.main) {
  const assert = (c: unknown, m: string) => { if (!c) throw new Error(m); };
  const rfc = { secret: te.encode("12345678901234567890"), digits: 8, period: 30, algo: "SHA-1" as const };
  assert((await totp(rfc, 59_000)).code === "94287082", "TOTP RFC 6238 vector T=59");
  assert((await totp(rfc, 1111111109_000)).code === "07081804", "TOTP RFC 6238 vector T=1111111109");
  assert(toBase32(base32("JBSWY3DPEHPK3PXP")) === "JBSWY3DPEHPK3PXP", "base32 round trip");
  const p = generate({ length: 32, upper: true, digits: true, symbols: true });
  assert(p.length === 32 && /[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p) && /[^a-zA-Z\d]/.test(p), "generator classes");
  const { keyset, recoveryKey: rk, privateKey } = await createKeyset("correct horse");
  await unlock(keyset, { pw: "correct horse" });
  assert(await unlock(keyset, { pw: "wrong" }).then(() => false, () => true), "wrong password refused");
  const other = (await createKeyset("x")).keyset;
  assert(await unlock({ ...keyset, public_key: other.public_key }, { pw: "correct horse" }).then(() => false, () => true), "keyset bound to its key pair");
  const re = await rewrapPassword(keyset, { rk }, "new pw");
  await unlock({ ...keyset, ...re }, { pw: "new pw" });
  const vk = newVaultKey(), aadV = vaultKeyAad("1", 1, keyset.public_key);
  const sealed = await sealTo(keyset.public_key, vk, aadV);
  assert(b64(await unsealRaw(privateKey, keyset.public_key, sealed, aadV)) === b64(vk), "ECIES round trip");
  assert(await unsealRaw(privateKey, keyset.public_key, sealed, vaultKeyAad("2", 1, keyset.public_key)).then(() => false, () => true), "sealed key bound to its vault");
  const k = await vaultKey(vk), box = await sealJson(k, { password: "hunter2" }, itemAad("11", "1"));
  assert((await openJson(k, box, itemAad("11", "1"))).password === "hunter2", "item round trip");
  assert(await openJson(k, box, itemAad("11", "3")).then(() => false, () => true), "item bound to its vault");
  console.log("crypto self-check ok");
}
