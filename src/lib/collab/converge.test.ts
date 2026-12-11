import { describe, expect, it } from "vitest";
import { normalizeWorkbook, WORKBOOK_SCHEMA } from "../workbook";
import { buildSheetRoot } from "../crypto";
import { BigSheetStore } from "../v2/bigSheet";
import { downloadTabBody } from "../v2/blossom";
import { parseRootV2, type SheetRootV2 } from "../v2/root";
import { fakeBlossom, localSigner } from "../v2/testUtils";
import { mergeVersion } from "./merge";

const SERVER = "https://converge.test";

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

/** Random people editing one sheet: every edit kind the merge handles, exchanged in random orders. */
describe("convergence", () => {
  it("three writers end up with the same sheet whatever they did and whoever merged whom first", async () => {
    for (let seed = 1; seed <= 25; seed++) {
      const random = rng(seed * 7919);
      const net = fakeBlossom();
      const env = { fetch: net.fetch, sleep: async () => {} };
      const cells: Record<string, { value: string }> = {};
      for (let r = 0; r < 8; r++) cells[`${r}:0`] = { value: `r${r}` };
      const doc = normalizeWorkbook({
        schema: WORKBOOK_SCHEMA, version: 1, title: "T", activeSheetId: "t1", createdAt: 1, updatedAt: 1,
        sheets: [{ id: "t1", name: "Main", order: 0, rowCount: 12, colCount: 4, cells }],
      });
      const base = await buildSheetRoot({ document: doc, editKey: "", collab: true, blossom: { servers: [SERVER], signer: localSigner(), env } });

      const writers: { name: string; store: BigSheetStore; root: SheetRootV2; version: number; memory: boolean }[] = [];
      for (const name of ["ana", "ben", "cy"]) {
        const memory = random() < 0.5;
        const store = memory
          ? BigSheetStore.fromDocument(await parseRootV2(base, (ref, servers, type) => downloadTabBody(ref, [...servers, SERVER], env, type)))
          : new BigSheetStore(structuredClone(base), [SERVER], env);
        await store.open();
        writers.push({ name, store, root: base, version: 0, memory });
      }
      const save = async (w: (typeof writers)[number]) => {
        if (w.memory) {
          w.root = await buildSheetRoot({ document: await w.store.toDocument(), editKey: "", collab: true, blossom: { servers: [SERVER], signer: localSigner(), env } });
          w.store.markSaved();
        } else {
          w.root = structuredClone(await w.store.save({ servers: [SERVER], signer: localSigner(), ...env }));
        }
        w.version += 1;
      };
      const absorb = (w: (typeof writers)[number], o: (typeof writers)[number]) =>
        mergeVersion(w.store, { root: o.root, author: o.name, eventId: `${o.name}-${o.version}`, fetchBody: (ref, servers, type) => downloadTabBody(ref, [...servers, SERVER], env, type) });

      // The oracle: every cell write ever made, by row id and column id, with its stamp.
      const writes = new Map<string, { value: string; t: string }>();
      const record = async (w: (typeof writers)[number], row: number, col: number, value: string) => {
        await w.store.setCell(0, row, col, value);
        const runs = w.store.rowRuns(0);
        let at = 0;
        let rowId = "";
        for (const [tag, start, length] of runs) {
          if (row < at + length) {
            rowId = `${tag}.${start + row - at}`;
            break;
          }
          at += length;
        }
        const colId = w.store.tabs[0].colIds[col];
        await w.store.load(0, w.store.chunkFor(0, row));
        const t = (w.store as unknown as { rawCell(tab: number, r: number, c: number): { t?: string } | undefined }).rawCell(0, row, col)?.t;
        if (!rowId || !colId || !t) return;
        const key = `${rowId}|${colId}`;
        const known = writes.get(key);
        if (!known || t > known.t) writes.set(key, { value, t });
      };
      const act = async (w: (typeof writers)[number]) => {
        const info = w.store.tabs[0];
        const roll = random();
        const row = Math.floor(random() * info.rows);
        const col = Math.floor(random() * info.cols);
        if (roll < 0.45) await record(w, row, col, `${w.name}${Math.floor(random() * 100)}`);
        else if (roll < 0.55) await record(w, row, col, "");
        else if (roll < 0.7) await w.store.applyEdit(0, { kind: "insert", axis: "row", index: row, count: 1 + Math.floor(random() * 2) });
        else if (roll < 0.82 && info.rows > 3) await w.store.applyEdit(0, { kind: "delete", axis: "row", index: row, count: 1 });
        else if (roll < 0.91) await w.store.applyEdit(0, { kind: "insert", axis: "col", index: col, count: 1 });
        else if (info.cols > 2) await w.store.applyEdit(0, { kind: "delete", axis: "col", index: col, count: 1 });
      };

      for (let round = 0; round < 5; round++) {
        for (const w of writers) for (let k = Math.floor(random() * 3); k > 0; k--) await act(w);
        for (const w of writers) if (random() < 0.7) await save(w);
        for (let k = 0; k < 3; k++) {
          const x = writers[Math.floor(random() * 3)];
          const y = writers[Math.floor(random() * 3)];
          if (x !== y) await absorb(x, y);
        }
      }
      // Everyone saves and sees everyone, twice round so every change has travelled.
      for (let pass = 0; pass < 2; pass++) {
        for (const w of writers) await save(w);
        for (const x of writers) for (const y of writers) if (x !== y) await absorb(x, y);
      }
      const views = [];
      for (const w of writers) {
        const info = w.store.tabs[0];
        for (let c = 0; c < info.chunks.length; c++) await w.store.load(0, c);
        const rows: string[] = [];
        for (let r = 0; r < info.rows; r++) {
          const row: string[] = [];
          for (let c = 0; c < info.cols; c++) row.push(String(w.store.cell(0, r, c)?.value ?? ""));
          rows.push(row.join("|"));
        }
        views.push({ rows: w.store.rowRuns(0), cols: [...info.colIds].slice(0, info.cols), grid: rows });
      }
      expect(views[1], `seed ${seed}`).toEqual(views[0]);
      expect(views[2], `seed ${seed}`).toEqual(views[0]);
      // And they agree on the right thing: each surviving cell holds its latest write.
      const final = writers[0].store;
      const ids: string[] = [];
      for (const [tag, start, length] of final.rowRuns(0)) for (let i = 0; i < length; i++) ids.push(`${tag}.${start + i}`);
      const cols = final.tabs[0].colIds;
      for (const [key, write] of writes) {
        const [rowId, colId] = key.split("|");
        const row = ids.indexOf(rowId);
        const col = cols.indexOf(colId);
        if (row < 0 || col < 0 || col >= final.tabs[0].cols) continue; // deleted since
        expect(String(final.cell(0, row, col)?.value ?? ""), `seed ${seed} cell ${key}`).toBe(write.value);
      }
    }
  }, 120_000);
});
