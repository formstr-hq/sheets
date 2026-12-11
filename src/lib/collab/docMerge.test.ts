import { describe, expect, it } from "vitest";
import { normalizeWorkbook, WORKBOOK_SCHEMA, type WorkbookDocument } from "../workbook";
import { buildSheetRoot } from "../crypto";
import { BigSheetStore } from "../v2/bigSheet";
import { downloadTabBody } from "../v2/blossom";
import { parseRootV2, type SheetRootV2 } from "../v2/root";
import { fakeBlossom, localSigner } from "../v2/testUtils";
import { mergeDocuments } from "./docMerge";
import { mergeVersion } from "./merge";

const SERVER = "https://docmerge.test";

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

/** What a document shows: per tab, its name and every cell's text or formula, in order. */
function shown(doc: WorkbookDocument): string[] {
  return [...doc.sheets]
    .sort((a, b) => a.order - b.order)
    .map((sheet) => {
      const rows: string[] = [];
      for (let r = 0; r < sheet.rowCount; r++) {
        const row: string[] = [];
        for (let c = 0; c < sheet.colCount; c++) {
          const cell = sheet.cells[`${r}:${c}`];
          row.push(cell?.formula ? `=${cell.formula.replace(/^=/, "")}` : String(cell?.value ?? ""));
        }
        // So are blank columns at the end (a tab shows at least so many columns).
        rows.push(row.join("|").replace(/\|+$/, ""));
      }
      // Blank rows at the end are filler (a tab shows at least so many rows), not data.
      while (rows.length && rows[rows.length - 1] === "") rows.pop();
      return `${sheet.name}\n${rows.join("\n")}`;
    });
}

describe("document merge agrees with the store merge", () => {
  it("on random edits by two people", async () => {
    for (let seed = 1; seed <= 30; seed++) {
      const random = rng(seed * 6007);
      const net = fakeBlossom();
      const env = { fetch: net.fetch, sleep: async () => {} };
      const fetchBody = (ref: Parameters<typeof downloadTabBody>[0], servers: string[], type?: number) => downloadTabBody(ref, [...servers, SERVER], env, type);
      const cells: Record<string, { value: string }> = {};
      for (let r = 0; r < 6; r++) cells[`${r}:0`] = { value: `r${r}` };
      const base = await buildSheetRoot({
        document: normalizeWorkbook({
          schema: WORKBOOK_SCHEMA, version: 1, title: "T", activeSheetId: "t1", createdAt: 1, updatedAt: 1,
          sheets: [
            { id: "t1", name: "Main", order: 0, rowCount: 10, colCount: 4, cells },
            { id: "t2", name: "Two", order: 1, rowCount: 5, colCount: 3, cells: { "0:0": { value: "x" } } },
          ],
        }),
        editKey: "", collab: true, blossom: { servers: [SERVER], signer: localSigner(), env },
      });
      const roots: SheetRootV2[] = [];
      for (const name of ["a", "b"]) {
        const store = BigSheetStore.fromDocument(await parseRootV2(base, fetchBody));
        await store.open();
        for (let k = 0; k < 6; k++) {
          const info = store.tabs[0];
          const roll = random();
          const row = Math.floor(random() * info.rows);
          const col = Math.floor(random() * info.cols);
          if (roll < 0.35) await store.setCell(0, row, col, `${name}${k}`);
          else if (roll < 0.45) await store.setCell(0, row, col, "");
          else if (roll < 0.55) await store.edit(0, row, col, row, col, () => ({ formula: "COUNTA(A1:A5)" }));
          else if (roll < 0.68) await store.applyEdit(0, { kind: "insert", axis: "row", index: row, count: 1 + Math.floor(random() * 2) });
          else if (roll < 0.78 && info.rows > 3) await store.applyEdit(0, { kind: "delete", axis: "row", index: row, count: 1 });
          else if (roll < 0.86) await store.applyEdit(0, { kind: "insert", axis: "col", index: col, count: 1 });
          else if (roll < 0.92 && info.cols > 2) await store.applyEdit(0, { kind: "delete", axis: "col", index: col, count: 1 });
          else if (roll < 0.96) store.renameTab(1, `Two ${name}${k}`);
          else await store.setLayout(0, { columnWidths: { [col]: 100 + k } });
        }
        roots.push(await buildSheetRoot({ document: await store.toDocument(), editKey: "", collab: true, blossom: { servers: [SERVER], signer: localSigner(), env } }));
      }
      const [a, b] = await Promise.all(roots.map((root) => parseRootV2(root, fetchBody)));

      const byDocs = mergeDocuments(a, b);
      const store = BigSheetStore.fromDocument(structuredClone(a));
      await store.open();
      await mergeVersion(store, { root: roots[1], author: "b", eventId: "b1", fetchBody });
      const byStore = await store.toDocument();

      expect(shown(byDocs), `seed ${seed}`).toEqual(shown(byStore));
      expect(shown(mergeDocuments(b, a)), `seed ${seed}: either side first`).toEqual(shown(byDocs));
      expect(byDocs.sheets[0].columnWidths ?? {}, `seed ${seed}`).toEqual(byStore.sheets[0].columnWidths ?? {});
    }
  }, 120_000);
});
