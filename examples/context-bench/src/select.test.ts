import { describe, expect, it } from "vitest";
import { parseStrategyFlag, pickStrategies } from "./select.js";

const AVAILABLE = [
  { name: "progressive", id: 1 },
  { name: "index-ids", id: 2 },
  { name: "routed", id: 3 },
];

describe("--strategy", () => {
  it("is absent unless the flag is given", () => {
    expect(parseStrategyFlag(["node", "run.js"])).toBeUndefined();
    expect(pickStrategies(AVAILABLE, undefined)).toEqual(AVAILABLE);
  });

  it("takes one name, several, or repeats of the flag without duplicating", () => {
    expect(parseStrategyFlag(["--strategy", "index-ids"])).toEqual(["index-ids"]);
    expect(parseStrategyFlag(["--strategy", "progressive,index-ids"])).toEqual([
      "progressive",
      "index-ids",
    ]);
    expect(parseStrategyFlag(["--strategy", "index-ids", "--strategy", "index-ids"])).toEqual([
      "index-ids",
    ]);
  });

  it("selects in the caller's order, not the list's", () => {
    // Two shapes compared side by side is the opt-in: the variant against today's.
    expect(pickStrategies(AVAILABLE, ["index-ids", "progressive"]).map((s) => s.id)).toEqual([
      2, 1,
    ]);
  });

  it("refuses a name nothing matches instead of printing an empty table", () => {
    expect(() => pickStrategies(AVAILABLE, ["index-id"])).toThrow(/unknown strategy "index-id"/);
    expect(() => pickStrategies(AVAILABLE, ["index-id"])).toThrow(/progressive, index-ids, routed/);
    expect(() => parseStrategyFlag(["--strategy"])).toThrow(/needs a name/);
    expect(() => parseStrategyFlag(["--strategy", ""])).toThrow(/empty name/);
    expect(() => parseStrategyFlag(["--strategy", "--model"])).toThrow(/needs a name/);
  });
});
