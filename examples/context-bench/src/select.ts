/**
 * Choosing which strategies a live run measures.
 *
 * The live half asks a real model every task, so the full set is 77 calls. A host that
 * is deciding one shape — "is the bare-id index worth it for my model?" — should be able
 * to measure that shape alone, and the opt-in the tables recommend is exactly that: run
 * the variant you are considering against the one you run today.
 *
 * A name that matches nothing is an error, not an empty table: a typo would otherwise
 * look like a strategy with no results.
 */

/**
 * Every live row's name, in the order the tables print them.
 *
 * Validated at startup rather than only in the live branch: a typo must fail the same way with or
 * without `--model`, not silently change nothing because the live half never ran.
 */
export const LIVE_STRATEGY_NAMES = [
  "all-upfront",
  "lexical(top3)",
  "progressive",
  "compiled",
  "index-ids",
  "adaptive-warm",
  "routed",
] as const;

/** Throw when a requested name is not one of `LIVE_STRATEGY_NAMES`. */
export function validateStrategyNames(requested: string[] | undefined): void {
  if (requested === undefined) return;
  const known: readonly string[] = LIVE_STRATEGY_NAMES;
  for (const name of requested) {
    if (!known.includes(name)) {
      throw new Error(`unknown strategy "${name}"; available: ${known.join(", ")}`);
    }
  }
}

/** Guard the live list against drifting from `LIVE_STRATEGY_NAMES` (both are edited by hand). */
export function assertStrategyNames(available: Array<{ name: string }>): void {
  const names = available.map((entry) => entry.name);
  const expected: readonly string[] = LIVE_STRATEGY_NAMES;
  if (names.join(",") !== expected.join(",")) {
    throw new Error(`live strategies ${names.join(",")} do not match ${expected.join(",")}`);
  }
}

/**
 * The `--strategy` values, or `undefined` when the flag is absent (measure everything).
 * Repeatable and comma-separated (`--strategy progressive,index-ids`).
 */
export function parseStrategyFlag(argv: string[]): string[] | undefined {
  const names: string[] = [];
  let seen = false;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== "--strategy") continue;
    seen = true;
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new Error("--strategy needs a name (comma-separated for more than one)");
    }
    for (const name of value.split(",")) {
      const trimmed = name.trim();
      if (!trimmed) throw new Error("--strategy has an empty name");
      if (!names.includes(trimmed)) names.push(trimmed);
    }
    i += 1;
  }
  return seen ? names : undefined;
}

/** The available entries the requested names select, in the caller's order. */
export function pickStrategies<T extends { name: string }>(
  available: T[],
  requested: string[] | undefined,
): T[] {
  if (requested === undefined) return available;
  const byName = new Map(available.map((entry) => [entry.name, entry]));
  return requested.map((name) => {
    const entry = byName.get(name);
    if (!entry) {
      const known = [...byName.keys()].join(", ");
      throw new Error(`unknown strategy "${name}"; available: ${known}`);
    }
    return entry;
  });
}
