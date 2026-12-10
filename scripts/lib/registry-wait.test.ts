/**
 * `pollUntilServed` — the registry wait behind "publish waits for the registry to serve the
 * version before committing and tagging". The deadline is arithmetic (injected clock), and the
 * check is a stub, so these assert the loop instead of sleeping and calling npm.
 */
import { describe, expect, it } from "vitest";

import { pollUntilServed } from "./registry-wait.ts";
import type { MissingPackage } from "./workspace.ts";

const missing = (...names: string[]): MissingPackage[] =>
  names.map((pkg) => ({ pkg, version: "1.0.0" }));

/** A finder that answers from a list of rounds, recording what it was asked. */
function rounds(...answers: MissingPackage[][]) {
  const calls: string[][] = [];
  let index = 0;
  const find = async (pkgs: readonly string[]): Promise<MissingPackage[]> => {
    calls.push([...pkgs]);
    const answer = answers[Math.min(index, answers.length - 1)] ?? [];
    index += 1;
    return answer;
  };
  return { find, calls };
}

describe("the registry wait", () => {
  it("returns at once when everything is already served", async () => {
    const { find, calls } = rounds([]);
    const slept: number[] = [];

    const result = await pollUntilServed(["a", "b"], find, {
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    expect(result).toEqual([]);
    expect(calls).toEqual([["a", "b"]]);
    expect(slept).toEqual([]);
  });

  it("re-checks only what is still missing, and stops once served", async () => {
    // First round: a and b missing. Second: only a is. Third: served.
    const { find, calls } = rounds(missing("a", "b"), missing("a"), []);
    let clock = 0;
    const slept: number[] = [];

    const result = await pollUntilServed(["a", "b"], find, {
      intervalMs: 50,
      timeoutMs: 10_000,
      now: () => clock,
      // Advance independently of the requested pause: a `sleep(0)` bug must fail the
      // recorded interval, not hang the test.
      sleep: async (ms) => {
        slept.push(ms);
        clock += 50;
      },
    });

    expect(result).toEqual([]);
    expect(calls).toEqual([["a", "b"], ["a", "b"], ["a"]]);
    expect(slept).toEqual([50, 50]);
  });

  it("gives up at the deadline and returns what is still missing", async () => {
    // The registry never catches up: each poll costs the interval, so the loop is bounded.
    const { find, calls } = rounds(missing("a"), missing("a"));
    let clock = 0;

    const result = await pollUntilServed(["a"], find, {
      intervalMs: 1_000,
      timeoutMs: 2_500,
      now: () => clock,
      sleep: async () => {
        clock += 1_000;
      },
    });

    expect(result).toEqual(missing("a"));
    // Checks at 0, 1000, 2000, then 3000 is not < 2500: four checks, three waits.
    expect(calls).toHaveLength(4);
  });

  it("does not wait at all when the timeout is zero", async () => {
    // A zero budget means "check once, do not wait" — the same rule as the profiler's budgets.
    const { find, calls } = rounds(missing("a"));

    const result = await pollUntilServed(["a"], find, { timeoutMs: 0 });

    expect(result).toEqual(missing("a"));
    expect(calls).toEqual([["a"]]);
  });

  it("passes the still-missing package names, not the original scope", async () => {
    // `b` is served during the first round: the second check must not ask about it again.
    const { find, calls } = rounds(missing("a", "c"), []);

    await pollUntilServed(["a", "b", "c"], find, {
      timeoutMs: 10_000,
      now: () => 0,
      sleep: async () => {},
    });

    expect(calls).toEqual([
      ["a", "b", "c"],
      ["a", "c"],
    ]);
  });
});
