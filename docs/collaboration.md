# Collaboration: multi-writer sheets

Status: being implemented (this document is the contract the code follows).

A shared sheet is edited by several people at once, online or offline, and nothing anyone types is lost:
edits to different cells always combine, and only two edits to the *same* cell compete (the later one
wins). Rows and columns inserted or deleted by different people all take effect. Edits appear live on
collaborators' screens. The owner decides who may write, and removing someone cuts them off from
everything written afterwards.

The design is built for very large sheets (1 GB, tens of millions of cells): **merging costs what changed,
not what the sheet holds.** Nothing is sorted, nothing is loaded whole.

## Keys and addresses

| Key | Who holds it | What it does |
| --- | --- | --- |
| **anchor key** (the sheet's `editKey`) | the owner only | Signs the owner's version and the roster. Its public key is the sheet's address: `33460:<anchor>:<sheetId>`. |
| **view key** of epoch *e* | members, and anyone with a link | NIP-44 key for everything about the sheet: versions, roster, live events. Replaced when someone is removed (a new epoch). |
| **author key** | one per (person, sheet) | Signs that person's version and live events, so relays see an unlinkable per-sheet pseudonym, never the person. The app keeps it on the device; it may also ride in the person's own version as `wk` (below). |
| **link write key** | holders of the edit link | Lets someone without an invitation write, when the owner has turned on "anyone with the edit link can edit". Replaced to revoke edit links without touching the view key. |

Sheets created before collaboration (one shared `editKey` signing one event) keep working as they did.
The owner turns collaboration on from the share dialog; the sheet then gets fresh view and anchor keys
(so anyone who held the old shared edit key or an old link is cut off) and its content moves over without
re-uploading a single chunk (chunks are encrypted with their own keys; only the small root is re-encrypted).

## Events

### Versions — kind `33460`, one per writer

Each writer has their own replaceable slot: `d` = `sheetId`, signed by the owner's anchor key or the
writer's author key. Tags: `["d", sheetId]`, `["a", "33460:<anchor>:<sheetId>"]`, `["v", "3"]`, and
nothing else (no client, epoch or encryption tags: readers try each view key they hold). Content: NIP-44
(view key of the epoch) of a **v3 root**:

```jsonc
{
  "schema": "formstr.sheets.root", "v": 3,
  "title": "…", "tabs": [ /* as v2: chunks with `runs` (row ids) always present */ ],
  "refs": "id",                       // formulas are always stored by id in v3
  "stamps": { "title": "<stamp>", "tabs": { "<tabId>": { "name": "<stamp>", … } }, "deletedTabs": { "<tabId>": "<stamp>" } },
  "seen": { "<author pubkey>": "<event id>" },   // other writers' versions already merged into this one
  "author": { /* attestation, see below */ },
  "wk": "<the author key, NIP-44 encrypted by the person to themselves>"   // optional
}
```

`wk` lets a person find their author key again on another device or in another program (the SDK writes it):
only their own account can decrypt it, and a reader checks that it opens to the key that signed the version.

No writer can overwrite another's slot; the sheet is the merge of every accepted slot.

### Roster — kind `33463`

`d` = `sheetId`, signed by the anchor key, content NIP-44 (view key of `epoch`):

```json
{ "v": 1, "epoch": 2, "mode": "invited" | "link",
  "members": [{ "pubkey": "<hex>", "role": "editor" | "viewer" }],
  "linkWriter": "<pubkey of the link write key, when mode is link>" }
```

Clients use the roster with the greatest `epoch`, then `created_at`. No roster: a single-writer sheet.
A new roster is published with a `created_at` strictly after the one it replaces: relays keep one per sheet,
and of two with the same `created_at` they may keep either.

### Attestation (inside each version and live event, never published on its own)

Ties an author key to a person without telling relays: a kind `27460` event signed by the person's real
key with tag `["d", "<sheetId>:<author pubkey>"]` and empty content. Link writers (no invitation) instead
carry a signature by the **link write key** over the same `d` value; that includes someone signed in who
has the sheet from an edit link, since the roster lets the link write, not them by name. A version is accepted when:

- it is the anchor key's slot (the owner), or
- its attestation is signed by a roster `editor`, or
- the roster mode is `link` and its link signature verifies against `linkWriter`.

### Invitations — NIP-59 gift wraps (kind `1059`, `["k", "33461"]`)

The wrap and the seal are dated up to two days in the past (NIP-59), so relays can't tell when a sheet was
shared; the true time is on the rumor inside.

The owner sends each member the sheet's address, view keys (every epoch they may read) and role, sealed
and gift-wrapped, so relays learn neither the sender nor the sheet. Removing someone sends the new
epoch's key to everyone who stays. Per sender and sheet the newest invitation counts; within the same second
the later epoch wins (a removal always comes with a new epoch). (Kind `33461` grants from older versions are still read.)

### Live events — kind `21460` (ephemeral)

Tag `["a", <room>]` where room = `getPublicKey(view key)`; signed by the author key; content NIP-44 of
`{ "author": <attestation>, "ops": [...] }` or `{ "author": …, "presence": { "tab", "row", "col", "name" } }`.
Ops are the same stamped changes a version holds (cells, row/column inserts and deletes, layout, tabs),
applied with the same rule, so live and saved state always agree.

## Stamps

Every change carries a **stamp**: a hybrid logical clock `"<ms base36, 9>.<counter base36, 3>.<device tag>"`,
compared as a string. It follows wall-clock time but always moves past any stamp the device has seen, so
an edit made after reading someone else's edit wins even when clocks disagree.

- **cells** carry their stamp as `t`; a cleared cell is kept as `{ "t": … }` (a tombstone) so a merge
  does not bring the old value back;
- **deleted rows and columns** keep a tombstone `[prev, next, stamp]` (the existing record of deleted ids
  that formulas stored by id already use);
- **layout** (column widths, row heights, hidden rows, merges, borders, conditional formats, filters,
  frozen panes, pictures) keeps a stamp per key in `layout.lt`, and per column/row for widths and heights;
- **tab** name, colour, hidden flag and position, the **title**, and **deleted tabs** are stamped in the root.

## Merging

Given my store and another accepted version:

1. **Already merged?** If my root's `seen[author]` is that version's event id, skip it.
2. **Tabs**: union by tab id; a deleted-tab stamp removes a tab; name/colour/order/hidden by newest stamp.
3. **Row and column order** come from the chunk lists' `runs` (no download) and each tab's order record
   (`seq`: the origin of every inserted run, `[id it was inserted after, stamp]`, and the deleted ids). The
   order is a sequence CRDT (RGA) over runs: every run sits after its origin, runs with the same origin
   newest first, deleted ids kept as invisible placeholders so what was inserted next to them keeps its
   place. Cost follows the number of runs, which only inserts create, not the number of rows. An insert or
   delete also records where the id after it was (an origin with no stamp), so no other version can read a
   different origin for that id from its own order.
4. **Cells**: only chunks whose plaintext hash I do not already hold are downloaded. Each of their
   cells is looked up by (row id, column id) in my store; the one with the newer stamp is kept (equal
   stamps: compare the JSON, so every client picks the same). Cells in deleted rows or columns are dropped.
5. **Layout and tabs**: newest stamp per key.
6. Formulas are stored by id, so they stay correct whatever moved; the formulas that read merged
   cells are recalculated (the app's dependency refresh), not the whole sheet.
7. The merged changes are ordinary edits of my store: the next save re-uploads only those chunks into
   my slot and records `seen[author]`.

The rule is commutative, associative and idempotent: everyone converges to the same sheet whatever
order versions and live events arrive in.

## Removing someone

The owner's client merges every version (so the removed person's last edits are kept), then publishes a
new roster with `epoch + 1` encrypted with a fresh view key, re-encrypts its own root with it, and sends
the new key to the remaining members. Their clients re-publish their versions under the new key on their
next save. The removed person keeps what they already had but can read and write nothing new; their
version is no longer accepted. Edit links are revoked the same way by replacing the link write key.

## Limits (known, documented)

- Two edits to the same cell: the later stamp wins (no per-character merge inside a cell).
- A row deleted by one person while another edits a cell in it: the delete wins.
- A device whose clock is far ahead wins same-cell conflicts until others catch up past its stamps.
  Relays do not validate timestamps either; in `link` mode anyone with the edit link can write, which is
  why `invited` is the default.
