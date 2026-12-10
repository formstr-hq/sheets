import { describe, expect, it } from "vitest";
import { normalizeWorkbook, WORKBOOK_SCHEMA } from "../workbook";
import { BigSheetStore, type LocalChange } from "../v2/bigSheet";
import { applyLiveOps, buildLiveEvent, opsFor, readLiveEvent } from "./live";
import { attestAsPerson, newAuthorKey, publicKeyOf, type Roster, type SheetKeys } from "./versions";
import { finalizeEvent, generateSecretKey, getPublicKey, type EventTemplate } from "nostr-tools";

function doc() {
  const cells: Record<string, { value: string }> = {};
  for (let r = 0; r < 6; r++) cells[`${r}:0`] = { value: `row ${r}` };
  return normalizeWorkbook({ schema: WORKBOOK_SCHEMA, version: 1, title: "Live", activeSheetId: "t", createdAt: 1, updatedAt: 1, sheets: [{ id: "t", name: "T", order: 0, rowCount: 10, colCount: 4, cells }] });
}

async function pair() {
  const base = doc();
  const a = BigSheetStore.fromDocument(structuredClone(base));
  const b = BigSheetStore.fromDocument(structuredClone(base));
  await a.open();
  await b.open();
  const changes: LocalChange[] = [];
  a.onLocalChange = (change) => changes.push(change);
  return { a, b, changes };
}

const view = (store: BigSheetStore) => {
  const rows: string[] = [];
  for (let r = 0; r < store.tabs[0].rows; r++) {
    const row: string[] = [];
    for (let c = 0; c < store.tabs[0].cols; c++) row.push(String(store.cell(0, r, c)?.formula ? `=${store.cell(0, r, c)?.formula}` : (store.cell(0, r, c)?.value ?? "")));
    rows.push(row.join("|"));
  }
  return rows;
};

describe("live changes", () => {
  it("cells, inserted rows, formulas and column widths reach the other side exactly", async () => {
    const { a, b, changes } = await pair();
    await a.applyEdit(0, { kind: "insert", axis: "row", index: 2, count: 1 });
    await a.setCell(0, 2, 1, "new row");
    await a.edit(0, 8, 2, 8, 2, () => ({ formula: "COUNTA(A1:A7)", value: 6 }));
    await a.setCell(0, 0, 0, "");
    await a.setLayout(0, { columnWidths: { 1: 180 } });
    await new Promise((r) => setTimeout(r, 0)); // meta reports are deferred
    const { ops } = opsFor(a, changes);
    const outcome = await applyLiveOps(b, JSON.parse(JSON.stringify(ops)));
    expect(view(b)).toEqual(view(a));
    expect(b.tabs[0].layout.columnWidths).toEqual({ 1: 180 });
    expect(outcome.structure).toEqual([0]);
    // Applying the same operations again changes nothing.
    const again = await applyLiveOps(b, JSON.parse(JSON.stringify(ops)));
    expect(again.cells).toEqual([]);
    expect(again.structure).toEqual([]);
  });

  it("an older live change does not overwrite a newer edit", async () => {
    const { a, b, changes } = await pair();
    await a.setCell(0, 3, 0, "older from alice");
    await new Promise((r) => setTimeout(r, 3));
    await b.setCell(0, 3, 0, "newer from bob");
    await applyLiveOps(b, opsFor(a, changes).ops);
    expect(b.cell(0, 3, 0)?.value).toBe("newer from bob");
  });

  it("only the owner and roster editors are heard", async () => {
    const anchorSecret = newAuthorKey();
    const keys: SheetKeys = { sheetId: "s", anchor: publicKeyOf(anchorSecret), viewKeys: { 1: newAuthorKey() } };
    const bobSecret = generateSecretKey();
    const bob = { getPublicKey: async () => getPublicKey(bobSecret), signEvent: async (t: EventTemplate) => finalizeEvent(t, bobSecret) };
    const author = newAuthorKey();
    const att = await attestAsPerson(bob, "s", publicKeyOf(author));
    const event = buildLiveEvent({ viewKey: keys.viewKeys[1], secret: author, payload: { v: 1, att, presence: { tab: "t" } } })!;
    const roster = (role: "editor" | "viewer"): Roster => ({ v: 1, epoch: 1, mode: "invited", members: [{ pubkey: getPublicKey(bobSecret), role }] });
    expect(readLiveEvent(event, keys, 1, roster("editor"))?.person).toBe(getPublicKey(bobSecret));
    expect(readLiveEvent(event, keys, 1, roster("viewer"))).toBeNull();
    expect(readLiveEvent(event, keys, 1, null)).toBeNull();
    // A stranger who has the view key (a view link) cannot inject changes.
    const stranger = buildLiveEvent({ viewKey: keys.viewKeys[1], secret: newAuthorKey(), payload: { v: 1, ops: [] } })!;
    expect(readLiveEvent(stranger, keys, 1, roster("editor"))).toBeNull();
    // The owner signs with the anchor key and needs no attestation.
    const owner = buildLiveEvent({ viewKey: keys.viewKeys[1], secret: anchorSecret, payload: { v: 1, ops: [] } })!;
    expect(readLiveEvent(owner, keys, 1, null)?.person).toBe("owner");
  });
});
