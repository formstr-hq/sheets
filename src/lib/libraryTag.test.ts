import { describe, expect, it } from "vitest";
import { libraryDTag } from "./libraryTag";

describe("libraryDTag", () => {
  it("is stable for an entry, hides its address, and differs without the key", async () => {
    const entry = { coordinate: `33460:${"a".repeat(64)}:sheet`, editKey: "b".repeat(64), viewKey: "c".repeat(64) };
    const tag = await libraryDTag(entry);
    expect(tag).toMatch(/^[0-9a-f]{64}$/);
    expect(await libraryDTag({ ...entry })).toBe(tag);
    expect(tag).not.toContain("sheet");
    expect(await libraryDTag({ ...entry, editKey: "d".repeat(64) })).not.toBe(tag);
  });
});
