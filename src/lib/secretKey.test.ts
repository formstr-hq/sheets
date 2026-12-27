import { describe, expect, it } from "vitest";
import { nip19 } from "nostr-tools";
import { decryptNcryptsec, encryptSecretKey } from "@formstr/signer";
import { isNcryptsec, toNcryptsec } from "./secretKey";

const secretKey = new Uint8Array(32).map((_, i) => i + 1);

describe("toNcryptsec", () => {
  it("encrypts an nsec with the passphrase", () => {
    const nsec = nip19.nsecEncode(secretKey);
    const ncryptsec = toNcryptsec(`  ${nsec}\n`, "correct horse");
    expect(ncryptsec.startsWith("ncryptsec1")).toBe(true);
    expect(decryptNcryptsec(ncryptsec, "correct horse")).toEqual(secretKey);
  });

  it("accepts an existing ncryptsec as is", () => {
    const ncryptsec = encryptSecretKey(secretKey, "old pass");
    const stored = toNcryptsec(` ${ncryptsec} `, "old pass");
    expect(stored).toBe(ncryptsec);
    expect(decryptNcryptsec(stored, "old pass")).toEqual(secretKey);
  });

  it("rejects keys that are neither nsec nor ncryptsec", () => {
    const npub = nip19.npubEncode("a".repeat(64));
    expect(() => toNcryptsec(npub, "whatever1")).toThrow("Enter a valid nsec or ncryptsec private key.");
    expect(() => toNcryptsec("not a key", "whatever1")).toThrow("Enter a valid nsec or ncryptsec private key.");
  });

  it("tells ncryptsec keys apart from nsec keys", () => {
    expect(isNcryptsec(encryptSecretKey(secretKey, "pass1234"))).toBe(true);
    expect(isNcryptsec(nip19.nsecEncode(secretKey))).toBe(false);
  });
});
