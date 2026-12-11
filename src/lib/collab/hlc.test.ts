import { describe, expect, it } from "vitest";
import { compareStamps, HybridClock } from "./hlc";

describe("HybridClock", () => {
  it("stamps increase even when the wall clock stands still or goes backwards", () => {
    let wall = 5000;
    const clock = new HybridClock("aaaa", () => wall);
    const a = clock.next();
    const b = clock.next();
    wall = 4000;
    const c = clock.next();
    expect(compareStamps(a, b)).toBe(-1);
    expect(compareStamps(b, c)).toBe(-1);
  });

  it("an edit made after seeing another device's stamp wins, even with a slow clock", () => {
    const fast = new HybridClock("fast", () => 10_000_000);
    const slow = new HybridClock("slow", () => 1_000);
    const theirs = fast.next();
    slow.observe(theirs);
    expect(compareStamps(slow.next(), theirs)).toBe(1);
  });

  it("orders by time first, as plain strings", () => {
    const early = new HybridClock("zzzz", () => 1_000).next();
    const late = new HybridClock("aaaa", () => 2_000).next();
    expect(early < late).toBe(true);
    expect(compareStamps(undefined, early)).toBe(-1);
  });
});
