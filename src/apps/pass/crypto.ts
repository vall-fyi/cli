// Copied from vall-pass/src/crypto.ts (the source of truth: browser client, server tests and this CLI must agree).
// Re-copy it when Pass changes its scheme (without the generator words, the password-only migration and the self-check);
// test/unit.test.ts checks round trips, including Argon2id against a known answer.
// Pass crypto: WebCrypto only, no hand-rolled primitives. Runs in the browser (bundled into /app.js), in Bun (CLI, e2e).
// Scheme (README "Encryption", pinned: any change here is a new format version, never a silent tweak):
//   Two-secret key derivation (2SKD, as 1Password): the master password and a 128-bit Secret Key made on the device, never sent to vAll.
//     password bits = Argon2id(NFKC(password), salt 16 B, ops 3, mem 64 MiB, 1 lane) → 32 B  (libsodium.js crypto_pwhash, pinned 0.8.4)
//                     (keysets made before 2026-12-18 used PBKDF2-HMAC-SHA256, 600,000 iterations: re-wrapped at their next unlock)
//     secret bits   = HKDF-SHA256(ikm = Secret Key 16 B, salt = account id, info "vall-pass secret key v1") → 32 B
//     unlock key    = HKDF-SHA256(ikm = password bits ‖ secret bits, salt, info "vall-pass 2SKD v1:<account id>") → AES-256-GCM key
//                     (Argon2id keysets: info "vall-pass 2SKD argon2id v1:<account id>")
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
export type Bytes = Uint8Array<ArrayBuffer>;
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
/** A keyset's derivation: password (Argon2id) + Secret Key (2SKD). `account` and `check` are not secret. */
export type Kdf = { alg: "2SKD-ARGON2ID"; ops: number; mem: number; salt: string; account: string; check: string };
/** MIGRATION (2026-12-18): 2SKD with PBKDF2 for the password; re-wrapped with Argon2id at the next unlock (upgradeKdf). */
export type Pbkdf2Kdf = { alg: "2SKD-PBKDF2-SHA256"; iter: number; salt: string; account: string; check: string };
export const ARGON = { ops: 3, mem: 64 * 1024 * 1024 } as const;
type AnyKdf = Kdf | Pbkdf2Kdf;
const is2skd = (k: Keyset["kdf"]): k is AnyKdf => k.alg === "2SKD-ARGON2ID" || k.alg === "2SKD-PBKDF2-SHA256";
let sodium: any = null;
/** Argon2id from libsodium.js (WebAssembly; audited libsodium, the reference Argon2 code). Loaded on first use. */
export async function argon2id(pw: string, salt: Uint8Array, ops: number, mem: number) {
  if (!sodium) { const m = await import("libsodium-wrappers-sumo"); await m.default.ready; sodium = m.default; }
  return new Uint8Array(sodium.crypto_pwhash(32, te.encode(pw.normalize("NFKC")), salt, ops, mem, sodium.crypto_pwhash_ALG_ARGON2ID13)) as Bytes;
}
export type Keyset = { kdf: Kdf | Pbkdf2Kdf | PwKdf; wrapped_pw: Box; wrapped_rk: Box; public_key: string; private_key: Box };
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
async function unlockKey(pw: string, kdf: AnyKdf, sk: SecretKey) {
  let pwBits: Bytes;
  if (kdf.alg === "2SKD-ARGON2ID") pwBits = await argon2id(pw, unb64(kdf.salt), kdf.ops, kdf.mem);
  else {
    const base = await S.importKey("raw", te.encode(pw.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
    pwBits = new Uint8Array(await S.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64(kdf.salt), iterations: kdf.iter }, base, 256)) as Bytes;
  }
  const skBits = await hkdf(sk.raw, te.encode(kdf.account) as Bytes, "vall-pass secret key v1");
  return aesKey(await hkdf(cat(pwBits, skBits), unb64(kdf.salt) as Bytes, kdf.alg === "2SKD-ARGON2ID" ? `vall-pass 2SKD argon2id v1:${kdf.account}` : `vall-pass 2SKD v1:${kdf.account}`));
}
async function recoveryKey(rk: string) {
  const base = await S.importKey("raw", base32(rk), "HKDF", false, ["deriveKey"]);
  return S.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode("vall-pass recovery v1") }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
const aad = { pw: (pk: string) => `keyset:${pk}:password`, rk: (pk: string) => `keyset:${pk}:recovery`, sk: (pk: string) => `keyset:${pk}:private` };
const newPwKdf = (): PwKdf => ({ alg: "PBKDF2-SHA256", iter: KDF_ITER, salt: b64(rand(16)) });
const newKdf = async (sk: SecretKey): Promise<Kdf> => ({ alg: "2SKD-ARGON2ID", ops: ARGON.ops, mem: ARGON.mem, salt: b64(rand(16)), account: sk.account, check: await skCheck(sk) });
const importPrivate = (pkcs8: Bytes) => S.importKey("pkcs8", pkcs8, EC, false, ["deriveBits"]);
/** True for a keyset made before Secret Keys (password only): it is upgraded at its next unlock (upgradeKeyset). */
export const isLegacy = (k: Keyset) => !is2skd(k.kdf);
/** True for a 2SKD keyset still on PBKDF2: re-wrapped with Argon2id after its next unlock (upgradeKdf). */
export const needsKdfUpgrade = (k: Keyset) => k.kdf.alg === "2SKD-PBKDF2-SHA256";
/** The keyset's account id (on the Secret Key and the Emergency Kit), or null for a legacy keyset. */
export const accountOf = (k: Keyset) => (is2skd(k.kdf) ? k.kdf.account : null);
/** Checks a Secret Key against a keyset without the password: the right account and the right key. Throws with a plain message. */
export async function checkSecretKey(k: Keyset, sk: string) {
  if (!is2skd(k.kdf)) throw new Error("This account has no Secret Key yet.");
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
  try { return await open(await unlockKey(secret.pw, k.kdf as AnyKdf, sk), k.wrapped_pw, aad.pw(k.public_key)); } catch { throw new Error("Wrong master password."); }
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
/** MIGRATION (2026-12-18): a 2SKD keyset on PBKDF2, re-wrapped with Argon2id (same password, Secret Key, account key). Call after
 *  a successful unlock with the same secret. Remove with Pbkdf2Kdf once no keyset uses it. */
export async function upgradeKdf(k: Keyset, secret: { pw: string; sk: string }) {
  if (!needsKdfUpgrade(k)) throw new Error("Already upgraded.");
  const ku = await accountKey(k, secret), p = parseSecretKey(secret.sk), kdf = await newKdf(p);
  return { kdf, wrapped_pw: await seal(await unlockKey(secret.pw, kdf, p), ku, aad.pw(k.public_key)) };
}

// ---- admin account recovery (opt-in per org): the account key sealed to the org's recovery public key; README "Admin recovery" ----
/** The account key itself (enrolling in admin recovery seals it to the org's recovery key). Throws like unlock(). */
export const accountKeyOf = (k: Keyset, secret: Secret) => accountKey(k, secret);
/** After an admin recovery: the account key came back sealed to this device's one-time key. Unlocks and sets a new master password. */
export async function recoverWithAccountKey(k: Keyset, ku: Bytes, newPw: string, sk: string) {
  const privateKey = await privateOf(k, ku); // proves it's this keyset's account key before anything is stored
  const p = parseSecretKey(sk), kdf = await newKdf(p);
  return { kdf, wrapped_pw: await seal(await unlockKey(newPw, kdf, p), ku, aad.pw(k.public_key)), privateKey };
}
/** A new ECDH P-256 key pair (org recovery key, a recovery request's one-time key): spki base64 + pkcs8 bytes. */
export async function newKeyPair() {
  const pair = await S.generateKey(EC, true, ["deriveBits"]) as CryptoKeyPair;
  return { publicKey: b64(await S.exportKey("spki", pair.publicKey)), pkcs8: new Uint8Array(await S.exportKey("pkcs8", pair.privateKey)) as Bytes };
}
export const importPrivateKey = (pkcs8: Uint8Array) => importPrivate(pkcs8 as Bytes);
export const recoveryAad = {
  holder: (org: string, version: number, holderPublicKey: string) => `recovery:${org}:v${version}:holder:${holderPublicKey}`,
  escrow: (org: string, version: number, memberPublicKey: string) => `recovery:${org}:v${version}:member:${memberPublicKey}`,
  request: (id: string, memberPublicKey: string) => `recovery-request:${id}:member:${memberPublicKey}`,
};
/** The code a member reads out to their admins: 48 bits of SHA-256 of the request's one-time public key. Admins type it, so a
 *  server that swapped in its own key would be caught. */
export async function requestCode(publicKey: string) {
  const h = new Uint8Array(await S.digest("SHA-256", unb64(publicKey)));
  return Array.from(h.slice(0, 6), (x) => x.toString(16).padStart(2, "0")).join("").match(/.{4}/g)!.join(" ");
}

// ---- passkey unlock (WebAuthn PRF): the authenticator's PRF output for a random salt → HKDF → AES-256-GCM key over the account key.
// The PRF secret stays in the authenticator; vAll stores the salt, the credential id and the sealed account key. ----
const passkeyAad = (pk: string, credId: string) => `keyset:${pk}:passkey:${credId}`;
const prfKey = async (prf: Uint8Array) => aesKey(await hkdf(new Uint8Array(prf) as Bytes, new Uint8Array(0) as Bytes, "vall-pass passkey unlock v1"));
export async function wrapForPasskey(k: Keyset, ku: Uint8Array, prf: Uint8Array, credId: string): Promise<Box> {
  if (prf.length < 32) throw new Error("This passkey didn't give a usable secret.");
  return seal(await prfKey(prf), new Uint8Array(ku) as Bytes, passkeyAad(k.public_key, credId));
}
export async function unlockWithPasskey(k: Keyset, wrapped: Box, prf: Uint8Array, credId: string) {
  let ku: Bytes;
  try { ku = await open(await prfKey(prf), wrapped, passkeyAad(k.public_key, credId)); } catch { throw new Error("This passkey doesn't open Pass. Use your master password."); }
  return privateOf(k, ku);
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
/** A group's private key sealed to one person in it. A vault key sealed to a group uses vaultKeyAad with the group's public key. */
export const groupKeyAad = (groupId: string, version: number, memberPublicKey: string) => `group:${groupId}:v${version}:member:${memberPublicKey}`;
/** An item's AAD names the item, its vault and its revision (tamper protection, 2026-12-18): a ciphertext moved to another item or
 *  vault, or an older revision served under a newer number, fails to decrypt. Clients also remember the newest revision they saw per
 *  item, so an older revision served as current is flagged (client.ts revisionCheck). Every write sends `aad: 2` and encrypts for the
 *  revision the server will store (current + 1; 1 for a new item). */
export const itemAad = (itemId: string, vaultId: string, revision: number) => `item:${itemId}:vault:${vaultId}:rev:${revision}`;
/** MIGRATION (2026-12-18): items written before revision binding (items.bound = false). Opened once with this, then re-written bound
 *  by the next person who can edit the vault. Remove with the bound column once `select count(*) from items where not bound` is 0. */
export const itemAadV1 = (itemId: string, vaultId: string) => `item:${itemId}:vault:${vaultId}`;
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
/** Org password rules (policy, Settings → Organization policies): the shortest length and how many kinds of characters (lower,
 *  upper, digits, symbols) new and generated item passwords need. Checked here, in the browser and the CLI: the server never sees a password. */
export type PwRules = { min: number | null; classes: number | null };
export const pwClasses = (pw: string) => [/[a-z]/, /[A-Z]/, /\d/, /[^a-zA-Z\d]/].filter((r) => r.test(pw)).length;
/** Null when `pw` meets the rules, else what's missing (one sentence). */
export function pwRuleError(pw: string, r?: PwRules | null) {
  if (!r) return null;
  if (r.min && [...pw].length < r.min) return `Your organization needs passwords of at least ${r.min} characters.`;
  if (r.classes && pwClasses(pw) < r.classes) return `Your organization needs passwords with ${r.classes} of: lowercase, uppercase, digits, symbols.`;
  return null;
}
/** Generator options that always meet the rules: at least the minimum length, digits and symbols turned on when needed. */
export function genOpts(o: GenOpts, r?: PwRules | null): GenOpts {
  const length = Math.max(o.length | 0, r?.min ?? 0, 8), need = r?.classes ?? 0;
  const digits = o.digits || need >= 3, symbols = o.symbols || need >= 4;
  return { length, upper: true, digits, symbols };
}
export function generate(o: GenOpts = { length: 20, upper: true, digits: true, symbols: true }) {
  const sets = [SETS.lower, o.upper && SETS.upper, o.digits && SETS.digits, o.symbols && SETS.symbols].filter(Boolean) as string[];
  const all = sets.join(""), len = Math.max(8, Math.min(128, o.length | 0));
  for (;;) {
    const s = Array.from({ length: len }, () => all[pick(all.length)]).join("");
    if (sets.every((set) => [...s].some((ch) => set.includes(ch)))) return s;
  }
}

// ---- files (attachments and Send): AES-256-GCM over the whole file, binary iv(12) ‖ ciphertext ----
export const newKey = () => rand(32);
export async function sealFile(raw: Uint8Array, data: Uint8Array, aadStr: string) {
  const iv = rand(12);
  const ct = new Uint8Array(await S.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(aadStr) }, await aesKey(raw as Bytes), data as Bytes));
  return cat(iv, ct);
}
export async function openFile(raw: Uint8Array, blob: Uint8Array, aadStr: string) {
  return new Uint8Array(await S.decrypt({ name: "AES-GCM", iv: blob.slice(0, 12) as Bytes, additionalData: te.encode(aadStr) }, await aesKey(raw as Bytes), blob.slice(12) as Bytes));
}
export const fileAad = (fileId: string, itemId: string) => `file:${fileId}:item:${itemId}`;

// ---- Send (share by link): the key travels in the URL fragment (never sent to vAll); an optional passphrase is mixed in ----
export const b64url = (u: Uint8Array) => b64(u).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64url = (s: string) => unb64(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
export const newSendId = () => b64url(rand(16));
export const sendAad = (id: string, part: "data" | "file") => `send:${id}:${part}`;
/** The link key (32 random bytes) plus, with a passphrase, PBKDF2-SHA256 (600k) of it → HKDF → AES-256-GCM key. */
export async function sendKey(linkKey: Bytes, pass?: { pw: string; salt: string }) {
  let ikm = linkKey;
  if (pass) {
    const base = await S.importKey("raw", te.encode(pass.pw.normalize("NFKC")), "PBKDF2", false, ["deriveBits"]);
    ikm = cat(linkKey, new Uint8Array(await S.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unb64(pass.salt), iterations: KDF_ITER }, base, 256)));
  }
  const k = await S.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await S.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: te.encode("vall-pass send v1") }, k, 256));
}
export const newSalt = () => b64(rand(16));

// ---- emergency access: the grantor's personal vault key sealed to a trusted person ----
export const emergencyAad = (id: string, vaultId: string, version: number, granteePublicKey: string) => `emergency:${id}:vault:${vaultId}:v${version}:member:${granteePublicKey}`;
/** A label only you can read (Send links): sealed to your own public key. */
export const labelAad = (id: string) => `send:${id}:label`;

// ---- SSH keys: Ed25519 key pairs in OpenSSH format, fingerprints like ssh-keygen -l ----
const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
const sshStr = (x: Bytes | string) => { const b = typeof x === "string" ? te.encode(x) as Bytes : x; return cat(u32(b.length), b); };
const join = (...xs: Bytes[]) => xs.reduce((a, b) => cat(a, b), new Uint8Array(0) as Bytes);
const wrap = (s: string, n = 70) => s.match(new RegExp(`.{1,${n}}`, "g"))!.join("\n");
/** SHA256 fingerprint of an OpenSSH public key line ("ssh-ed25519 AAAA… comment"), or null if it isn't one. */
export async function sshFingerprint(publicLine: string) {
  const m = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/]+={0,2})(?:\s|$)/.exec(publicLine.trim());
  if (!m) return null;
  try { return `SHA256:${b64(await S.digest("SHA-256", unb64(m[2]))).replace(/=+$/, "")}`; } catch { return null; }
}
/** A new Ed25519 key pair: OpenSSH private key (unencrypted: it's stored encrypted in the vault) and public key line. */
export async function sshKeygen(comment = "") {
  const pair = await S.generateKey({ name: "Ed25519" } as any, true, ["sign", "verify"]) as CryptoKeyPair;
  const pub = new Uint8Array(await S.exportKey("raw", pair.publicKey)) as Bytes;
  const seed = new Uint8Array(await S.exportKey("pkcs8", pair.privateKey)).slice(-32) as Bytes;
  const blob = join(sshStr("ssh-ed25519"), sshStr(pub));
  const check = rand(4);
  let priv = join(check, check, sshStr("ssh-ed25519"), sshStr(pub), sshStr(cat(seed, pub)), sshStr(comment));
  for (let i = 1; priv.length % 8; i++) priv = cat(priv, new Uint8Array([i]));
  const body = join(te.encode("openssh-key-v1\0") as Bytes, sshStr("none"), sshStr("none"), sshStr(""), u32(1), sshStr(blob), sshStr(priv));
  const publicKey = `ssh-ed25519 ${b64(blob)}${comment ? ` ${comment}` : ""}`;
  return { privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${wrap(b64(body))}\n-----END OPENSSH PRIVATE KEY-----\n`, publicKey, fingerprint: (await sshFingerprint(publicKey))! };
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

// ---- export file: items sealed with a password of the person's choosing (PBKDF2-SHA256 600k → AES-256-GCM), opened by Pass import ----
export type ExportFile = { format: "vall-pass-export"; version: 1; kdf: PwKdf; iv: string; ct: string };
const EXPORT_AAD = "vall-pass export v1";
export async function sealExport(pw: string, data: unknown): Promise<ExportFile> {
  const kdf = newPwKdf(), b = await seal(await passwordKey(pw, kdf), te.encode(JSON.stringify(data)), EXPORT_AAD);
  return { format: "vall-pass-export", version: 1, kdf, ...b };
}
export async function openExport<T = any>(pw: string, f: ExportFile): Promise<T> {
  if (f?.format !== "vall-pass-export" || f.kdf?.alg !== "PBKDF2-SHA256" || !(f.kdf.iter >= KDF_ITER && f.kdf.iter <= 10_000_000)) throw new Error("Not a Pass export file.");
  return JSON.parse(td.decode(await open(await passwordKey(pw, f.kdf), f, EXPORT_AAD)));
}
/** Upper-case hex SHA-1 (Have I Been Pwned's range API takes the first 5 characters; the rest is matched here). */
export async function sha1Hex(s: string) {
  return Array.from(new Uint8Array(await S.digest("SHA-1", te.encode(s))), (x) => x.toString(16).padStart(2, "0")).join("").toUpperCase();
}


// ---- agent access (README "Agent access"): the approver's browser seals the one field an agent asked for to the agent's one-time
// ECDH P-256 key (sealTo). The AAD names the request, the item and that key, so Pass can't move an answer to another request. ----
/** An agent's own new login, sealed here to the person's public key: only their unlocked Pass opens it. */
export type SaveSecret = { name: string; username?: string; url?: string; password?: string; totp?: string; notes?: string };
export const saveAad = (publicKey: string) => `agent-save:${publicKey}`;
export const sealSave = (publicKey: string, x: SaveSecret) => sealTo(publicKey, te.encode(JSON.stringify(x)), saveAad(publicKey));
export const agentAad = (id: string, itemId: string, agentPublicKey: string) => `agent:${id}:item:${itemId}:key:${agentPublicKey}`;
export type AgentAnswer = { name: string; url: string | null; field: string; value: string | Record<string, string> | null };
/** The answer for one field: password, username, url, notes, totp (the current code, never the secret), custom:<label>, or item
 *  (every text field, custom fields as custom:<label>, the current code as totp; no files or passkeys). */
export async function agentAnswer(d: Record<string, any>, field: string): Promise<AgentAnswer> {
  const str = (x: unknown) => (typeof x === "string" && x ? x : null);
  const code = async () => { const t = str(d.totp) ? parseTotp(d.totp) : null; return t ? (await totp(t)).code : null; };
  let value: AgentAnswer["value"];
  if (field === "totp") value = await code();
  else if (field === "item") {
    const o: Record<string, string> = {};
    for (const [k, x] of Object.entries(d)) if (typeof x === "string" && x && !["type", "name", "totp"].includes(k)) o[k] = x;
    for (const c of Array.isArray(d.custom) ? d.custom : []) if (str(c?.label) && str(c?.value)) o[`custom:${c.label}`] = c.value;
    const t = await code(); if (t) o.totp = t;
    value = o;
  } else if (field.startsWith("custom:")) value = str((Array.isArray(d.custom) ? d.custom : []).find((c: any) => c?.label === field.slice(7))?.value);
  else value = str(d[field]);
  return { name: String(d.name ?? ""), url: str(d.url), field, value };
}
/** The passwords an item had before, newest first, ten at most: a new one never throws the old one away. The same as Pass in the browser (vall-pass src/transfer.ts withHistory). */
export function passwordHistory(was: Record<string, any>, password: unknown, at = new Date().toISOString()): { password: string; at: string }[] {
  const had: { password: string; at: string }[] = Array.isArray(was.history) ? was.history : [];
  return was.password && was.password !== password ? [{ password: was.password, at }, ...had.filter((x) => x.password !== was.password)].slice(0, 10) : had;
}
