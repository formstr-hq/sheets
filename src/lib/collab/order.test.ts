import { describe, expect, it } from "vitest";
import { deleteRuns, insertRuns, rowCountOf, type RowRun } from "../workbook/ids";
import { HybridClock } from "./hlc";
import { mergeAxis, noteInsert, pushRun, withImplicitOrigins, type AxisState } from "./order";

const ids = (runs: readonly RowRun[]): string[] => runs.flatMap(([tag, start, length]) => Array.from({ length }, (_, i) => `${tag}.${start + i}`));

function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 2 ** 32;
  };
}

/** A writer with its own view of the axis, editing it the way the store does. */
class Writer {
  state: AxisState;
  private counter = 0;
  readonly clock: HybridClock;
  constructor(
    readonly tag: string,
    base: AxisState,
    now: () => number,
  ) {
    this.state = structuredClone(base);
    this.clock = new HybridClock(tag, now);
  }
  insert(index: number, count: number): void {
    const visible = ids(this.state.order);
    const after = index > 0 ? visible[index - 1] : "";
    const run: RowRun = [this.tag, this.counter, count];
    this.counter += count;
    this.state = {
      ...this.state,
      order: insertRuns(this.state.order, index, [run]),
      origins: noteInsert(this.state.origins, run, after, this.clock.next()),
    };
  }
  remove(index: number, count: number): void {
    const gone = ids(this.state.order).slice(index, index + count);
    const deleted = [...this.state.deleted];
    for (const id of gone) {
      const dot = id.lastIndexOf(".");
      pushRun(deleted, [id.slice(0, dot), Number(id.slice(dot + 1)), 1]);
    }
    this.state = { ...this.state, order: deleteRuns(this.state.order, index, count), deleted };
  }
  absorb(other: Writer): void {
    this.state = mergeAxis([this.state, other.state]);
    for (const [, stamp] of Object.values(other.state.origins)) this.clock.observe(stamp);
  }
}

function randomEdit(writer: Writer, random: () => number): void {
  const total = rowCountOf(writer.state.order);
  if (random() < 0.6 || total === 0) writer.insert(Math.floor(random() * (total + 1)), 1 + Math.floor(random() * 3));
  else {
    const at = Math.floor(random() * total);
    writer.remove(at, Math.min(total - at, 1 + Math.floor(random() * 4)));
  }
}

const base = (rows: number): AxisState => withImplicitOrigins({ order: [["0000", 0, rows]], deleted: [], origins: {} });

describe("mergeAxis", () => {
  it("keeps everyone's inserts and drops everyone's deletes", () => {
    let time = 1000;
    const now = () => time++;
    const a = new Writer("aaaa", base(10), now);
    const b = new Writer("bbbb", base(10), now);
    a.remove(2, 1);
    a.insert(4, 2); // after 0000.4 (index 4 is after the delete)
    b.insert(8, 1); // after 0000.7
    a.absorb(b);
    b.absorb(a);
    expect(ids(a.state.order)).toEqual(ids(b.state.order));
    expect(ids(a.state.order)).toEqual(["0000.0", "0000.1", "0000.3", "0000.4", "aaaa.0", "aaaa.1", "0000.5", "0000.6", "0000.7", "bbbb.0", "0000.8", "0000.9"]);
  });

  it("puts the newer of two inserts at the same place first, on every client", () => {
    let time = 1000;
    const a = new Writer("aaaa", base(3), () => time++);
    const b = new Writer("bbbb", base(3), () => time++);
    a.insert(1, 2); // older
    b.insert(1, 1); // newer
    const ab = mergeAxis([a.state, b.state]);
    const ba = mergeAxis([b.state, a.state]);
    expect(ids(ab.order)).toEqual(ids(ba.order));
    expect(ids(ab.order)).toEqual(["0000.0", "bbbb.0", "aaaa.0", "aaaa.1", "0000.1", "0000.2"]);
  });

  it("a local insert lands exactly where the grid put it, even next to deleted rows and earlier inserts", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const random = rng(seed);
      let time = 1000;
      const writer = new Writer("aaaa", base(1 + Math.floor(random() * 20)), () => (time += 1 + Math.floor(random() * 3)));
      for (let step = 0; step < 15; step++) {
        randomEdit(writer, random);
        // The order the store keeps by editing directly must equal the order derived from origins.
        expect(ids(mergeAxis([writer.state]).order), `seed ${seed} step ${step}`).toEqual(ids(writer.state.order));
      }
    }
  });

  it("three or more writers converge whatever order they exchange versions in", () => {
    for (let seed = 1; seed <= 300; seed++) {
      const random = rng(seed * 104729);
      let time = 1000;
      const now = () => (time += Math.floor(random() * 3)); // ties in time happen: the clock's counter separates them
      const start = base(1 + Math.floor(random() * 15));
      const writers = ["aaaa", "bbbb", "cccc", "dddd"].slice(0, 3 + Math.floor(random() * 2)).map((tag) => new Writer(tag, start, now));
      for (let round = 0; round < 6; round++) {
        for (const writer of writers) if (random() < 0.7) randomEdit(writer, random);
        // Random pairwise exchanges, like people opening the sheet at different times.
        for (let k = 0; k < 3; k++) {
          const x = writers[Math.floor(random() * writers.length)];
          const y = writers[Math.floor(random() * writers.length)];
          if (x !== y) x.absorb(y);
        }
      }
      // Everyone eventually sees everyone (in two passes, in different orders).
      for (const x of writers) for (const y of writers) if (x !== y) x.absorb(y);
      for (const x of [...writers].reverse()) for (const y of writers) if (x !== y) x.absorb(y);
      const final = ids(writers[0].state.order);
      for (const writer of writers) expect(ids(writer.state.order), `seed ${seed}`).toEqual(final);
      expect(new Set(final).size, `seed ${seed}: duplicates`).toBe(final.length);
      // A single n-way merge of the final states gives the same answer.
      expect(ids(mergeAxis(writers.map((w) => w.state)).order), `seed ${seed}`).toEqual(final);
    }
  });

  it("works on runs: a 20-million-row tab with a few edits merges in milliseconds", () => {
    let time = 1000;
    const now = () => time++;
    const a = new Writer("aaaa", base(20_000_000), now);
    const b = new Writer("bbbb", base(20_000_000), now);
    a.remove(10, 1_000_000);
    a.insert(3, 5);
    b.insert(19_000_000, 2);
    b.remove(5_000_000, 10);
    const started = performance.now();
    const merged = mergeAxis([a.state, b.state]);
    expect(performance.now() - started).toBeLessThan(50);
    expect(rowCountOf(merged.order)).toBe(20_000_000 - 1_000_000 - 10 + 5 + 2);
    expect(merged.order.length).toBeLessThan(10);
  });

  it("keeps the order of a version that predates origins", () => {
    const old: AxisState = { order: [["0000", 0, 3], ["k9x2", 0, 2], ["0000", 3, 5], ["k9x2", 2, 1]], deleted: [], origins: {} };
    expect(ids(mergeAxis([withImplicitOrigins(old)]).order)).toEqual(ids(old.order));
  });
});
