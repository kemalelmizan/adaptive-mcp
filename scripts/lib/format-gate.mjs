/**
 * The decisions of the format gate (`scripts/check-format.mjs`), kept importable.
 *
 * The gate exists because the committed tree predates prettier's current output for markdown
 * bullets and long TS argument lists (#49), and no version in the declared range reproduces
 * it, so a repository-wide check cannot pass. The rule it applies instead is stated in the
 * script and in AGENTS.md: a file must be formatted if it is new, or if it was already
 * formatted at the merge base; pre-existing drift is a warning, not a failure.
 *
 * That rule is a pure function of three facts about a file. It lives here so the rule can be
 * tested without a dirty working tree.
 */

/**
 * - `clean`: already formatted, nothing to say;
 * - `grandfathered`: unformatted now *and* at the merge base — not this change's drift;
 * - `violation`: unformatted now, and either new or clean at the base.
 */
export function classifyFormatFile({ formattedNow, existedAtBase, formattedAtBase }) {
  if (formattedNow) return "clean";
  if (existedAtBase && formattedAtBase === false) return "grandfathered";
  return "violation";
}

/**
 * The refs to compare against, in documented order: an explicit `FORMAT_BASE`, then
 * `origin/main`, `main`, and `HEAD~1`. The caller picks the first that exists.
 */
export function baseCandidates(env = process.env) {
  return [env.FORMAT_BASE, "origin/main", "main", "HEAD~1"].filter(Boolean);
}
