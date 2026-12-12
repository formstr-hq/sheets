// Saving a workbook while its tab strip changes (a reorder, a new tab, a delete) must never publish a root
// that mixes the chunks sent by this save with tabs edited after it began. The save is a snapshot: anything
// changed during the upload stays unsaved and is written by the next save.

import { describe, expect, it } from "vitest";
import { BigSheetStore } from "./bigSheet";
import { buildSheetEvent, decryptWithSecret, generateDocKeys } from "../crypto";
import { normalizeWorkbook, WORKBOOK_SCHEMA, type WorkbookDocument } from "../workbook";
import { fakeBlossom, localSigner } from "./testUtils";

const SERVER = "https://big-save.test";

function workbook(): WorkbookDocument {
  return normalizeWorkbook({
    schema: WORKBOOK_SCHEMA,
    version: 1,
    title: "Several tabs",
    activeSheetId: "a",
    createdAt: 1,
    updatedAt: 1,
    sheets: [
      { id: "a", name: "A", order: 0, rowCount: 200, colCount: 26, cells: { "0:0": { value: "a0", type: "text" } } },
      { id: "b", name: "B", order: 1, rowCount: 200, colCount: 26, cells: { "0:0": { value: "b0", type: "text" } } },
      { id: "c", name: "C", order: 2, rowCount: 200, colCount: 26, cells: { "0:0": { value: "c0", type: "text" } } },
    ],
  });
}

async function openChunked() {
  const net = fakeBlossom();
  const keys = generateDocKeys();
  const signer = localSigner();
  const servers = [SERVER];
  const env = { fetch: net.fetch, sleep: async () => {} };
  const event = await buildSheetEvent({
    sheetId: "several",
    document: workbook(),
    viewKey: keys.viewKey,
    editKey: keys.editKey,
    blossom: { servers, signer, env },
  });
  const root = JSON.parse(decryptWithSecret(event.content, keys.viewKey));
  const store = new BigSheetStore(root, servers, env);
  await store.open();
  for (let tab = 0; tab < store.tabs.length; tab++) await store.load(tab, 0);
  return { store, keys, signer, servers, env, net };
}

async function reopen(root: unknown, servers: string[], env: { fetch: typeof fetch; sleep: () => Promise<void> }) {
  const store = new BigSheetStore(root as never, servers, env);
  await store.open();
  for (let tab = 0; tab < store.tabs.length; tab++) await store.load(tab, 0);
  return store;
}

/** Runs `during` on the first upload request (while the save is in flight). */
function duringUpload(net: Pick<ReturnType<typeof fakeBlossom>, "fetch">, during: () => void | Promise<void>): typeof fetch {
  let done = false;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!done && (init?.method ?? "GET") === "PUT") {
      done = true;
      await during();
    }
    return net.fetch(input, init);
  }) as typeof fetch;
}

describe("a save takes a snapshot of the tabs", () => {
  it("edits in two tabs survive a reorder made while the upload runs", async () => {
    const { store, signer, servers, env, net } = await openChunked();
    await store.setCell(0, 0, 0, "A edited");
    await store.setCell(1, 0, 0, "B edited");
    let reordered = false;
    const root = await store.save({
      servers,
      signer,
      ...env,
      fetch: duringUpload(net, () => {
        if (reordered) return;
        reordered = true;
        store.remapTabs([1, 2, 0]);
      }),
    });
    expect(reordered).toBe(true);
    const reopened = await reopen(root, servers, env);
    const tab = new Map(reopened.tabs.map((info, index) => [info.name, index]));
    expect(reopened.cell(tab.get("A") as number, 0, 0)?.value).toBe("A edited");
    expect(reopened.cell(tab.get("B") as number, 0, 0)?.value).toBe("B edited");
    // The reorder happened after the save began, so it is still pending; the next save writes it.
    expect(store.hasChanges).toBe(true);
    const second = await store.save({ servers, signer, ...env });
    const last = await reopen(second, servers, env);
    expect(last.tabs.map((info) => info.name)).toEqual(["B", "C", "A"]);
    expect(last.cell(2, 0, 0)?.value).toBe("A edited");
    expect(last.cell(0, 0, 0)?.value).toBe("B edited");
  });

  it("a tab added during the upload is not published half-written", async () => {
    const { store, signer, servers, env, net } = await openChunked();
    await store.setCell(0, 0, 0, "A edited");
    let added = false;
    const root = await store.save({
      servers,
      signer,
      ...env,
      fetch: duringUpload(net, async () => {
        if (added) return;
        added = true;
        const tab = store.addTab("During");
        await store.load(tab, 0);
        await store.setCell(tab, 0, 0, "new tab");
      }),
    });
    // The published root is readable and has the tabs the save started with (no tab without data).
    const reopened = await reopen(root, servers, env);
    expect(reopened.tabs.map((info) => info.name)).toEqual(["A", "B", "C"]);
    expect(reopened.cell(0, 0, 0)?.value).toBe("A edited");
    expect(store.hasChanges).toBe(true);
    // The next save adds it.
    const second = await store.save({ servers, signer, ...env });
    const last = await reopen(second, servers, env);
    expect(last.tabs.map((info) => info.name)).toEqual(["A", "B", "C", "During"]);
    expect(last.cell(3, 0, 0)?.value).toBe("new tab");
  });

  it("a tab deleted during the upload keeps the root readable", async () => {
    const { store, signer, servers, env, net } = await openChunked();
    await store.setCell(0, 0, 0, "A edited");
    let deleted = false;
    const root = await store.save({
      servers,
      signer,
      ...env,
      fetch: duringUpload(net, () => {
        if (deleted) return;
        deleted = true;
        store.remapTabs([0, 2]);
      }),
    });
    const reopened = await reopen(root, servers, env);
    expect(reopened.tabs.map((info) => info.name)).toEqual(["A", "B", "C"]);
    expect(reopened.cell(0, 0, 0)?.value).toBe("A edited");
    expect(store.hasChanges).toBe(true);
    const second = await store.save({ servers, signer, ...env });
    const last = await reopen(second, servers, env);
    expect(last.tabs.map((info) => info.name)).toEqual(["A", "C"]);
    expect(last.cell(0, 0, 0)?.value).toBe("A edited");
  });

  it("a root the relay refuses stays unsaved, and the retry publishes it", async () => {
    const { store, signer, servers, env } = await openChunked();
    await store.setCell(1, 0, 0, "B edited");
    await expect(
      store.save({ servers, signer, ...env }, async () => {
        throw new Error("relay down");
      }),
    ).rejects.toThrow("relay down");
    expect(store.hasChanges).toBe(true);
    let published: unknown = null;
    const root = await store.save({ servers, signer, ...env }, async (value) => {
      published = value;
    });
    expect(published).toBe(root);
    expect(store.hasChanges).toBe(false);
    const reopened = await reopen(root, servers, env);
    expect(reopened.cell(1, 0, 0)?.value).toBe("B edited");
  });
});
