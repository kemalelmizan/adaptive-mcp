/**
 * `dependencyWaves` — the publish-order invariant. A dependent published before its
 * dependency leaves `latest` pointing at a version nobody can install, so the ordering is
 * asserted directly instead of relying on the real graph happening to be a chain.
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { dependencyWaves } from "./release-waves.ts";
import { PUBLISHABLE_PACKAGES, readPackageJson } from "./workspace.ts";

const graph =
  (edges: Record<string, string[]>) =>
  (pkg: string): string[] =>
    edges[pkg] ?? [];

const sorted = (waves: string[][]) => waves.map((wave) => [...wave].sort());

describe("dependency waves", () => {
  it("publishes a chain dependency-first", () => {
    // a depends on b depends on c.
    expect(dependencyWaves(["a", "b", "c"], graph({ a: ["b"], b: ["c"] }))).toEqual([
      ["c"],
      ["b"],
      ["a"],
    ]);
  });

  it("puts independent dependents in the same wave as each other", () => {
    // a → b, a → c, both b and c → d.
    const waves = dependencyWaves(
      ["a", "b", "c", "d"],
      graph({ a: ["b", "c"], b: ["d"], c: ["d"] }),
    );
    expect(sorted(waves)).toEqual([["d"], ["b", "c"], ["a"]]);
  });

  it("publishes unrelated packages together in one wave", () => {
    expect(sorted(dependencyWaves(["a", "b", "c"], graph({})))).toEqual([["a", "b", "c"]]);
  });

  it("ignores a dependency that is not part of the publish set", () => {
    // An external (or private) dependency is already installable; it must not block.
    expect(sorted(dependencyWaves(["a", "b"], graph({ a: ["external"] })))).toEqual([["a", "b"]]);
  });

  it("returns a cycle as one wave instead of looping forever", () => {
    const waves = dependencyWaves(["a", "b"], graph({ a: ["b"], b: ["a"] }));
    expect(sorted(waves)).toEqual([["a", "b"]]);
  });

  it("orders the real publishable graph dependency-first", () => {
    const publishable = PUBLISHABLE_PACKAGES as readonly string[];
    const depsOf = (pkg: string): string[] => {
      const dir = join("packages", pkg.replace("@adaptivemcp/", ""));
      return Object.keys(readPackageJson(dir).dependencies ?? {}).filter((dep) =>
        publishable.includes(dep),
      );
    };
    const waves = dependencyWaves(publishable, depsOf);
    const waveOf = new Map(
      waves.flatMap((wave, index) => wave.map((pkg) => [pkg, index] as const)),
    );

    expect([...waveOf.keys()].sort()).toEqual([...publishable].sort());
    for (const pkg of publishable) {
      for (const dep of depsOf(pkg)) {
        expect(waveOf.get(dep), `${dep} must publish before ${pkg}`).toBeLessThan(waveOf.get(pkg)!);
      }
    }
  });
});
