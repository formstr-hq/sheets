import { describe, expect, it } from "vitest";
import { Engine, FormulaError } from "./index";

const DATA: Record<string, string | number> = {
  A1: 1, A2: 2, A3: 3,
  B1: "apple", B2: "banana", B3: "Apple",
};

function calc(formula: string) {
  const cells = new Map(Object.entries(DATA).map(([ref, value]) => [`${Number(ref.slice(1)) - 1}:${ref.charCodeAt(0) - 65}`, value]));
  const engine = new Engine({
    getConstant: (_sheet: string, row: number, col: number) => cells.get(`${row}:${col}`),
    extent: () => ({ rows: 10, cols: 10 }),
    sheetNames: () => ["S"],
  });
  engine.setFormula("S", 8, 8, formula);
  engine.recalculateAll();
  engine.recalculate();
  const [result] = [...engine.formulas()];
  return result.value instanceof FormulaError ? result.value.code : result.value;
}

describe("text criteria ignore case and accept wildcards, as in Excel", () => {
  it.each([
    ['=COUNTIF(B1:B3,"apple")', 2],
    ['=COUNTIF(B1:B3,"=APPLE")', 2],
    ['=COUNTIF(B1:B3,"a*")', 2],
    ['=COUNTIF(B1:B3,"ban?na")', 1],
    ['=COUNTIF(B1:B3,"<>apple")', 1],
    ['=COUNTIFS(B1:B3,"apple",A1:A3,">1")', 1],
    ['=SUMIF(B1:B3,"apple",A1:A3)', 4],
    ['=SUMIFS(A1:A3,B1:B3,"a*")', 4],
    ['=AVERAGEIF(B1:B3,"apple",A1:A3)', 2],
    ['=AVERAGEIFS(A1:A3,B1:B3,"apple")', 2],
    ['=MAXIFS(A1:A3,B1:B3,"apple")', 3],
    ['=MINIFS(A1:A3,B1:B3,"a*")', 1],
    ['=COUNTIF(A1:A3,">1")', 2],
    ['=COUNTIF(A1:A3,2)', 1],
  ])("%s", (formula, expected) => {
    expect(calc(formula)).toEqual(expected);
  });
});
