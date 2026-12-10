/**
 * `scripts/ci.sh` is the only CI this repository has, so its contents are a documented
 * contract. AGENTS.md says `pnpm ci` runs install, lint, format:check, typecheck,
 * docs:check, deps:check, build, test, coverage, a release dry-run, and the real-server
 * integration tests, and that `--verify` is the only opt-out.
 *
 * A step dropped from the script is otherwise invisible: every remaining gate still passes.
 * These assertions read the script, not the docs, so the sentence above cannot describe a
 * sequence the script no longer performs.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SCRIPT = readFileSync(fileURLToPath(new URL("./ci.sh", import.meta.url)), "utf8");

/** One shell function body, between `name() {` and its closing `}`. */
function block(name: string): string {
  const start = SCRIPT.indexOf(`${name}() {`);
  const end = SCRIPT.indexOf("\n}", start);
  expect(start, `scripts/ci.sh must define ${name}()`).toBeGreaterThanOrEqual(0);
  return SCRIPT.slice(start, end);
}

describe("scripts/ci.sh", () => {
  it("runs every gate AGENTS.md says pnpm ci runs", () => {
    const verify = block("run_verify");

    for (const command of [
      "pnpm install --frozen-lockfile",
      "pnpm lint",
      "pnpm format:check",
      "pnpm typecheck",
      "pnpm docs:check",
      "pnpm deps:check",
      // Builds the publishable packages and fails if the build left committed dist/ dirty.
      "node scripts/build.ts --check",
      "pnpm test",
      "pnpm test:coverage",
      "node scripts/release.ts --dry-run",
    ]) {
      expect(verify, command).toContain(command);
    }
  });

  it("keeps the real-server integration half reachable and on by default", () => {
    const integration = block("run_integration");

    expect(integration).toContain('pnpm -r --filter "./packages/*" run build');
    expect(integration).toContain("pnpm --filter @adaptivemcp/examples run build");
    expect(integration).toContain("pnpm test:integration");

    // `pnpm ci` runs everything; `--verify` is the documented opt-out.
    expect(SCRIPT).toContain('case "${1:-all}" in');
    expect(SCRIPT).toContain("all) run_verify; run_integration ;;");
    expect(SCRIPT).toContain("--verify | verify) run_verify ;;");
  });
});
