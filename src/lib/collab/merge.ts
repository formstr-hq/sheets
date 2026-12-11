// Taking another writer's version of a sheet into my store (docs/collaboration.md, "Merging").
//
// Cost follows what changed, not the sheet's size:
// - a version already merged (my root's `seen`) is skipped entirely;
// - row and column order are merged from chunk lists (row ids) and each tab's first chunk (the order record);
// - only chunks whose plaintext hash I do not hold are downloaded, and their cells are compared one by one;
// - everything that changes is an ordinary edit of my store, saved into my own version later.

import type { WorkbookCell } from "../workbook";
import { colLookup, legacyRows, padCols, type RowRun } from "../workbook/ids";
import type { BigSheetStore, TabLayout } from "../v2/bigSheet";
import { colAxisOf, colsOfAxis } from "./rules";
import type { ChunkBody } from "../v2/chunks";
import { formulaFromIds, hasIdRefs } from "../v2/idRefs";
import { resolveChunks, type ChunkEntry, type FetchTabBody, type RootTab, type SheetRootV2 } from "../v2/root";
import { compareStamps, type Stamp } from "./hlc";
import { fromIdLayout, mergeLayouts, toIdLayout, type IdLayout } from "./layoutMerge";
import { idLookup, mergeAxis, positionLookup, withImplicitOrigins, type AxisState } from "./order";

export interface TheirVersion {
  root: SheetRootV2;
  /** Who wrote it (the author key of their slot). */
  author: string;
  /** The event that carried it; recorded so the same version is not merged twice. */
  eventId: string;
  /** Downloads and decrypts one of their blobs. */
  fetchBody: FetchTabBody;
}

export interface MergeOutcome {
  /** Anything in my store changed. */
  changed: boolean;
  /** Tabs (by index, after the merge) whose rows or columns moved: their formulas need recalculating. */
  structure: number[];
  /** Cells whose content changed. */
  cells: { tab: number; row: number; col: number }[];
  /** Tabs were added, deleted, renamed or reordered. */
  tabs: boolean;
}

const TAB_FIELDS = ["name", "color", "hidden", "order", "showGridLines"] as const;
const LAYOUT_FIELDS = ["columnWidths", "rowHeights", "hiddenRows", "hiddenColumns", "frozen", "conditionalFormats", "filter", "merges", "borders", "images"] as const;

/** Newer stamp wins; equal (or missing) stamps keep mine, so merging identical versions changes nothing. */
const theirsNewer = (mine: Stamp | undefined, theirs: Stamp | undefined) => compareStamps(theirs, mine) > 0;

export async function mergeVersion(store: BigSheetStore, theirs: TheirVersion): Promise<MergeOutcome> {
  const outcome: MergeOutcome = { changed: false, structure: [], cells: [], tabs: false };
  if (store.seen[theirs.author] === theirs.eventId) return outcome;
  const { root } = theirs;

  // Title.
  if (root.stamps?.title && theirsNewer(store.rootStamps.title, root.stamps.title)) {
    store.setMergedTitle(root.title, root.stamps.title);
    outcome.changed = true;
  }

  // Deleted tabs: a deletion by either side wins.
  const deleted = { ...(store.rootStamps.deletedTabs ?? {}), ...(root.stamps?.deletedTabs ?? {}) };
  const theirDeleted = new Set(Object.keys(root.stamps?.deletedTabs ?? {}));
  if (theirDeleted.size > 0 && store.dropTabsById(theirDeleted, root.stamps?.deletedTabs ?? {})) {
    outcome.changed = outcome.tabs = true;
  }

  for (const tab of root.tabs) {
    if (deleted[tab.id]) continue;
    const chunks = ((await resolveChunks(tab, root.servers, theirs.fetchBody)) ?? []).map((entry) => ({ ...entry }));
    let index = store.tabIndexById(tab.id);
    if (index < 0) {
      // A tab only they have: adopt it as it is (nothing to merge).
      const bodies = store.inMemory ? await downloadAll(chunks, root.servers, theirs.fetchBody) : undefined;
      index = store.adoptTab({ ...tab }, chunks, root.servers, bodies);
      await store.openAdoptedTab(index);
      outcome.changed = outcome.tabs = true;
      continue;
    }
    if (mergeTabMeta(store, index, tab)) outcome.changed = outcome.tabs = true;
    await mergeTab(store, index, tab, chunks, theirs, outcome);
  }
  if (outcome.tabs) store.sortTabsByOrder();
  store.markSeen(theirs.author, theirs.eventId);
  return outcome;
}

async function downloadAll(chunks: ChunkEntry[], servers: string[], fetchBody: FetchTabBody): Promise<Map<string, ChunkBody>> {
  const out = new Map<string, ChunkBody>();
  for (const chunk of chunks) out.set(chunk.ref.x, (await fetchBody(chunk.ref, servers)) as ChunkBody);
  return out;
}

function mergeTabMeta(store: BigSheetStore, index: number, tab: RootTab): boolean {
  const mine = store.tabRoot(index);
  const st: Record<string, Stamp> = { ...(mine.st ?? {}) };
  const patch: Partial<Pick<RootTab, (typeof TAB_FIELDS)[number]>> = {};
  let changed = false;
  for (const field of TAB_FIELDS) {
    const theirStamp = tab.st?.[field];
    if (!theirsNewer(mine.st?.[field], theirStamp)) continue;
    st[field] = theirStamp as Stamp;
    (patch as Record<string, unknown>)[field] = tab[field];
    changed = true;
  }
  if (changed) store.setMergedTabMeta(index, patch, st);
  return changed;
}

async function mergeTab(store: BigSheetStore, index: number, tab: RootTab, chunks: ChunkEntry[], theirs: TheirVersion, outcome: MergeOutcome): Promise<void> {
  const mine = store.tabs[index];
  const known = new Set(mine.chunks.map((chunk) => chunk.ref.h).filter(Boolean));
  if (chunks.length === 0) return;
  const headEntry = chunks[0];
  const head = (await theirs.fetchBody(headEntry.ref, theirs.root.servers)) as ChunkBody;
  const theirSeq = (head.seq ?? {}) as TabLayout["seq"];
  const theirRuns: RowRun[] = chunks.flatMap((chunk) => chunk.runs ?? legacyRows(chunk.rowStart, chunk.rowCount));
  const theirCols = padCols(tab.cols, Math.max(tab.cols?.length ?? 0, (head.colCount as number | undefined) ?? 0));

  // Order: rows and columns.
  const theirRows = withImplicitOrigins({ order: theirRuns, deleted: (theirSeq?.rows?.d ?? []) as RowRun[], origins: theirSeq?.rows?.o ?? {} });
  if (await mergeOrderInto(store, index, theirRows, colAxisOf(theirCols, theirSeq))) {
    outcome.changed = true;
    outcome.structure.push(index);
  }
  // Blank rows past the stored ones are not merged by id: the larger blank tail of the two sides is kept.
  const theirBlank = Math.max(0, ((head.rowCount as number | undefined) ?? 0) - theirRuns.reduce((sum, run) => sum + run[2], 0));
  if (store.ensureBlankRows(index, theirBlank)) outcome.changed = true;

  // Cells: only from chunks whose content I do not already hold.
  const rowAt = positionLookup(store.rowRuns(index));
  const colAt = colLookup(padCols(store.tabs[index].colIds, store.tabs[index].cols));
  const ctx = store.refContext(index);
  for (let k = 0; k < chunks.length; k++) {
    const entry = chunks[k];
    if (entry.ref.h && known.has(entry.ref.h)) continue;
    const body = k === 0 ? head : ((await theirs.fetchBody(entry.ref, theirs.root.servers)) as ChunkBody);
    const idOf = idLookup(body.rows ?? legacyRows(entry.rowStart, entry.rowCount));
    for (const [key, stored] of Object.entries(body.cells ?? {})) {
      const sep = key.indexOf(":");
      const rowId = idOf(Number(key.slice(0, sep)));
      const colKey = key.slice(sep + 1);
      // Chunks written before column ids hold the column's position instead.
      const colId = /^\d+$/.test(colKey) ? theirCols[Number(colKey)] : colKey;
      if (!rowId || !colId) continue;
      const row = rowAt(rowId);
      const col = colAt.get(colId) ?? -1;
      if (row < 0 || col < 0) continue; // its row or column was deleted
      const cell: WorkbookCell = stored.formula && hasIdRefs(stored.formula) ? { ...stored, formula: formulaFromIds(stored.formula, ctx) } : stored;
      if (await store.mergeCell(index, row, col, cell)) {
        outcome.changed = true;
        outcome.cells.push({ tab: index, row, col });
      }
    }
  }

  // Layout: their side in ids (their own order), merged by stamp, back to positions in the merged order.
  const theirLayout: TabLayout = {};
  for (const field of LAYOUT_FIELDS) if (head[field] !== undefined) (theirLayout as Record<string, unknown>)[field] = head[field];
  const theirRowId = idLookup(theirRuns);
  if (await mergeLayoutInto(store, index, toIdLayout(theirLayout, { rowId: theirRowId, colId: (i) => theirCols[i] }), (head.lt as Record<string, Stamp> | undefined) ?? {})) outcome.changed = true;
}

/** Merges another side's row and column order into a tab (the order CRDT). Returns whether rows or columns moved. */
export async function mergeOrderInto(store: BigSheetStore, index: number, theirRows: AxisState, theirCols: AxisState): Promise<boolean> {
  const rows = mergeAxis([store.rowAxis(index), theirRows]);
  const cols = colsOfAxis(mergeAxis([store.colAxis(index), theirCols]));
  // Both run, whatever the first returns.
  const rowsMoved = await store.applyRowOrder(index, rows.order);
  const colsMoved = await store.applyColOrder(index, cols.ids);
  const seq = { rows: { o: rows.origins, d: rows.deleted }, cols: cols.seq };
  if (JSON.stringify(seq) !== JSON.stringify(store.tabs[index].layout.seq ?? {})) store.setSeq(index, seq);
  return rowsMoved || colsMoved;
}

/** Merges another side's layout (in id form, with its stamps) into a tab. Returns whether the layout changed. */
export async function mergeLayoutInto(store: BigSheetStore, index: number, theirs: IdLayout, theirStamps: Record<string, Stamp>): Promise<boolean> {
  const myRuns = store.rowRuns(index);
  const myCols = padCols(store.tabs[index].colIds, store.tabs[index].cols);
  const merged = mergeLayouts(
    { layout: toIdLayout(store.tabs[index].layout, { rowId: idLookup(myRuns), colId: (i) => myCols[i] }), lt: store.tabs[index].layout.lt ?? {} },
    { layout: theirs, lt: theirStamps },
  );
  const myColAt = colLookup(myCols);
  const positions = fromIdLayout(merged.layout, { rowIndex: positionLookup(myRuns), colIndex: (id) => myColAt.get(id) ?? -1 });
  const before = JSON.stringify(store.tabs[index].layout);
  await store.putMergedLayout(index, { ...positions, lt: merged.lt });
  return JSON.stringify(store.tabs[index].layout) !== before;
}

/**
 * Takes one cell named by ids (a live change, or a cell of another version). Its formula may be in id form.
 * Returns its position when the store changed, null otherwise (older, or its row/column is gone).
 */
export async function mergeCellById(store: BigSheetStore, index: number, rowId: string, colId: string, cell: WorkbookCell): Promise<{ row: number; col: number } | null> {
  const row = positionLookup(store.rowRuns(index))(rowId);
  const col = padCols(store.tabs[index].colIds, store.tabs[index].cols).indexOf(colId);
  if (row < 0 || col < 0) return null;
  const a1 = cell.formula && hasIdRefs(cell.formula) ? { ...cell, formula: formulaFromIds(cell.formula, store.refContext(index)) } : cell;
  return (await store.mergeCell(index, row, col, a1)) ? { row, col } : null;
}
