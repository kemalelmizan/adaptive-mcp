/**
 * scripts/check-deps.ts — prove the workspace dependency graph, in both
 * directions.
 *
 *   1. **No undeclared imports.** Every bare import in `packages/<p>/src` must be
 *      declared in that package's `dependencies` or `devDependencies`.
 *   2. **No unused declarations.** Every declared `@adaptivemcp/*` dependency must
 *      be imported somewhere in `packages/<p>/src`.
 *
 * **Test files count on purpose.** Excluding them once classified
 * `@adaptivemcp/evaluation`'s six cross-package conformance deps as "unused"
 * (#35) — and the vitest config aliases every `@adaptivemcp/*` to its package
 * `src`, so a *missing* dependency cannot fail there either: silent drift in both
 * directions. This script is the guard for both.
 *
 * Run: `pnpm deps:check` (also part of `pnpm maintenance:check` and `pnpm ci`).
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dependencyProblems, type DependencyProblem } from "./lib/dependency-graph.ts";
import { REPO_ROOT, readPackageJson } from "./lib/workspace.ts";

/** Walk every `.ts` file under a directory (no symlink chasing). */
function* typescriptFiles(dir: string): Generator<string> {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // no src/ (or unreadable) — nothing to check
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules") continue;
      yield* typescriptFiles(full);
    } else if (entry.name.endsWith(".ts")) {
      yield full;
    }
  }
}

function checkPackage(dir: string): DependencyProblem[] {
  const sources = [...typescriptFiles(join(REPO_ROOT, dir, "src"))].map((file) =>
    readFileSync(file, "utf8"),
  );
  return dependencyProblems(readPackageJson(dir), sources);
}

/**
 * Every workspace package directory, expanded from `pnpm-workspace.yaml`'s
 * `packages:` globs — so a new workspace (`examples/`, `apps/*`) is covered
 * without editing this script. `packages/*` alone missed `examples`, which is
 * where the first undeclared test dependency hid.
 */
function workspaceDirs(): string[] {
  const yaml = readFileSync(join(REPO_ROOT, "pnpm-workspace.yaml"), "utf8");
  const dirs: string[] = [];
  const globs: string[] = [];
  let inPackages = false;
  for (const line of yaml.split("\n")) {
    if (/^packages:/.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const entry = line.match(/^\s+-\s+"([^"]+)"/);
    if (!entry) {
      if (/^\S/.test(line)) break; // left the `packages:` block
      continue;
    }
    globs.push(entry[1] ?? "");
  }
  for (const glob of globs) {
    if (glob.endsWith("/*")) {
      const parent = glob.slice(0, -2);
      let entries;
      try {
        entries = readdirSync(join(REPO_ROOT, parent), { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (
          entry.isDirectory() &&
          existsSync(join(REPO_ROOT, parent, entry.name, "package.json"))
        ) {
          dirs.push(`${parent}/${entry.name}`);
        }
      }
    } else if (existsSync(join(REPO_ROOT, glob, "package.json"))) {
      dirs.push(glob);
    }
  }
  return dirs.sort();
}

function main(): void {
  const dirs = workspaceDirs();
  const problems = dirs.flatMap(checkPackage);
  if (problems.length === 0) {
    console.log(
      `deps check passed: ${dirs.length} workspace packages — no undeclared imports, no unused declarations.`,
    );
    return;
  }
  console.error("[deps] the workspace dependency graph does not match the code:");
  for (const problem of problems) {
    console.error(`  ✗ ${problem.pkg}: ${problem.message}`);
  }
  console.error(`[deps] ${problems.length} problem(s).`);
  process.exit(1);
}

main();
