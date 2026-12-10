/**
 * The registry wait, as a seam.
 *
 * The npm registry is eventually consistent: right after a publish, a version can still read
 * as missing. `release.ts` therefore waits before it commits and tags — a tag is a claim about
 * npm, and success from the publish command is not yet a version anyone can install. The loop
 * itself was inline beside live npm calls, so "it keeps checking only what is still missing,
 * and stops at the deadline" was never asserted.
 */
import type { MissingPackage } from "./workspace.ts";

export interface PollOptions {
  /** Give up after this long. Default 60s. */
  timeoutMs?: number;
  /** Pause between checks. Default 3s. */
  intervalMs?: number;
  /** Clock, injectable so the deadline is arithmetic rather than a sleep. */
  now?: () => number;
  /** Sleep, injectable so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Poll `find` until it reports nothing missing, or the deadline passes.
 *
 * Each round asks only about what is still missing: an already-served package must not be
 * re-checked (and the registry is eventually consistent, so asking again is how a package that
 * was in flight gets picked up). Returns whatever is still missing — an empty array means the
 * registry serves everything in scope.
 */
export async function pollUntilServed(
  pkgs: readonly string[],
  find: (pkgs: readonly string[]) => Promise<MissingPackage[]>,
  options: PollOptions = {},
): Promise<MissingPackage[]> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const intervalMs = options.intervalMs ?? 3_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const deadline = now() + timeoutMs;

  let missing = await find(pkgs);
  while (missing.length > 0 && now() < deadline) {
    await sleep(intervalMs);
    missing = await find(missing.map((entry) => entry.pkg));
  }
  return missing;
}
