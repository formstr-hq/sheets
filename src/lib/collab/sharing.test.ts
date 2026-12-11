import { describe, expect, it } from "vitest";
import { latestInvitations, type ReceivedInvitation } from "./sharing";

const item = (createdAt: number, epoch: number, revoked = false, sheetId = "s1", sender = "owner"): ReceivedInvitation => ({
  sender,
  createdAt,
  invitation: { sheetId, anchor: "a", viewKeys: {}, epoch, role: "editor", title: "", ownerPubkey: sender, ...(revoked ? { revoked: true } : {}) },
});

describe("latestInvitations", () => {
  it("keeps the newest invitation per sender and sheet", () => {
    const result = latestInvitations([item(10, 1), item(20, 2), item(15, 1, false, "s2")]);
    expect(result.map((x) => [x.invitation.sheetId, x.createdAt])).toEqual([["s1", 20], ["s2", 15]]);
  });

  it("a removal sent in the same second as the invitation wins (it carries the later epoch), whatever the order", () => {
    for (const list of [[item(10, 1), item(10, 2, true)], [item(10, 2, true), item(10, 1)]]) {
      expect(latestInvitations(list)[0].invitation.revoked).toBe(true);
    }
  });
});
