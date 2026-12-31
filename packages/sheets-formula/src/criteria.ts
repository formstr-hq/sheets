// Excel matches text criteria (COUNTIF, SUMIF, ...) without regard to case, and reads * and ? as
// wildcards. formulajs does neither, so text is matched here and everything else is left to the library.
import { isArray, isError, toNumber } from "./coerce";
import type { Context } from "./evaluate";
import { wildcard } from "./extras";
import type { Value } from "./types";

type Args = (Value | undefined)[];
type Library = (name: string, args: Args, ctx: Context) => Value;

const single = (value: Value | undefined): Value | undefined => (value !== undefined && isArray(value) && value.length === 1 && value[0].length === 1 ? value[0][0] : value);

/** A test for a text criterion ("apple", "<>a*"), or null for one the library handles (numbers, ">5", booleans). */
function textCriterion(criterion: Value | undefined): ((value: Value) => boolean) | null {
  const text = single(criterion);
  if (typeof text !== "string") return null;
  const [, operator, operand] = /^(<>|<=|>=|=|<|>)?([\s\S]*)$/.exec(text) as RegExpExecArray;
  if (operator && operator !== "=" && operator !== "<>") return null;
  if (operand === "" || /^(true|false)$/i.test(operand) || !isError(toNumber(operand))) return null;
  const pattern = wildcard(operand);
  return (value) => (typeof value === "string" && pattern.test(value)) !== (operator === "<>");
}

/** Swaps each text criterion, and the range it tests, for a criterion of 1 over a range of matches. */
function matchPairs(args: Args, first: number) {
  for (let i = first; i + 1 < args.length; i += 2) {
    const test = textCriterion(args[i + 1]);
    const range = args[i];
    if (!test || range === undefined) continue;
    args[i] = (isArray(range) ? range : [[range]]).map((row) => row.map((value) => (test(value) ? 1 : 0)));
    args[i + 1] = 1;
  }
}

export function criteriaFunctions(library: Library): Record<string, (args: Args, ctx: Context) => Value> {
  const criteria = (name: string, first: number) => (args: Args, ctx: Context) => {
    const next = [...args];
    // SUMIF and AVERAGEIF add up the tested range itself when no other range is given.
    if (name === "SUMIF" || name === "AVERAGEIF") next[2] ??= next[0];
    matchPairs(next, first);
    return library(name, next, ctx);
  };

  return {
    COUNTIF: criteria("COUNTIF", 0),
    COUNTIFS: criteria("COUNTIFS", 0),
    SUMIF: criteria("SUMIF", 0),
    SUMIFS: criteria("SUMIFS", 1),
    AVERAGEIF: criteria("AVERAGEIF", 0),
    AVERAGEIFS: criteria("AVERAGEIFS", 1),
    MAXIFS: criteria("MAXIFS", 1),
    MINIFS: criteria("MINIFS", 1),
  };
}
