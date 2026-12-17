// Copied from vall-pass/src/crypto.ts (the source of truth: browser client, server tests and this CLI must agree).
// Re-copy it when Pass changes its scheme; test/unit.test.ts checks a sealed round trip.
// Pass crypto: WebCrypto only, no hand-rolled primitives. Runs in the browser (bundled into /app.js), in Bun (CLI, e2e).
// Scheme (README "Encryption", pinned: any change here is a new format version, never a silent tweak):
//   Two-secret key derivation (2SKD, as 1Password): the master password and a 128-bit Secret Key made on the device, never sent to vAll.
//     password bits = PBKDF2-HMAC-SHA256(NFKC(password), salt 16 B, 600,000 iterations) → 32 B
//     secret bits   = HKDF-SHA256(ikm = Secret Key 16 B, salt = account id, info "vall-pass secret key v1") → 32 B
//     unlock key    = HKDF-SHA256(ikm = password bits ‖ secret bits, salt, info "vall-pass 2SKD v1:<account id>") → AES-256-GCM key
//     check         = HKDF-SHA256(Secret Key, salt = account id, info "vall-pass secret key check v1") → 16 B, stored, so a wrong
//                     Secret Key is told apart from a wrong password (it reveals nothing: the Secret Key is 128 random bits).
//   Secret Key text: "V1-<account id, 6 base32>-<26 base32 = 128 bits, groups 5-5-5-5-6>"; kept on each device and in the Emergency Kit.
//   unlock key --AES-GCM--> account key (32 random bytes)
//   recovery key (160 random bits) --HKDF-SHA256--> recovery key key --AES-GCM--> the same account key
//   account key --AES-GCM--> ECDH P-256 private key (pkcs8); the public key (spki) is stored in the clear
//   vault key (32 random bytes) --ECIES: ephemeral ECDH P-256 + HKDF-SHA256 + AES-GCM--> one copy per member
//   vault key --AES-GCM--> every item (JSON) and the vault name
// A leaked database can't be brute-forced on the password alone: every guess also needs the 128-bit Secret Key.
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
/** Password-only derivation: export files (and, until every keyset is upgraded, the pre-Secret-Key keysets). */
export type PwKdf = { alg: "PBKDF2-SHA256"; iter: number; salt: string };
/** A keyset's derivation: password + Secret Key (2SKD). `account` and `check` are not secret. */
export type Kdf = { alg: "2SKD-PBKDF2-SHA256"; iter: number; salt: string; account: string; check: string };
export type Keyset = { kdf: Kdf | PwKdf; wrapped_pw: Box; wrapped_rk: Box; public_key: string; private_key: Box };
export type Secret = { pw: string; sk: string } | { rk: string };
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

// ---- account: master password + Secret Key, recovery key, key pair ----
async function passwordKey(pw: string, kdf: PwKdf) {
  const base = await S.importKey("raw", te.encode(pw.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return S.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt: unb64(kdf.salt), iterations: kdf.iter }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const hkdf = async (ikm: Bytes, salt: Bytes, info: string, bits = 256) =>
  new Uint8Array(await S.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: te.encode(info) }, await S.importKey("raw", ikm, "HKDF", false, ["deriveBits"]), bits));
/** A Secret Key as text: "V1-ACCOUNT-XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX". */
export type SecretKey = { account: string; raw: Bytes; text: string };
const skText = (account: string, raw: Bytes) => `V1-${account}-${toBase32(raw).match(/^(.{5})(.{5})(.{5})(.{5})(.{6})$/)!.slice(1).join("-")}`;
/** Reads a typed or pasted Secret Key (any case, spaces or dashes; 0/1/8 read as O/I/B). Throws when it isn't one. */
export function parseSecretKey(s: string): SecretKey {
  const t = s.toUpperCase().replace(/[\s-]/g, "");
  const m = /^V1([A-Z2-7]{6})([A-Z2-7]{26})$/.exec(t.slice(0, 2) + t.slice(2).replace(/0/g, "O").replace(/1/g, "I").replace(/8/g, "B"));
  if (!m) throw new Error("That isn't a Secret Key. It looks like V1-XXXXXX-XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX.");
  const raw = base32(m[2]) as Bytes;
  return { account: m[1], raw, text: skText(m[1], raw) };
}
/** A new Secret Key (for a new account id, or a fresh key on the same account). */
export function newSecretKey(account = toBase32(rand(4)).slice(0, 6)): SecretKey {
  const raw = rand(16);
  return { account, raw, text: skText(account, raw) };
}
const skCheck = async (sk: SecretKey) => b64(await hkdf(sk.raw, te.encode(sk.account) as Bytes, "vall-pass secret key check v1", 128));
async function unlockKey(pw: string, kdf: Kdf, sk: SecretKey) {
  const base = await S.importKey("raw", te.encode(pw.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
  const pwBits = new Uint8Array(await S.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64(kdf.salt), iterations: kdf.iter }, base, 256)) as Bytes;
  const skBits = await hkdf(sk.raw, te.encode(kdf.account) as Bytes, "vall-pass secret key v1");
  return aesKey(await hkdf(cat(pwBits, skBits), unb64(kdf.salt) as Bytes, `vall-pass 2SKD v1:${kdf.account}`));
}
async function recoveryKey(rk: string) {
  const base = await S.importKey("raw", base32(rk), "HKDF", false, ["deriveKey"]);
  return S.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode("vall-pass recovery v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const aad = { pw: (pk: string) => `keyset:${pk}:password`, rk: (pk: string) => `keyset:${pk}:recovery`, sk: (pk: string) => `keyset:${pk}:private` };
const newPwKdf = (): PwKdf => ({ alg: "PBKDF2-SHA256", iter: KDF_ITER, salt: b64(rand(16)) });
const newKdf = async (sk: SecretKey): Promise<Kdf> => ({ alg: "2SKD-PBKDF2-SHA256", iter: KDF_ITER, salt: b64(rand(16)), account: sk.account, check: await skCheck(sk) });
const importPrivate = (pkcs8: Bytes) => S.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]);
/** True for a keyset made before Secret Keys (password only): it is upgraded at its next unlock (upgradeKeyset). */
export const isLegacy = (k: Keyset) => k.kdf.alg !== "2SKD-PBKDF2-SHA256";
/** The keyset's account id (on the Secret Key and the Emergency Kit), or null for a legacy keyset. */
export const accountOf = (k: Keyset) => (k.kdf.alg === "2SKD-PBKDF2-SHA256" ? k.kdf.account : null);
/** Checks a Secret Key against a keyset without the password: the right account and the right key. Throws with a plain message. */
export async function checkSecretKey(k: Keyset, sk: string) {
  if (k.kdf.alg !== "2SKD-PBKDF2-SHA256") throw new Error("This account has no Secret Key yet.");
  const p = parseSecretKey(sk);
  if (p.account !== k.kdf.account) throw new Error("That Secret Key belongs to another account.");
  if ((await skCheck(p)) !== k.kdf.check) throw new Error("That Secret Key doesn't match this account.");
  return p;
}

/** New account: returns what the server stores, the one-time recovery key, the Secret Key (device + Emergency Kit) and the unlocked private key. */
export async function createKeyset(pw: string) {
  const ku = rand(32), sk = newSecretKey(), kdf = await newKdf(sk);
  const rk = toBase32(rand(20)).match(/.{4}/g)!.join("-");
  const pair = await S.generateKey(EC, true, ["deriveBits"]) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await S.exportKey("pkcs8", pair.privateKey));
  const pk = b64(await S.exportKey("spki", pair.publicKey));
  const keyset: Keyset = {
    kdf, wrapped_pw: await seal(await unlockKey(pw, kdf, sk), ku, aad.pw(pk)),
    wrapped_rk: await seal(await recoveryKey(rk), ku, aad.rk(pk)),
    public_key: pk, private_key: await seal(await aesKey(ku), pkcs8, aad.sk(pk)),
  };
  return { keyset, recoveryKey: rk, secretKey: sk.text, privateKey: await importPrivate(pkcs8) };
}
async function accountKey(k: Keyset, secret: Secret) {
  if ("rk" in secret) {
    try { return await open(await recoveryKey(secret.rk), k.wrapped_rk, aad.rk(k.public_key)); } catch { throw new Error("That recovery key doesn't match."); }
  }
  if (isLegacy(k)) throw new Error("This account needs its Secret Key set up first.");
  const sk = await checkSecretKey(k, secret.sk);
  try { return await open(await unlockKey(secret.pw, k.kdf as Kdf, sk), k.wrapped_pw, aad.pw(k.public_key)); } catch { throw new Error("Wrong master password."); }
}
const privateOf = async (k: Keyset, ku: Bytes) => importPrivate(await open(await aesKey(ku), k.private_key, aad.sk(k.public_key)));
/** Unlock with the master password and Secret Key (or the recovery key). Throws on a wrong secret, saying which. */
export async function unlock(k: Keyset, secret: Secret) {
  return privateOf(k, await accountKey(k, secret));
}
/** New master password and/or Secret Key, given the current pair or the recovery key. `sk` is the Secret Key to use from now on
 *  (the same one, or newSecretKey(account) when it was lost). Returns the fields to store. */
export async function rewrapPassword(k: Keyset, secret: Secret, newPw: string, sk: string) {
  const ku = await accountKey(k, secret), p = parseSecretKey(sk), kdf = await newKdf(p);
  return { kdf, wrapped_pw: await seal(await unlockKey(newPw, kdf, p), ku, aad.pw(k.public_key)) };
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
  const { keyset, recoveryKey: rk, secretKey: sk, privateKey } = await createKeyset("correct horse");
  await unlock(keyset, { pw: "correct horse", sk });
  assert(await unlock(keyset, { pw: "wrong", sk }).then(() => false, () => true), "wrong password refused");
  assert(await unlock(keyset, { pw: "correct horse", sk: newSecretKey(accountOf(keyset)!).text }).then(() => false, () => true), "wrong secret key refused");
  const other = (await createKeyset("x")).keyset;
  assert(await unlock({ ...keyset, public_key: other.public_key }, { pw: "correct horse", sk }).then(() => false, () => true), "keyset bound to its key pair");
  const re = await rewrapPassword(keyset, { rk }, "new pw", sk);
  await unlock({ ...keyset, ...re }, { pw: "new pw", sk });
  const vk = newVaultKey(), aadV = vaultKeyAad("1", 1, keyset.public_key);
  const sealed = await sealTo(keyset.public_key, vk, aadV);
  assert(b64(await unsealRaw(privateKey, keyset.public_key, sealed, aadV)) === b64(vk), "ECIES round trip");
  assert(await unsealRaw(privateKey, keyset.public_key, sealed, vaultKeyAad("2", 1, keyset.public_key)).then(() => false, () => true), "sealed key bound to its vault");
  const k = await vaultKey(vk), box = await sealJson(k, { password: "hunter2" }, itemAad("11", "1"));
  assert((await openJson(k, box, itemAad("11", "1"))).password === "hunter2", "item round trip");
  assert(await openJson(k, box, itemAad("11", "3")).then(() => false, () => true), "item bound to its vault");
  console.log("crypto self-check ok");
}
