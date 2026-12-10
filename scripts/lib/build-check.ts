/**
 * The decision behind `scripts/build.ts --check`: did *the build* dirty the tree?
 *
 * The script's header says `--check` is "used by `pnpm ci` to catch missing rebuilds". Run
 * naively — "fail if the tree is dirty after building" — it also fails on any edit a
 * developer has open, which makes it unusable outside a pristine checkout. What the message
 * actually promises is narrower: files the build changed, i.e. committed `dist/` output that
 * was not regenerated.
 *
 * Comparing the dirty set before and after the build is that rule, and it is a value, so it
 * can be checked without building anything.
 */

/** The files that became dirty *because of* the build. */
export function buildOutputDrift(before: readonly string[], after: readonly string[]): string[] {
  const already = new Set(before);
  return after.filter((file) => !already.has(file)).sort();
}
