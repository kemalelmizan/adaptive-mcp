/**
 * Publish ordering, as values.
 *
 * The registry resolves a dependent's `latest` against its dependencies, so publishing a
 * dependent before its dependency leaves a window where the dependent points at a version
 * that cannot be installed yet. `scripts/release.ts` therefore publishes in *dependency
 * waves*: every package in wave N depends only on packages in waves < N, and a wave is
 * published in parallel. That invariant was inline in the script and only ever asserted by
 * the real dependency graph happening to be acyclic.
 */

/**
 * Group packages into dependency waves: dependencies first, then their dependents.
 *
 * `internalDeps` returns the package's dependencies *within the project*; anything else is
 * already installable from the registry and never blocks a wave. A cycle cannot be ordered,
 * so it is returned as one final wave rather than looping — the publish step then fails
 * loudly per package instead of the release script hanging.
 */
export function dependencyWaves(
  packages: readonly string[],
  internalDeps: (pkg: string) => readonly string[],
): string[][] {
  const deps = new Map<string, readonly string[]>(packages.map((pkg) => [pkg, internalDeps(pkg)]));
  const remaining = new Set<string>(packages);
  const done = new Set<string>();
  const waves: string[][] = [];
  while (remaining.size > 0) {
    const wave = [...remaining].filter((pkg) =>
      (deps.get(pkg) ?? []).every((dep) => done.has(dep) || !remaining.has(dep)),
    );
    if (wave.length === 0) {
      // Cycle: keep it visible in one wave instead of spinning forever.
      waves.push([...remaining]);
      break;
    }
    for (const pkg of wave) {
      remaining.delete(pkg);
      done.add(pkg);
    }
    waves.push(wave);
  }
  return waves;
}
