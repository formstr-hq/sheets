import { nip19 } from "nostr-tools";
import { encryptSecretKey } from "@formstr/signer";

const INVALID_KEY = "Enter a valid nsec or ncryptsec private key.";

/** True for a NIP-49 encrypted key (ncryptsec1…). */
export function isNcryptsec(input: string): boolean {
  return input.trim().toLowerCase().startsWith("ncryptsec1");
}

/**
 * Turns a pasted private key into the ncryptsec the local signer stores.
 * An nsec is encrypted with the passphrase. An ncryptsec is already
 * encrypted (NIP-49) and nip19 can't decode it, so it is passed through;
 * the signer decrypts it with the passphrase it was made with.
 */
export function toNcryptsec(input: string, passphrase: string): string {
  const key = input.trim();
  if (isNcryptsec(key)) return key;
  let decoded: ReturnType<typeof nip19.decode>;
  try {
    decoded = nip19.decode(key);
  } catch {
    throw new Error(INVALID_KEY);
  }
  if (decoded.type !== "nsec") throw new Error(INVALID_KEY);
  return encryptSecretKey(decoded.data, passphrase);
}
