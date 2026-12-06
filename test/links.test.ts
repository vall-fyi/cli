import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { verifyReceipt } from "../src/apps/links";

const F = ["receipt_version", "short_url", "short_code", "destination_url", "destination_hash", "created_at", "sealed_at", "issuer", "key_id", "signature_algorithm"];
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
const kid = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
const dest = "https://example.com/a";
const body: Record<string, string> = { receipt_version: "vall-links-receipt-v1", short_url: "https://go.vall.fyi/x", short_code: "x", destination_url: dest,
  destination_hash: `sha256:${createHash("sha256").update(dest).digest("hex")}`, created_at: "2026-12-01T00:00:00.000Z", sealed_at: "2026-12-02T00:00:00.000Z",
  issuer: "https://links.vall.fyi", key_id: kid, signature_algorithm: "ed25519" };
const receipt = { ...body, signature: sign(null, Buffer.from(F.map((f) => `${f}=${body[f]}`).join("\n")), privateKey).toString("base64") };

test("links receipt: a good receipt verifies", () => expect(verifyReceipt(receipt, pem)).toEqual([]));
test("links receipt: a changed destination fails hash and signature", () => {
  const bad = verifyReceipt({ ...receipt, destination_url: "https://evil.example/" }, pem);
  expect(bad).toContain("destination_hash doesn't match destination_url");
  expect(bad).toContain("signature doesn't verify");
});
test("links receipt: another key is named", () => {
  const other = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  expect(verifyReceipt(receipt, other).some((b) => b.startsWith("key_id"))).toBe(true);
});
test("links receipt: missing fields", () => expect(verifyReceipt({ short_url: "x" } as any, pem)[0]).toStartWith("missing field"));
