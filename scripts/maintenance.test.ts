/**
 * `scripts/maintenance.ts` is documented by its own header and `scripts/README.md`:
 * `check` runs "docs + deps + build + lint + test (gate)". It runs those by calling into the
 * same functions, so a dropped gate is invisible — the remaining checks still pass.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = readFileSync(fileURLToPath(new URL("./maintenance.ts", import.meta.url)), "utf8");

/** One function body, between `function name()` and the closing brace at column 0. */
function block(name: string): string {
  const start = SCRIPT.indexOf(`function ${name}()`);
  expect(start, `maintenance.ts must define ${name}()`).toBeGreaterThanOrEqual(0);
  return SCRIPT.slice(start, SCRIPT.indexOf("\n}", start));
}

describe("scripts/maintenance.ts", () => {
  it("runs the documented gate sequence, in order", () => {
    const check = block("runChecks");

    const steps = [
      "checkDocs();",
      "checkDeps();",
      '"run", "build"', // the publishable-package build
      'pnpm(["lint"])',
      'pnpm(["test"])',
    ];
    const positions = steps.map((step) => {
      const at = check.indexOf(step);
      expect(at, `runChecks() must run ${step}`).toBeGreaterThanOrEqual(0);
      return at;
    });

    // Cheap guards first, then build, then lint, then tests — the order the header implies.
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("closes with a summary that names what it ran", () => {
    const check = block("runChecks");
    expect(check).toContain("maintenance check: docs + deps + build + lint + test passed.");
  });
});
