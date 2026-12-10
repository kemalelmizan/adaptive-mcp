/**
 * Routing the context policy on model capability.
 *
 * The measured fact this encodes: session retention is worth ~one task to a small model
 * (8B: 9/11 retained vs 8/11 fresh) and costs ~two tasks to a large one (30B: 9/11 retained
 * vs 11/11 fresh). The same policy has opposite signs, so "pick a strategy" is the wrong
 * question — a host should pick per model.
 *
 * There is a third policy, and it is the one that wins on the 8B: when the whole corpus fits
 * the context budget, loading everything is cheaper than retrieving and answers one more
 * hidden task (10/11 at 408 tokens, against 9/11 at 440 for retention — three runs). It is
 * not a win for the capable model (9/11 against 11/11 fresh), so it stays behind the same
 * capability predicate rather than becoming the default.
 *
 * This is deliberately a *thin* seam: three policies, one predicate, one budget, and an
 * explicit profile flag. Guessing capability from a model name would be the kind of
 * heuristic that looks clever and ages badly; a host that knows its model declares it.
 */
import type { Document } from "./corpus.js";
import { renderDocument } from "./representation.js";
import { estimateTokens, type Strategy } from "./strategies.js";

/** What the host knows about the model it is about to call. */
export type ModelProfile = "capable" | "limited";

/** How the context is assembled for the model this run. */
export type Policy = "retain" | "fresh" | "everything";

/**
 * The default context budget, in estimated tokens.
 *
 * The harness serves with `-c 8192`, so that is the window a host here would have declared.
 * It is a parameter rather than a constant buried in the predicate: a host with a smaller
 * window should pass its own, and the "load everything" arm disappears when the corpus does
 * not fit.
 */
export const DEFAULT_CONTEXT_BUDGET = 8192;

export interface RoutingOptions {
  /** Estimated tokens the host is willing to place in one prompt. */
  budget?: number;
  /** Corpus size in estimated tokens; computed by `routed` from the corpus it is given. */
  corpusTokens?: number;
}

/**
 * The whole corpus rendered as one prompt, in estimated tokens.
 *
 * Deliberately the same expression `allUpfront` uses, so "the corpus fits" and "what
 * all-upfront costs" cannot drift apart.
 */
export function corpusTokens(corpus: Document[]): number {
  return estimateTokens(corpus.map((doc) => renderDocument(doc, "full")).join("\n\n"));
}

/**
 * Which context policy this profile gets.
 *
 * `limited` loads everything when the corpus fits its budget: there is no retrieval problem
 * left to solve, and the measurement says a small model answers more of it correctly.
 * Otherwise it retains the working set, which reads less and keeps earlier documents
 * around. `capable` starts fresh: it reads more per task but is not distracted by what it
 * read before, and loading everything measurably costs it tasks.
 *
 * With no `corpusTokens`, a limited profile keeps the conservative retention policy — the
 * caller has not said the corpus fits, so the seam cannot assume it does.
 */
export function policyFor(profile: ModelProfile, options: RoutingOptions = {}): Policy {
  if (profile === "capable") return "fresh";
  const budget = options.budget ?? DEFAULT_CONTEXT_BUDGET;
  if (options.corpusTokens !== undefined && options.corpusTokens <= budget) return "everything";
  return "retain";
}

/**
 * Read the context budget from the flags, then the environment; `DEFAULT_CONTEXT_BUDGET`
 * when neither is given.
 *
 * A malformed value is an error rather than a silent fallback: a host that meant to declare
 * a small window and typed `--context-budget 200k` would otherwise run with 8192 and get the
 * "load everything" arm it was trying to avoid.
 */
export function budgetFromEnv(argv: string[], env: NodeJS.ProcessEnv = process.env): number {
  const at = argv.indexOf("--context-budget");
  if (at >= 0) {
    const value = argv[at + 1];
    if (value === undefined) throw new Error("--context-budget expects a value");
    return parseBudget(value, "--context-budget");
  }
  const fromEnv = env.CONTEXT_BENCH_CONTEXT_BUDGET;
  if (fromEnv === undefined) return DEFAULT_CONTEXT_BUDGET;
  return parseBudget(fromEnv, "CONTEXT_BENCH_CONTEXT_BUDGET");
}

function parseBudget(raw: string, source: string): number {
  const budget = Number(raw);
  if (!Number.isInteger(budget) || budget <= 0) {
    throw new Error(`${source} must be a positive integer number of tokens, not "${raw}"`);
  }
  return budget;
}

/** Read the profile from the flags; `capable` is the default because it is the safe one. */
export function profileFromEnv(argv: string[], env: NodeJS.ProcessEnv = process.env): ModelProfile {
  const at = argv.indexOf("--model-profile");
  const raw = at >= 0 ? argv[at + 1] : env.CONTEXT_BENCH_MODEL_PROFILE;
  if (raw === undefined) return "capable";
  if (raw !== "capable" && raw !== "limited") {
    throw new Error(`unknown model profile "${raw}"; expected capable or limited`);
  }
  return raw;
}

/** The strategy the profile selects, relabelled so the table says which arm it took. */
export function routed(
  profile: ModelProfile,
  arms: { retain: Strategy; fresh: Strategy; everything: Strategy },
  options: RoutingOptions = {},
): Strategy {
  const budget = options.budget ?? DEFAULT_CONTEXT_BUDGET;
  return (task, corpus) => {
    const policy = policyFor(profile, { corpusTokens: corpusTokens(corpus), budget });
    const chosen =
      policy === "everything" ? arms.everything : policy === "retain" ? arms.retain : arms.fresh;
    return { ...chosen(task, corpus), strategy: "routed" };
  };
}
