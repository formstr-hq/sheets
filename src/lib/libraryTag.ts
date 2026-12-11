// The `d` tag of a library entry (kind 33462). It used to be the sheet's address in plaintext, which let anyone list
// the sheets an account owns. Now it is a hash of the address with a key only the entry's holder has (the sheet's
// edit key for the owner, its view key otherwise): stable, so a new save replaces the last one, and meaningless to
// anyone else. Readers take the address from the decrypted entry, never from the tag.

import { sha256Hex } from "./v2/hash";

export async function libraryDTag(entry: { coordinate: string; editKey?: string; viewKey: string }): Promise<string> {
  return sha256Hex(new TextEncoder().encode(`formstr-sheets:library:${entry.coordinate}:${entry.editKey ?? entry.viewKey}`));
}
