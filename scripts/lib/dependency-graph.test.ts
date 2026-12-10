/**
 * `scripts/check-deps.ts` proves the workspace dependency graph in both directions: no
 * undeclared imports, and no unused `@adaptivemcp/*` declarations. It ran only against the
 * real workspace, so both rules were asserted by the repo happening to be correct.
 *
 * These use a fabricated manifest and sources; the script itself now just reads files and
 * calls `dependencyProblems`.
 */
import { describe, expect, it } from "vitest";

import {
  dependencyProblems,
  importedPackages,
  isIgnorable,
  packageOf,
  stripComments,
} from "./dependency-graph.ts";

const manifest = (dependencies: Record<string, string> = {}, dev = {}) => ({
  name: "@adaptivemcp/fixture",
  dependencies,
  devDependencies: dev,
});

describe("the dependency-graph rule", () => {
  it("reports an import that is not declared", () => {
    const problems = dependencyProblems(manifest(), [
      'import { Store } from "@adaptivemcp/memory";',
    ]);

    expect(problems).toHaveLength(1);
    expect(problems[0]?.pkg).toBe("@adaptivemcp/fixture");
    expect(problems[0]?.message).toContain('imports "@adaptivemcp/memory" but does not declare it');
  });

  it("accepts a dependency that is declared and imported", () => {
    expect(
      dependencyProblems(manifest({ "@adaptivemcp/memory": "^0.7.0" }), [
        'import { MemoryStore } from "@adaptivemcp/memory";',
      ]),
    ).toEqual([]);
  });

  it("reports a declared internal dependency nobody imports", () => {
    const problems = dependencyProblems(manifest({ "@adaptivemcp/memory": "^0.7.0" }), [
      'import { x } from "some-external";',
    ]);

    // The external import is undeclared too, so both rules fire — filter to the one here.
    const unused = problems.filter((problem) => problem.message.includes("never imports it"));
    expect(unused).toHaveLength(1);
    expect(unused[0]?.message).toContain('declares "@adaptivemcp/memory" but never imports it');
  });

  it("exempts devDependencies from the unused rule, since tests may use them", () => {
    // "…or move it to devDependencies if only a test uses it" — that is a valid state.
    expect(
      dependencyProblems(manifest({}, { "@adaptivemcp/memory": "^0.7.0" }), [
        'import { x } from "some-external";',
      ]),
    ).toHaveLength(1); // only the undeclared external import
  });

  it("does not treat prose or comments as imports", () => {
    // A JSDoc block once contained `…from "edge hidden by pagination."` and was reported as
    // an undeclared package.
    const source = [
      "/**",
      ' * Imported with `from "edge hidden by pagination."` in the docs.',
      " */",
      'export const x = 1; // see also from "no-such-package"',
      'const url = "https://example.test";',
    ].join("\n");

    expect(importedPackages([source])).toEqual([]);
    expect(stripComments(source)).toContain('"https://example.test"');
  });

  it("ignores relative, absolute, builtin and URL specifiers", () => {
    for (const specifier of [
      "./local.js",
      "../up.js",
      "/abs.js",
      "node:fs",
      "bun:test",
      "https://cdn.test/x.js",
    ]) {
      expect(isIgnorable(specifier), specifier).toBe(true);
    }
    expect(isIgnorable("some-external")).toBe(false);
    expect(
      importedPackages(['import { readFileSync } from "node:fs";', 'import "./x.js";']),
    ).toEqual([]);
  });

  it("treats a subpath import as the package it belongs to", () => {
    expect(packageOf("@adaptivemcp/spec/types")).toBe("@adaptivemcp/spec");
    expect(packageOf("lodash/fp")).toBe("lodash");
    expect(importedPackages(['import { x } from "@adaptivemcp/spec/types";'])).toEqual([
      "@adaptivemcp/spec",
    ]);
  });
});
