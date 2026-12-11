import { describe, expect, it } from "vitest";
import { normalizeWorkbook, WORKBOOK_SCHEMA, type WorkbookDocument } from "../workbook";
import { buildSheetRoot } from "../crypto";
import { BigSheetStore } from "../v2/bigSheet";
import { downloadTabBody } from "../v2/blossom";
import { parseRootV2, type SheetRootV2 } from "../v2/root";
import { fakeBlossom, localSigner } from "../v2/testUtils";
import { mergeVersion } from "./merge";

const SERVER = "https://merge.test";

function sheet(rows = 30, cols = 6): WorkbookDocument {
  const cells: Record<string, { value: string | number }> = {};
  for (let r = 0; r < 10; r++) cells[`${r}:0`] = { value: `row ${r}` };
  return normalizeWorkbook({
    schema: WORKBOOK_SCHEMA,
    version: 1,
    title: "Shared",
    activeSheetId: "t1",
    createdAt: 1,
    updatedAt: 1,
    sheets: [
      { id: "t1", name: "Main", order: 0, rowCount: rows, colCount: cols, cells },
      { id: "t2", name: "Other", order: 1, rowCount: 10, colCount: 3, cells: { "0:0": { value: "other" } } },
    ],
  });
}

/** A writer: a store over a version, the way the editor holds a sheet, able to save its own version. */
class Writer {
  store!: BigSheetStore;
  version = 0;
  root!: SheetRootV2;
  constructor(
    readonly name: string,
    readonly net: ReturnType<typeof fakeBlossom>,
    readonly inMemory: boolean,
  ) {}
  get env() {
    return { fetch: this.net.fetch, sleep: async () => {} };
  }
  async open(root: SheetRootV2): Promise<void> {
    this.root = root;
    if (this.inMemory) {
      const doc = await parseRootV2(root, (ref, servers, type) => downloadTabBody(ref, [...servers, SERVER], this.env, type));
      this.store = BigSheetStore.fromDocument(doc);
    } else {
      this.store = new BigSheetStore(structuredClone(root), [SERVER], this.env);
    }
    await this.store.open();
  }
  /** Saves my version (the store's state) and returns it. */
  async save(): Promise<SheetRootV2> {
    if (this.inMemory) {
      this.root = await buildSheetRoot({ document: await this.store.toDocument(), editKey: "", collab: true, blossom: { servers: [SERVER], signer: localSigner(), env: this.env } });
      this.store.markSaved();
    } else {
      this.root = structuredClone(await this.store.save({ servers: [SERVER], signer: localSigner(), ...this.env }));
    }
    this.version += 1;
    return this.root;
  }
  async absorb(other: Writer): Promise<void> {
    await mergeVersion(this.store, {
      root: other.root,
      author: other.name,
      eventId: `${other.name}-${other.version}`,
      fetchBody: (ref, servers, type) => downloadTabBody(ref, [...servers, SERVER], this.env, type),
    });
  }
  /** What the sheet shows: per tab (in order), its name and every row's values. */
  async view(): Promise<{ name: string; rows: string[][]; widths?: unknown }[]> {
    const out = [];
    for (let t = 0; t < this.store.tabs.length; t++) {
      const info = this.store.tabs[t];
      for (let c = 0; c < info.chunks.length; c++) await this.store.load(t, c);
      const rows: string[][] = [];
      for (let r = 0; r < info.rows; r++) {
        const row: string[] = [];
        for (let c = 0; c < info.cols; c++) {
          const cell = this.store.cell(t, r, c);
          row.push(cell ? String(cell.formula ? `=${cell.formula}` : (cell.value ?? "")) : "");
        }
        rows.push(row);
      }
      out.push({ name: info.name, rows, widths: info.layout.columnWidths });
    }
    return out;
  }
}

async function start(inMemory: [boolean, boolean] = [false, false]) {
  const net = fakeBlossom();
  const a = new Writer("alice", net, inMemory[0]);
  const b = new Writer("bob", net, inMemory[1]);
  const env = { fetch: net.fetch, sleep: async () => {} };
  const root = await buildSheetRoot({ document: sheet(), editKey: "", collab: true, blossom: { servers: [SERVER], signer: localSigner(), env } });
  await a.open(root);
  await b.open(root);
  return { a, b, net };
}

async function exchange(a: Writer, b: Writer): Promise<void> {
  await a.save();
  await b.save();
  await a.absorb(b);
  await b.absorb(a);
}

for (const mode of [
  ["chunked", [false, false]],
  ["in memory", [true, true]],
  ["mixed", [true, false]],
] as const) {
  describe(`merging versions (${mode[0]})`, () => {
    it("keeps edits to different cells from both people", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.setCell(0, 1, 1, "from alice");
      await b.store.setCell(0, 2, 2, "from bob");
      await exchange(a, b);
      const view = await a.view();
      expect(view[0].rows[1][1]).toBe("from alice");
      expect(view[0].rows[2][2]).toBe("from bob");
      expect(await b.view()).toEqual(view);
    });

    it("the later edit of the same cell wins, on both sides", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.setCell(0, 3, 0, "alice first");
      await new Promise((r) => setTimeout(r, 3));
      await b.store.setCell(0, 3, 0, "bob later");
      await exchange(a, b);
      expect((await a.view())[0].rows[3][0]).toBe("bob later");
      expect(await b.view()).toEqual(await a.view());
    });

    it("a clear wins over an older value (tombstones)", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.setCell(0, 4, 0, "");
      await exchange(a, b);
      expect((await b.view())[0].rows[4][0]).toBe("");
      expect(await b.view()).toEqual(await a.view());
    });

    it("an edit below rows someone else inserted stays on its row", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.applyEdit(0, { kind: "insert", axis: "row", index: 2, count: 3 });
      await a.store.setCell(0, 2, 0, "inserted by alice");
      await b.store.setCell(0, 5, 1, "bob next to row 5");
      await exchange(a, b);
      const view = await a.view();
      expect(view[0].rows[2][0]).toBe("inserted by alice");
      expect(view[0].rows[8][0]).toBe("row 5");
      expect(view[0].rows[8][1]).toBe("bob next to row 5");
      expect(await b.view()).toEqual(view);
    });

    it("both people's inserts and deletes all happen", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.applyEdit(0, { kind: "delete", axis: "row", index: 1, count: 2 }); // row 1, row 2
      await b.store.applyEdit(0, { kind: "insert", axis: "row", index: 6, count: 1 });
      await b.store.setCell(0, 6, 0, "bob's row");
      await b.store.applyEdit(0, { kind: "delete", axis: "row", index: 9, count: 1 }); // row 8 (shifted by bob's insert)
      await exchange(a, b);
      const values = (await a.view())[0].rows.map((row) => row[0]).filter(Boolean);
      expect(values).toEqual(["row 0", "row 3", "row 4", "row 5", "bob's row", "row 6", "row 7", "row 9"]);
      expect(await b.view()).toEqual(await a.view());
    });

    it("a row deleted by one person takes the other's edit in it with it", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.applyEdit(0, { kind: "delete", axis: "row", index: 3, count: 1 });
      await b.store.setCell(0, 3, 1, "edit in a deleted row");
      await exchange(a, b);
      const flat = (await a.view())[0].rows.flat();
      expect(flat).not.toContain("edit in a deleted row");
      expect(flat).not.toContain("row 3");
      expect(await b.view()).toEqual(await a.view());
    });

    it("columns inserted and deleted by different people both take effect", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.setCell(0, 0, 3, "D by alice");
      await a.store.applyEdit(0, { kind: "insert", axis: "col", index: 1, count: 1 });
      await b.store.applyEdit(0, { kind: "delete", axis: "col", index: 2, count: 1 });
      await exchange(a, b);
      const view = await a.view();
      expect(view[0].rows[0][0]).toBe("row 0");
      expect(view[0].rows[0].indexOf("D by alice")).toBe(3); // shifted right by the insert, left by the delete
      expect(await b.view()).toEqual(view);
    });

    it("a row inserted after a row someone else deleted lands where that row was", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.applyEdit(0, { kind: "delete", axis: "row", index: 3, count: 1 });
      await b.store.applyEdit(0, { kind: "insert", axis: "row", index: 4, count: 1 });
      await b.store.setCell(0, 4, 0, "after row 3");
      await exchange(a, b);
      const values = (await a.view())[0].rows.map((row) => row[0]).filter(Boolean);
      expect(values.slice(0, 5)).toEqual(["row 0", "row 1", "row 2", "after row 3", "row 4"]);
      expect(await b.view()).toEqual(await a.view());
    });

    it("a column inserted after a column someone else deleted lands where that column was", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.setCell(0, 0, 3, "D");
      await exchange(a, b);
      await a.store.applyEdit(0, { kind: "delete", axis: "col", index: 2, count: 1 });
      await b.store.applyEdit(0, { kind: "insert", axis: "col", index: 3, count: 1 });
      await b.store.setCell(0, 0, 3, "after C");
      await exchange(a, b);
      const view = await a.view();
      expect(view[0].rows[0].slice(0, 4)).toEqual(["row 0", "", "after C", "D"]);
      expect(await b.view()).toEqual(view);
    });

    it("formulas follow rows someone else inserted", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.edit(0, 12, 0, 12, 0, () => ({ formula: "COUNTA(A1:A10)", value: 10 }));
      await b.store.applyEdit(0, { kind: "insert", axis: "row", index: 0, count: 2 });
      await exchange(a, b);
      const view = await a.view();
      expect(view[0].rows[14][0]).toBe("=COUNTA(A3:A12)");
      expect(await b.view()).toEqual(view);
    });

    it("column widths set by different people are both kept", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await a.store.setLayout(0, { columnWidths: { 1: 200 } });
      await b.store.setLayout(0, { columnWidths: { 3: 90 } });
      await exchange(a, b);
      expect((await a.view())[0].widths).toEqual({ 1: 200, 3: 90 });
      expect((await b.view())[0].widths).toEqual({ 1: 200, 3: 90 });
    });

    it("tabs added, renamed and deleted by different people", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      const added = a.store.addTab("Alice's tab");
      await a.store.setCell(added, 0, 0, "in the new tab");
      b.store.renameTab(0, "Renamed by bob");
      b.store.remapTabs([0]); // deletes "Other"
      await exchange(a, b);
      const view = await a.view();
      expect(view.map((tab) => tab.name)).toEqual(["Renamed by bob", "Alice's tab"]);
      expect(view[1].rows[0][0]).toBe("in the new tab");
      expect((await b.view()).map((tab) => tab.name)).toEqual(view.map((tab) => tab.name));
      expect((await b.view())[1].rows[0][0]).toBe("in the new tab");
    });

    it("merging the same version twice changes nothing", async () => {
      const { a, b } = await start(mode[1] as [boolean, boolean]);
      await b.store.setCell(0, 1, 1, "x");
      await b.save();
      await a.absorb(b);
      const once = await a.view();
      await a.save();
      const changes = a.store.changeCount;
      await a.absorb(b);
      expect(a.store.changeCount).toBe(changes);
      expect(await a.view()).toEqual(once);
    });
  });
}
