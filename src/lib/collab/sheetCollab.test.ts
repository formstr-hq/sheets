import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate } from "nostr-tools";
import { writerFor } from "./sheetCollab";
import { newAuthorKey, publicKeyOf } from "./versions";

const person = () => {
  const secret = generateSecretKey();
  return { pubkey: getPublicKey(secret), getPublicKey: async () => getPublicKey(secret), signEvent: async (template: EventTemplate) => finalizeEvent(template, secret) };
};

describe("writerFor", () => {
  it("someone signed in who has the sheet from an edit link vouches with the link, not their account", async () => {
    const linkWriteKey = newAuthorKey();
    const entry = { coordinate: `33460:${"a".repeat(64)}:s1`, id: "s1", source: "link" as const, collab: { epoch: 1, viewKeys: {}, linkWriteKey, mode: "link" as const } };
    const writer = await writerFor(entry, person());
    expect(writer.attestation?.pubkey).toBe(publicKeyOf(linkWriteKey));
  });

  it("an invited editor vouches with their account (even when they also hold the edit link)", async () => {
    const me = person();
    const entry = { coordinate: `33460:${"b".repeat(64)}:s2`, id: "s2", source: "grant" as const, collab: { epoch: 1, viewKeys: {}, linkWriteKey: newAuthorKey() } };
    const writer = await writerFor(entry, me);
    expect(writer.attestation?.pubkey).toBe(me.pubkey);
  });
});
