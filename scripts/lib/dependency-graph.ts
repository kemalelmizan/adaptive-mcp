/**
 * The dependency-graph rule `scripts/check-deps.ts` enforces, as a pure function.
 *
 * Two directions, both documented in that script and in AGENTS.md:
 *
 * 1. **No undeclared imports** — every bare import in a package's source must be declared in
 *    its `dependencies` or `devDependencies`.
 * 2. **No unused declarations** — every declared `@adaptivemcp/*` dependency must be imported
 *    somewhere in the package's source (test files included; excluding them once classified
 *    six real deps as unused, #35).
 *
 * Extracted so the rule can be checked with a fabricated manifest and source instead of by
 * editing the real workspace.
 */

/** `from "x"`, `import("x")`, `require("x")` — enough for this codebase. */
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)"([^\s"]+)"/g;

/**
 * Drop comments before scanning, so prose cannot look like an import. A JSDoc block once
 * contained ``…from "edge hidden by pagination."`` and was reported as an undeclared package.
 * Line comments are only stripped when `//` follows whitespace, so `https://…` inside a
 * string survives.
 */
export function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/(^|\s)\/\/[^\n]*/g, "$1");
}

/** The package a bare specifier resolves to: `@scope/name/sub` → `@scope/name`. */
export function packageOf(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

/** True when a specifier is not a package we should resolve (paths, builtins). */
export function isIgnorable(specifier: string): boolean {
  return (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("bun:") ||
    specifier.includes("://")
  );
}

/** Every external package a set of source files imports, deduplicated and sorted. */
export function importedPackages(sources: readonly string[]): string[] {
  const imported = new Set<string>();
  for (const source of sources) {
    for (const match of stripComments(source).matchAll(SPECIFIER)) {
      const specifier = match[1];
      if (specifier === undefined || isIgnorable(specifier)) continue;
      imported.add(packageOf(specifier));
    }
  }
  return [...imported].sort();
}

/** The manifest fields this rule reads. */
export interface PackageManifest {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

export interface DependencyProblem {
  pkg: string;
  message: string;
}

/**
 * The problems with one package: imports nobody declared, and `@adaptivemcp/*`
 * dependencies nobody imports. Declared devDependencies are exempt from the second rule —
 * a test-only internal dependency is legitimate, which is why the message says to move it.
 */
export function dependencyProblems(
  manifest: PackageManifest,
  sources: readonly string[],
): DependencyProblem[] {
  const declared = new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
  ]);
  const internal = Object.keys(manifest.dependencies ?? {}).filter((dep) =>
    dep.startsWith("@adaptivemcp/"),
  );
  const imported = new Set(importedPackages(sources));

  const problems: DependencyProblem[] = [];
  for (const used of [...imported].sort()) {
    if (!declared.has(used)) {
      problems.push({
        pkg: manifest.name,
        message:
          `imports "${used}" but does not declare it (add it to dependencies/devDependencies, ` +
          "or use a relative import)",
      });
    }
  }
  for (const dep of [...internal].sort()) {
    if (!imported.has(dep)) {
      problems.push({
        pkg: manifest.name,
        message:
          `declares "${dep}" but never imports it (drop it, or move it to devDependencies ` +
          "if only a test uses it)",
      });
    }
  }
  return problems;
}
