# How a save is stored (and why multi-tab saves were losing changes)

```mermaid
flowchart LR
  E["Editor / BigSheetStore<br/>cells in memory"] -->|"save changed chunks"| B1["Blossom blob<br/>tab A, rows 1–4000"]
  E --> B2["Blossom blob<br/>tab A, rows 4001–8000"]
  E --> B3["Blossom blob<br/>tab B, rows 1–4000"]
  E -->|"publish manifest"| R["Nostr event kind 33460<br/>NIP-44 encrypted root"]
  R -.->|"tab A → chunk refs"| B1
  R -.->|"tab A → chunk refs"| B2
  R -.->|"tab B → chunk refs"| B3
```

The visual version of this diagram and the failure modes is kept in `tmp/pr-assets/saves-data-store.svg`
so it can be removed after the PR without touching product code or docs.

## The data store

There are two kinds of stored thing:

1. **A Nostr event** (kind `33460`, replaceable, tagged with the sheet id). Relays only see this small,
   NIP-44 encrypted event. Its content is the **root**.
2. **Blossom blobs**. Each blob is one compressed chunk of rows of **one** worksheet, encrypted with its
   own AES-GCM key (`@formstr/drive-sdk`'s NIP-FS format). Its address is `x = sha256(ciphertext)`.

The root is the only place that says which blobs belong to which tab:

```jsonc
{
  "schema": "formstr.sheets.root",
  "v": 2,                    // 3 for multi-writer roots
  "title": "Budget",
  "servers": ["https://blossom.example"],
  "tabs": [
    {
      "id": "tab-a",
      "name": "January",
      "cols": ["c0", "c1", "..."],
      "chunks": [
        { "id": "k1", "rowStart": 0,     "rowCount": 4000,
          "ref": { "x": "sha256…", "k": "per-blob key", "n": 812345, "p": 409600, "c": 65536, "h": "plaintext sha256" } },
        { "id": "k2", "rowStart": 4000,  "rowCount": 4000, "ref": { /* … */ } }
      ]
    },
    { "id": "tab-b", "name": "February", "chunks": [ /* … */ ] }
  ]
}
```

A worksheet with a very long chunk list can store that list in a second-level **tab-index blob**; the
root then holds `"chunks": { "index": { /* ref */ } }`. The shape is the same: the root is the manifest.

Two useful facts follow:

- **Changing a cell changes exactly one chunk blob** (the one holding that row). The root changes too,
  because that tab’s chunk list now points at the new blob.
- **Changing tabs changes only the root** if no cell changed: reorder, rename, add an empty tab, delete.

## What a correct save does

```mermaid
sequenceDiagram
  participant E as Editor / BigSheetStore
  participant B as Blossom servers
  participant R as Nostr relays

  E->>E: 1. take a snapshot of the tabs and their chunk lists
  E->>E: 2. encode only the dirty chunks
  E->>B: 3. upload the changed blobs
  B-->>E: new refs { x, key, size, hash }
  E->>E: 4. build the root from the snapshot + new refs
  E->>R: 5. publish the encrypted root (kind 33460)
  R-->>E: accepted
  E->>E: 6. now mark the save complete
  Note over B,E: Blobs replaced by the previous root are deleted one save later.
```

The snapshot rule is what makes saves safe while the upload is running. Uploading can take seconds.
Anything the user changes after step 1 belongs to the **next** save; it must not be mixed into the root
being published by this one. Edits made after step 1 stay dirty.

## Why saves were failing

### A. A tab change during the upload moved the indexes under the save

The store keeps tabs and chunks in arrays. A save used an index (tab 0, tab 1, …) for:

- which tabs were touched,
- where to write the new blob refs,
- which tab roots to put in the published root.

The upload `await`s. Reordering, adding, or deleting a tab during that wait renumbers those arrays. After
the upload, the old indexes no longer meant the same tabs:

- the root could attach tab A’s new chunk list to tab B;
- an edited tab could be left out of the root, so its edit was not published;
- a tab added during the upload could be published **without a chunk list** (the add only marks it dirty);
- deleting a tab could shift every later tab onto the wrong root entry.

Blossom had the uploaded data, but the manifest on the relay pointed at the wrong places — or was not
readable at all. This is exactly the “some sheets save, others lose their changes” symptom.

### B. The store marked itself saved before the relay accepted the root

The big-sheet path uploaded chunks, cleared its dirty flags, and only then published the root. If the relay
publish failed (offline, relay down, not stored), the UI could report the save as finished while no new
root existed. The next save saw nothing dirty and wrote nothing. Reloading restored the previous root, so
every tab’s last edit disappeared together.

## The fix

`BigSheetStore.save` now follows the snapshot rule strictly:

1. At the start it captures the tab order, names, colours, column ids, chunk lists, row/column sizes and
   collaboration root stamps. This is the **published state** for this save.
2. Staging, encryption and formula-by-id conversion all use that snapshot. Cell bodies still come from the
   pinned dirty chunks, but the chunk lists and tab metadata cannot move underneath the save.
3. Uploaded refs are written back to the live store **by tab id and chunk id**, never by array index.
4. The root is built from the snapshot. Tabs reordered/added/deleted during the upload stay dirty and are
   written by the next save.
5. On upload failure only the refs that this save replaced are restored (again by id); structural changes
   made meanwhile are left alone.
6. `save(options, publish?)` accepts the publish step. The caller passes `publishBigRoot`, so
   `markSaved` runs only after a relay has accepted the root. A refused root stays dirty and is retried.
7. Blob cleanup considers the last published root as well as the live tabs, so a tab changed during the
   save cannot make the janitor delete a blob the published root still references.

Small (in-memory) sheets already saved from a document snapshot; the same snapshot guarantee now holds
for chunked, large-sheet saves too.

## Regression tests

`src/lib/v2/bigSave.test.ts` uploads a three-tab workbook and changes the tab strip **during** the upload:

- reorder two tabs → both edited tabs keep their content, the reorder is written by the next save;
- add a tab → the published root stays readable, the new tab is written next time;
- delete a tab → the published root stays readable, the deletion is written next time;
- refuse the root in the publish callback → the store still reports unsaved changes, and a retry publishes
  the edit.

All existing save, chunk, formula-by-id, collaboration and fuzz suites pass.
