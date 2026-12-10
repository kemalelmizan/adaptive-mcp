import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatTable, summarise } from "./bench.js";
import { deterministicOutcomes } from "./deterministic.js";
import { TASKS } from "./tasks.js";

/**
 * The published deterministic table, as a test.
 *
 * `README.md` prints this table and several documents quote from it, so a silent change
 * in a strategy would leave the docs describing a benchmark that no longer exists. The
 * run is deterministic by construction (a reader oracle, no model), which is what makes
 * an exact pin honest rather than flaky: same code, same numbers, every time.
 *
 * When a strategy changes on purpose, update the row here *and* in `README.md` in the
 * same commit — the test is the thing that makes that pairing unavoidable.
 */
const RECORDED = [
  // strategy          pass  tokens precision recall reads hops pollution
  {
    strategy: "all-upfront",
    passed: 11,
    tokens: 408,
    precision: 0.05,
    recall: 1,
    reads: 0,
    hops: 0,
    pollution: 0.95,
  },
  {
    strategy: "lexical(top3)",
    passed: 8,
    tokens: 56,
    precision: 0.39,
    recall: 0.73,
    reads: 1,
    hops: 0,
    pollution: 0.61,
  },
  {
    strategy: "progressive",
    passed: 11,
    tokens: 365,
    precision: 0.76,
    recall: 1,
    reads: 1.5,
    hops: 0.4,
    pollution: 0.24,
  },
  {
    strategy: "compiled",
    passed: 11,
    tokens: 358,
    precision: 0.76,
    recall: 1,
    reads: 1.5,
    hops: 0.4,
    pollution: 0.24,
  },
  {
    strategy: "index-ids",
    passed: 11,
    tokens: 124,
    precision: 0.76,
    recall: 1,
    reads: 1.5,
    hops: 0.4,
    pollution: 0.24,
  },
  {
    strategy: "adaptive-cold",
    passed: 11,
    tokens: 442,
    precision: 0.29,
    recall: 1,
    reads: 1,
    hops: 0.2,
    pollution: 0.71,
  },
  {
    strategy: "adaptive-warm",
    passed: 11,
    tokens: 440,
    precision: 0.3,
    recall: 1,
    reads: 1.2,
    hops: 0.4,
    pollution: 0.7,
  },
  {
    strategy: "adaptive-select",
    passed: 11,
    tokens: 360,
    precision: 0.74,
    recall: 1,
    reads: 1.6,
    hops: 0.4,
    pollution: 0.26,
  },
  // The routed policy, one row per branch. The labels name the arm taken: everything (the
  // corpus fits the default budget), retain (a budget the corpus exceeds), fresh (capable).
  {
    strategy: "routed-everything",
    passed: 11,
    tokens: 408,
    precision: 0.05,
    recall: 1,
    reads: 0,
    hops: 0,
    pollution: 0.95,
  },
  {
    strategy: "routed-retain",
    passed: 11,
    tokens: 440,
    precision: 0.3,
    recall: 1,
    reads: 1.2,
    hops: 0.4,
    pollution: 0.7,
  },
  {
    strategy: "routed-fresh",
    passed: 11,
    tokens: 365,
    precision: 0.76,
    recall: 1,
    reads: 1.5,
    hops: 0.4,
    pollution: 0.24,
  },
] as const;

describe("the recorded deterministic table", () => {
  const summaries = summarise(deterministicOutcomes());

  it("prints exactly the table README.md documents", () => {
    // The comment above says the code and the README must change together; this is what
    // makes it true. Pinning the values here is not enough — a row could be updated in this
    // file and left stale in the README, and the docs would then disagree with the runner
    // that produced them.
    const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
    const section = readme.split("## Deterministic run")[1] ?? "";
    // The first fence in that section is the `pnpm` invocations; the table is the block
    // whose first row is the header. Fences are matched at line starts so a closing fence
    // cannot be mistaken for an opening one.
    const block = [...section.matchAll(/^```[a-z]*\n([\s\S]*?)^```$/gm)]
      .map((match) => match[1] as string)
      .find((text) => text.trimStart().startsWith("strategy"));
    expect(block, "README.md must keep a fenced deterministic table").toBeDefined();

    const cells = (text: string): string[][] =>
      text
        .trim()
        .split("\n")
        .map((line) => line.trim().split(/\s+/).filter(Boolean));

    expect(cells(block as string)).toEqual(cells(formatTable(summaries)));
  });

  it("has one row per recorded strategy, in order", () => {
    expect(summaries.map((summary) => summary.strategy)).toEqual(
      RECORDED.map((row) => row.strategy),
    );
    expect(summaries.every((summary) => summary.total === 11)).toBe(true);
  });

  it("lexical misses exactly the hidden-dependency tasks, as the README says", () => {
    // README: "`lexical` reaches 8 of 11: it misses exactly the three hidden tasks and
    // nothing else." The pass count is pinned above; this pins *which* tasks, so a ranking
    // change that loses a fourth — or starts finding a hidden one — cannot leave that
    // sentence describing a different run.
    const missed = deterministicOutcomes()
      .filter((outcome) => outcome.strategy === "lexical(top3)" && !outcome.success)
      .map((outcome) => outcome.taskId);
    const hidden = TASKS.filter((task) => task.hiddenDependency === true).map((task) => task.id);

    expect(missed).toEqual(hidden);
  });

  for (const row of RECORDED) {
    it(`reproduces the ${row.strategy} row`, () => {
      const summary = summaries.find((entry) => entry.strategy === row.strategy);
      expect(summary, row.strategy).toBeDefined();
      expect({
        passed: summary?.passed,
        tokens: summary?.tokens,
        precision: Number(summary?.precision.toFixed(2)),
        recall: Number(summary?.recall.toFixed(2)),
        reads: Number(summary?.reads.toFixed(1)),
        hops: Number(summary?.hops.toFixed(1)),
        pollution: Number(summary?.pollution.toFixed(2)),
      }).toEqual({
        passed: row.passed,
        tokens: row.tokens,
        precision: row.precision,
        recall: row.recall,
        reads: row.reads,
        hops: row.hops,
        pollution: row.pollution,
      });
    });
  }

  it("keeps the two claims the table exists to support", () => {
    const byName = new Map(summaries.map((summary) => [summary.strategy, summary]));

    // Progressive reads on demand and still answers everything, at less cost.
    expect(byName.get("progressive")?.passed).toBe(11);
    expect(byName.get("progressive")?.tokens ?? 0).toBeLessThan(
      byName.get("all-upfront")?.tokens ?? 0,
    );
    // Similarity alone cannot reach the hidden dependencies.
    expect(byName.get("lexical(top3)")?.passed).toBeLessThan(11);
    // The dense index cuts cost without losing availability.
    expect(byName.get("index-ids")?.tokens ?? 0).toBeLessThan(
      byName.get("progressive")?.tokens ?? 0,
    );
    expect(byName.get("index-ids")?.passed).toBe(11);
  });
});
