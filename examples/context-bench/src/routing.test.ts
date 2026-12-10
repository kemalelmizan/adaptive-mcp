import { describe, it, expect } from "vitest";

import { MemoryStore } from "@adaptivemcp/memory";

import { adaptive, seedEdges } from "./adaptive.js";
import { CORPUS } from "./corpus.js";
import { allUpfront, progressive, type Strategy } from "./strategies.js";
import {
  DEFAULT_CONTEXT_BUDGET,
  budgetFromEnv,
  corpusTokens,
  policyFor,
  profileFromEnv,
  routed,
} from "./routing.js";
import { TASKS } from "./tasks.js";

function arms(): {
  memory: MemoryStore;
  retain: Strategy;
  fresh: Strategy;
  everything: Strategy;
} {
  const memory = new MemoryStore({ path: ":memory:" });
  seedEdges(memory, CORPUS);
  return {
    memory,
    retain: adaptive(memory, { name: "retain", session: true }),
    fresh: progressive(),
    everything: allUpfront,
  };
}

/** One pass over the pack, as the table would run it. */
function pass(strategy: Strategy) {
  return TASKS.map((task) => strategy(task, CORPUS));
}

describe("routing on model capability", () => {
  it("loads everything for a limited model when the corpus fits, and retains when it does not", () => {
    // The measurement this encodes: retention is worth a task to the 8B and costs two to
    // the 30B; and a corpus that fits the budget answers one more hidden task than
    // retention does on the 8B, for fewer tokens. So capability picks the policy, and the
    // budget bounds it.
    const fits = corpusTokens(CORPUS);
    expect(policyFor("capable", { corpusTokens: fits })).toBe("fresh");
    expect(policyFor("limited", { corpusTokens: fits })).toBe("everything");
    expect(policyFor("limited", { corpusTokens: fits, budget: fits - 1 })).toBe("retain");
    // Nothing said the corpus fits, so the conservative policy stands.
    expect(policyFor("limited")).toBe("retain");
  });

  it("counts a corpus the way the all-upfront arm charges it", () => {
    // If these disagreed, "the corpus fits" would be measured in one unit and the arm's
    // cost in another, and the budget boundary would be silently wrong.
    expect(corpusTokens(CORPUS)).toBe(allUpfront(TASKS[0]!, CORPUS).tokens);
  });

  it("reads the budget from the flag, then the environment, and rejects nonsense", () => {
    // The README says a host with a smaller window "passes its own", so it has to be
    // passable — and a malformed value must fail loudly rather than silently running with
    // the default window the host was trying to avoid.
    expect(budgetFromEnv([], {})).toBe(DEFAULT_CONTEXT_BUDGET);
    expect(budgetFromEnv([], { CONTEXT_BENCH_CONTEXT_BUDGET: "512" })).toBe(512);
    expect(
      budgetFromEnv(["--context-budget", "256"], { CONTEXT_BENCH_CONTEXT_BUDGET: "512" }),
    ).toBe(256);

    expect(() => budgetFromEnv(["--context-budget"], {})).toThrow(/expects a value/);
    for (const bad of ["0", "-1", "12.5", "abc", "200k"]) {
      expect(() => budgetFromEnv(["--context-budget", bad], {}), bad).toThrow(
        /positive integer number of tokens/,
      );
    }
    expect(() => budgetFromEnv([], { CONTEXT_BENCH_CONTEXT_BUDGET: "nope" })).toThrow(
      /positive integer number of tokens/,
    );
  });

  it("takes the retention arm when a declared budget is smaller than the corpus", () => {
    // The boundary is inclusive: the corpus exactly at the budget fits; one token short
    // does not, and the routed row must then behave like retention, not like all-upfront.
    const fits = corpusTokens(CORPUS);
    expect(policyFor("limited", { corpusTokens: fits, budget: fits })).toBe("everything");
    expect(policyFor("limited", { corpusTokens: fits, budget: fits - 1 })).toBe("retain");

    const reference = arms();
    const expected = pass(reference.retain);
    reference.memory.close();

    const subject = arms();
    const actual = pass(routed("limited", subject, { budget: fits - 1 }));
    subject.memory.close();

    expect(actual.map((r) => r.loaded)).toEqual(expected.map((r) => r.loaded));
    expect(actual.map((r) => r.tokens)).toEqual(expected.map((r) => r.tokens));
    // And it is a real fallback: loading everything would have loaded every document.
    expect(actual[0]?.loaded).not.toEqual(CORPUS.map((doc) => doc.id));
  });

  it("defaults to capable, and rejects anything else", () => {
    expect(profileFromEnv([], {})).toBe("capable");
    expect(profileFromEnv([], { CONTEXT_BENCH_MODEL_PROFILE: "limited" })).toBe("limited");
    expect(profileFromEnv(["--model-profile", "limited"], {})).toBe("limited");
    expect(() => profileFromEnv(["--model-profile", "tiny"], {})).toThrow(/capable or limited/);
  });

  it("labels the row 'routed' whichever arm it took", () => {
    const { memory, retain, fresh, everything } = arms();

    for (const profile of ["capable", "limited"] as const) {
      expect(routed(profile, { retain, fresh, everything })(TASKS[0]!, CORPUS).strategy).toBe(
        "routed",
      );
    }
    memory.close();
  });

  it("behaves like the arm the profile and the budget select", () => {
    const cases = [
      { profile: "capable", pick: (a: ReturnType<typeof arms>) => a.fresh, budget: undefined },
      { profile: "limited", pick: (a: ReturnType<typeof arms>) => a.everything, budget: undefined },
      // One token below the corpus size is the boundary that must fall back to retention.
      {
        profile: "limited",
        pick: (a: ReturnType<typeof arms>) => a.retain,
        budget: corpusTokens(CORPUS) - 1,
      },
    ] as const;

    for (const { profile, pick, budget } of cases) {
      // Two independent arm sets: the routed run must not inherit the reference's state.
      const reference = arms();
      const expected = pass(pick(reference));
      reference.memory.close();

      const subject = arms();
      const actual = pass(routed(profile, subject, { budget }));
      subject.memory.close();

      const label = `${profile}/budget=${budget ?? "default"}`;
      expect(
        actual.map((r) => r.loaded),
        label,
      ).toEqual(expected.map((r) => r.loaded));
      expect(
        actual.map((r) => r.tokens),
        label,
      ).toEqual(expected.map((r) => r.tokens));
    }
  });

  it("trades tokens for reads, which is what the models turn into pass counts", () => {
    // A guard on the argument, not on the routing code: on this pack no fixed policy wins
    // everywhere, so the seam is a real decision. Retention carries more context and
    // reads less; loading everything carries less than retention here and reads nothing.
    const { memory, retain, fresh, everything } = arms();
    const retained = pass(retain);
    const freshRun = pass(fresh);
    const everythingRun = pass(everything);
    memory.close();

    const tokens = (rows: ReturnType<typeof pass>) => rows.reduce((sum, r) => sum + r.tokens, 0);
    const reads = (rows: ReturnType<typeof pass>) => rows.reduce((sum, r) => sum + r.reads, 0);

    expect(tokens(retained)).toBeGreaterThan(tokens(freshRun));
    expect(reads(retained)).toBeLessThan(reads(freshRun));
    expect(reads(everythingRun)).toBe(0);
    expect(tokens(everythingRun)).toBeLessThan(tokens(retained));
  });
});
