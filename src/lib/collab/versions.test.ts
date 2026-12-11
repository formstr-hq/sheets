import { describe, expect, it } from "vitest";
import { finalizeEvent, generateSecretKey, getPublicKey, nip44, type EventTemplate } from "nostr-tools";
import { bytesToHex } from "nostr-tools/utils";
import { ROOT_SCHEMA, type SheetRootV2 } from "../v2/root";
import {
  accepted,
  attestAsPerson,
  attestWithLink,
  buildRosterEvent,
  buildVersionEvent,
  currentRoster,
  latestAccepted,
  lockedOut,
  newAuthorKey,
  publicKeyOf,
  readVersion,
  unwrapInvitation,
  wrapInvitation,
  type PersonSigner,
  type Roster,
  type SheetKeys,
} from "./versions";

function person(): PersonSigner & { pubkey: string } {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const key = (peer: string) => nip44.v2.utils.getConversationKey(secret, peer);
  return {
    pubkey,
    getPublicKey: async () => pubkey,
    signEvent: async (template: EventTemplate) => finalizeEvent(template, secret),
    nip44Encrypt: async (peer, text) => nip44.v2.encrypt(text, key(peer)),
    nip44Decrypt: async (peer, text) => nip44.v2.decrypt(text, key(peer)),
  };
}

const root = (title: string): SheetRootV2 => ({ schema: ROOT_SCHEMA, v: 2, title, activeSheetId: "t", createdAt: 1, updatedAt: 1, epoch: 1, servers: [], tabs: [] });

function setup() {
  const anchorSecret = newAuthorKey();
  const keys: SheetKeys = { sheetId: "sheet1", anchor: publicKeyOf(anchorSecret), viewKeys: { 1: newAuthorKey() } };
  return { anchorSecret, keys };
}

describe("versions and roster", () => {
  it("the owner's version is accepted with or without a roster", () => {
    const { anchorSecret, keys } = setup();
    const event = buildVersionEvent({ keys, epoch: 1, root: root("owner"), secret: anchorSecret });
    const version = readVersion(event, keys);
    expect(version?.root.title).toBe("owner");
    expect(version?.root.v).toBe(3);
    expect(accepted(version!, null, keys.anchor)).toBe(true);
  });

  it("an editor's version is accepted only when their attestation names a roster editor", async () => {
    const { keys } = setup();
    const bob = person();
    const author = newAuthorKey();
    const attestation = await attestAsPerson(bob, keys.sheetId, publicKeyOf(author));
    const version = readVersion(buildVersionEvent({ keys, epoch: 1, root: root("bob"), secret: author, attestation }), keys)!;
    expect(version.attestedBy).toBe(bob.pubkey);
    const roster = (role: "editor" | "viewer"): Roster => ({ v: 1, epoch: 1, mode: "invited", members: [{ pubkey: bob.pubkey, role }] });
    expect(accepted(version, roster("editor"), keys.anchor)).toBe(true);
    expect(accepted(version, roster("viewer"), keys.anchor)).toBe(false);
    expect(accepted(version, null, keys.anchor)).toBe(false);
    expect(accepted(version, { v: 1, epoch: 1, mode: "invited", members: [] }, keys.anchor)).toBe(false);
  });

  it("an attestation for another author key or another sheet does not vouch", async () => {
    const { keys } = setup();
    const bob = person();
    const author = newAuthorKey();
    const otherAuthor = newAuthorKey();
    const roster: Roster = { v: 1, epoch: 1, mode: "invited", members: [{ pubkey: bob.pubkey, role: "editor" }] };
    // Mallory copies bob's attestation into a version signed by her own key.
    const stolen = await attestAsPerson(bob, keys.sheetId, publicKeyOf(author));
    const forged = readVersion(buildVersionEvent({ keys, epoch: 1, root: root("mallory"), secret: otherAuthor, attestation: stolen }), keys)!;
    expect(accepted(forged, roster, keys.anchor)).toBe(false);
    // An attestation made for a different sheet.
    const elsewhere = await attestAsPerson(bob, "another-sheet", publicKeyOf(author));
    expect(accepted(readVersion(buildVersionEvent({ keys, epoch: 1, root: root("x"), secret: author, attestation: elsewhere }), keys)!, roster, keys.anchor)).toBe(false);
    // A tampered attestation.
    const tampered = { ...stolen, tags: [["d", `${keys.sheetId}:${publicKeyOf(otherAuthor)}`]] };
    expect(accepted(readVersion(buildVersionEvent({ keys, epoch: 1, root: root("x"), secret: otherAuthor, attestation: tampered }), keys)!, roster, keys.anchor)).toBe(false);
  });

  it("edit-link writers are accepted only while the roster allows the link", () => {
    const { keys } = setup();
    const linkKey = newAuthorKey();
    const author = newAuthorKey();
    const version = readVersion(buildVersionEvent({ keys, epoch: 1, root: root("link"), secret: author, attestation: attestWithLink(linkKey, keys.sheetId, publicKeyOf(author)) }), keys)!;
    expect(accepted(version, { v: 1, epoch: 1, mode: "link", members: [], linkWriter: publicKeyOf(linkKey) }, keys.anchor)).toBe(true);
    expect(accepted(version, { v: 1, epoch: 1, mode: "invited", members: [], linkWriter: publicKeyOf(linkKey) }, keys.anchor)).toBe(false);
    // A reset link (new write key) cuts off writers of the old one.
    expect(accepted(version, { v: 1, epoch: 1, mode: "link", members: [], linkWriter: publicKeyOf(newAuthorKey()) }, keys.anchor)).toBe(false);
  });

  it("keeps each author's newest version and drops versions nobody let in", async () => {
    const { anchorSecret, keys } = setup();
    const bob = person();
    const author = newAuthorKey();
    const attestation = await attestAsPerson(bob, keys.sheetId, publicKeyOf(author));
    const events = [
      buildVersionEvent({ keys, epoch: 1, root: root("owner old"), secret: anchorSecret, createdAt: 100 }),
      buildVersionEvent({ keys, epoch: 1, root: root("owner new"), secret: anchorSecret, createdAt: 200 }),
      buildVersionEvent({ keys, epoch: 1, root: root("bob"), secret: author, attestation, createdAt: 150 }),
      buildVersionEvent({ keys, epoch: 1, root: root("stranger"), secret: newAuthorKey(), createdAt: 300 }),
    ];
    const roster: Roster = { v: 1, epoch: 1, mode: "invited", members: [{ pubkey: bob.pubkey, role: "editor" }] };
    expect(latestAccepted(events, keys, roster).map((v) => v.root.title).sort()).toEqual(["bob", "owner new"]);
  });

  it("uses the roster of the greatest epoch, and notices when it can no longer read the current one", () => {
    const { anchorSecret, keys } = setup();
    const epoch2 = newAuthorKey();
    const withNewKey: SheetKeys = { ...keys, viewKeys: { ...keys.viewKeys, 2: epoch2 } };
    const old = buildRosterEvent({ keys, roster: { v: 1, epoch: 1, mode: "invited", members: [] }, anchorSecret, createdAt: 100 });
    const rotated = buildRosterEvent({ keys: withNewKey, roster: { v: 1, epoch: 2, mode: "invited", members: [] }, anchorSecret, createdAt: 200 });
    expect(currentRoster([old, rotated], withNewKey)?.roster.epoch).toBe(2);
    // Someone who only holds epoch 1's key reads the old roster and learns they were cut off.
    expect(currentRoster([old, rotated], keys)?.roster.epoch).toBe(1);
    expect(lockedOut([old, rotated], keys)).toBe(true);
    expect(lockedOut([old, rotated], withNewKey)).toBe(false);
    // A roster not signed by the anchor is ignored.
    const fake = buildRosterEvent({ keys, roster: { v: 1, epoch: 1, mode: "link", members: [], linkWriter: "x" }, anchorSecret: newAuthorKey(), createdAt: 300 });
    expect(currentRoster([old, fake], keys)?.roster.mode).toBe("invited");
  });

  it("invitations reach only their recipient and name their real sender", async () => {
    const alice = person();
    const bob = person();
    const carol = person();
    const invitation = { sheetId: "s", anchor: "a", viewKeys: { 1: bytesToHex(generateSecretKey()) }, epoch: 1, role: "editor" as const, title: "Budget", ownerPubkey: alice.pubkey };
    const wrap = await wrapInvitation(alice, bob.pubkey, invitation);
    expect(wrap.pubkey).not.toBe(alice.pubkey);
    expect(wrap.content).not.toContain("Budget");
    const opened = await unwrapInvitation(bob, wrap);
    expect(opened?.sender).toBe(alice.pubkey);
    expect(opened?.invitation).toEqual(invitation);
    expect(await unwrapInvitation(carol, wrap)).toBeNull();
  });
});

describe("what relays can see", () => {
  it("versions and rosters carry only the tags readers need (no client, epoch or encryption tags)", () => {
    const { anchorSecret, keys } = setup();
    keys.viewKeys[2] = newAuthorKey();
    const version = buildVersionEvent({ keys, epoch: 2, root: root("x"), secret: anchorSecret });
    expect(version.tags).toEqual([["d", "sheet1"], ["a", `33460:${keys.anchor}:sheet1`], ["v", "3"]]);
    // Without the epoch tag the reader still finds the right key.
    expect(readVersion(version, keys)?.epoch).toBe(2);
    const roster = buildRosterEvent({ keys, roster: { v: 1, epoch: 2, mode: "invited", members: [] }, anchorSecret });
    expect(roster.tags).toEqual([["d", "sheet1"]]);
  });

  it("an invitation's wrap and seal are dated up to two days back; the real time stays inside", async () => {
    const alice = person();
    const bob = person();
    const now = Math.floor(Date.now() / 1000);
    const wraps = await Promise.all(
      Array.from({ length: 8 }, () => wrapInvitation(alice, bob.pubkey, { sheetId: "s", anchor: "a".repeat(64), viewKeys: {}, epoch: 1, role: "viewer", title: "", ownerPubkey: alice.pubkey })),
    );
    for (const wrap of wraps) expect(wrap.created_at).toBeGreaterThanOrEqual(now - 2 * 24 * 3600 - 1);
    expect(wraps.some((wrap) => wrap.created_at < now - 60)).toBe(true);
    const opened = await unwrapInvitation(bob, wraps[0]);
    expect(opened?.createdAt).toBeGreaterThanOrEqual(now);
  });
});
