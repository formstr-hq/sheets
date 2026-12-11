// Live collaboration (docs/collaboration.md, "Live events"): changes and cursors sent as they happen.
//
// A live event (kind 21460, ephemeral: relays pass it on and do not store it) is NIP-44 encrypted with the view key,
// tagged with the sheet's room (the view key's public key: only key holders can find it), and signed by the sender's
// author key. Its operations are the same stamped changes a saved version holds, applied with the same rule, so live
// and saved state always agree; anything missed live arrives with the sender's next save.

import { finalizeEvent, type Event } from "nostr-tools";
import { hexToBytes } from "nostr-tools/utils";
import { decryptWithSecret, encryptWithSecret } from "../crypto";
import type { WorkbookCell } from "../workbook";
import { padCols } from "../workbook/ids";
import type { BigSheetStore, LocalChange } from "../v2/bigSheet";
import { formulaToIds } from "../v2/idRefs";
import type { Stamp } from "./hlc";
import { toIdLayout, type IdLayout } from "./layoutMerge";
import { mergeCellById, mergeLayoutInto, mergeOrderInto } from "./merge";
import { idLookup, positionLookup, type AxisState } from "./order";
import { KIND_LIVE, accepted, attestedBy, publicKeyOf, type Roster, type SheetKeys } from "./versions";

export type LiveOp =
  | { k: "c"; tab: string; row: string; col: string; cell: WorkbookCell }
  | { k: "axis"; tab: string; rows: AxisState; cols: AxisState }
  | { k: "layout"; tab: string; layout: IdLayout; lt: Record<string, Stamp> };

/** Where someone is: their selected cell, by ids. */
export interface Presence {
  tab: string;
  row?: string;
  col?: string;
}

export interface LivePayload {
  v: 1;
  ops?: LiveOp[];
  presence?: Presence;
  /** "Tabs or the title changed": not sent live; the sender saves soon and the merge brings it. */
  meta?: boolean;
  /** Sender's attestation (none for the owner, who signs with the anchor key). */
  att?: Event;
}

export interface LiveMessage {
  /** The sender's author key. */
  author: string;
  /** Who they are: the owner's pubkey, the attested person, or "link" for an edit-link writer. */
  person: string | "link" | "owner";
  payload: LivePayload;
}

/** Live events above this (plaintext bytes) are not sent; the change arrives with the next save instead. */
export const MAX_LIVE_BYTES = 60_000;

/** The room of an epoch's view key: tags its live events; only key holders can work it out. */
export const roomOf = (viewKey: string): string => publicKeyOf(viewKey);

export function buildLiveEvent(params: { viewKey: string; secret: string; payload: LivePayload }): Event | null {
  const text = JSON.stringify(params.payload);
  if (text.length > MAX_LIVE_BYTES) return null;
  return finalizeEvent(
    { kind: KIND_LIVE, created_at: Math.floor(Date.now() / 1000), tags: [["a", roomOf(params.viewKey)]], content: encryptWithSecret(text, params.viewKey) },
    hexToBytes(params.secret),
  );
}

/** Reads a live event; null when it is not readable with the current key, or not from someone allowed to write. */
export function readLiveEvent(event: Event, keys: SheetKeys, epoch: number, roster: Roster | null): LiveMessage | null {
  if (event.kind !== KIND_LIVE) return null;
  const viewKey = keys.viewKeys[epoch];
  if (!viewKey || !event.tags.some((tag) => tag[0] === "a" && tag[1] === roomOf(viewKey))) return null;
  let payload: LivePayload;
  try {
    payload = JSON.parse(decryptWithSecret(event.content, viewKey)) as LivePayload;
  } catch {
    return null;
  }
  if (payload.v !== 1) return null;
  const vouched = attestedBy(payload.att, keys.sheetId, event.pubkey);
  const version = { author: event.pubkey, attestedBy: vouched } as Parameters<typeof accepted>[0];
  if (!accepted(version, roster, keys.anchor)) return null;
  const person = event.pubkey === keys.anchor ? "owner" : roster?.linkWriter && vouched === roster.linkWriter ? "link" : (vouched as string);
  return { author: event.pubkey, person, payload };
}

/** The operations for a batch of local changes, read from the store as it is now (cells by id, formulas by id). */
export function opsFor(store: BigSheetStore, changes: LocalChange[]): { ops: LiveOp[]; meta: boolean } {
  const ops: LiveOp[] = [];
  let meta = false;
  const cells = new Map<string, { tab: string; row: string; col: string }>();
  const axes = new Set<string>();
  const layouts = new Set<string>();
  for (const change of changes) {
    if (change.kind === "cells") for (const cell of change.cells) cells.set(`${cell.tab}|${cell.row}|${cell.col}`, cell);
    else if (change.kind === "axis") axes.add(change.tab);
    else if (change.kind === "layout") layouts.add(change.tab);
    else meta = true;
  }
  for (const tab of axes) {
    const index = store.tabIndexById(tab);
    if (index >= 0) ops.push({ k: "axis", tab, rows: store.rowAxis(index), cols: store.colAxis(index) });
  }
  const lookups = new Map<number, { rowAt: (id: string) => number; cols: string[] }>();
  for (const { tab, row, col } of cells.values()) {
    const index = store.tabIndexById(tab);
    if (index < 0) continue;
    let lookup = lookups.get(index);
    if (!lookup) lookups.set(index, (lookup = { rowAt: positionLookup(store.rowRuns(index)), cols: padCols(store.tabs[index].colIds, store.tabs[index].cols) }));
    const at = lookup.rowAt(row);
    const c = lookup.cols.indexOf(col);
    if (at < 0 || c < 0) continue;
    const cell = store.storedCell(index, at, c);
    if (!cell) continue;
    const sent = cell.formula ? { ...cell, formula: formulaToIds(cell.formula.replace(/^=/, ""), store.refContext(index)) } : cell;
    ops.push({ k: "c", tab, row, col, cell: sent });
  }
  for (const tab of layouts) {
    const index = store.tabIndexById(tab);
    if (index < 0) continue;
    const cols = padCols(store.tabs[index].colIds, store.tabs[index].cols);
    ops.push({ k: "layout", tab, layout: toIdLayout(store.tabs[index].layout, { rowId: idLookup(store.rowRuns(index)), colId: (i) => cols[i] }), lt: store.tabs[index].layout.lt ?? {} });
  }
  return { ops, meta };
}

export interface LiveOutcome {
  cells: { tab: number; row: number; col: number }[];
  structure: number[];
  layout: number[];
}

/** Applies someone else's live operations with the merge rules. Order first, so their cells find their rows. */
export async function applyLiveOps(store: BigSheetStore, ops: LiveOp[]): Promise<LiveOutcome> {
  const outcome: LiveOutcome = { cells: [], structure: [], layout: [] };
  for (const op of ops) {
    if (op.k !== "axis") continue;
    const index = store.tabIndexById(op.tab);
    if (index >= 0 && (await mergeOrderInto(store, index, op.rows, op.cols))) outcome.structure.push(index);
  }
  for (const op of ops) {
    const index = store.tabIndexById(op.tab);
    if (index < 0) continue;
    if (op.k === "c") {
      const at = await mergeCellById(store, index, op.row, op.col, op.cell);
      if (at) outcome.cells.push({ tab: index, ...at });
    } else if (op.k === "layout") {
      if (await mergeLayoutInto(store, index, op.layout, op.lt)) outcome.layout.push(index);
    }
  }
  return outcome;
}
