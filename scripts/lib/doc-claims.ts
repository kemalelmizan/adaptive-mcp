/**
 * The decisions inside `scripts/check-docs.ts`, as values.
 *
 * The docs check is the only guard against a ROADMAP/README drifting from the code, and it
 * ran only against the real repository — so its rules were "tested" by the docs of the day
 * happening to be consistent. Two of them encode failures that already shipped: a status
 * marker claiming a capability the code no longer has, and a published package depending on
 * an unpublished one (npm then has nothing to resolve). Both are pure functions of text and
 * manifests, so they live here and are pinned directly.
 */

/** Minimum ROADMAP status for a documented capability: ✅ "done" or 🟡 "partial". */
export type MinStatus = "done" | "partial";

/** One documented capability, and the code probe that proves it exists. */
export interface DocClaim {
  /** ROADMAP item id, e.g. "6a". */
  id: string;
  /** Human-readable capability, for the failure message. */
  capability: string;
  /** Repo-relative file containing the probe. */
  file: string;
  /** Pattern that, when matched, proves the capability is implemented. */
  pattern: RegExp;
  /** Minimum status the ROADMAP row must carry when the probe matches. */
  minStatus: MinStatus;
}

/** The minimum a manifest needs for the publishable-closure rule. */
export interface ManifestedPackage {
  name: string;
  dir: string;
  dependencies?: Record<string, string>;
}

/**
 * The ROADMAP row for an item id, if any.
 *
 * Tolerate whitespace padding inside the id cell: Prettier's canonical markdown table format
 * right-pads cells (`| 6a  |`), and an exact `| 6a |` match silently broke on any `pnpm
 * format` pass.
 */
export function roadmapRow(roadmap: string, id: string): string | undefined {
  const cell = new RegExp(`^\\|\\s*${id}\\s*\\|`);
  return roadmap.split("\n").find((line) => cell.test(line));
}

/** The status a row carries; ✅ wins over 🟡 when a row mentions both. */
export function statusLevel(row: string): "done" | "partial" | "none" {
  if (row.includes("✅")) return "done";
  if (row.includes("🟡")) return "partial";
  return "none";
}

/**
 * Every disagreement between a claim's code probe and its ROADMAP row.
 *
 * Three failure modes, all of which have occurred:
 * - implemented in code but the row has no marker (the plan understates the code);
 * - a marker on a row whose probe no longer matches (the plan overstates the code);
 * - a `done` claim that is only marked 🟡.
 *
 * A missing row is its own failure: there is nothing to compare against.
 */
export function claimFailures(
  claims: readonly DocClaim[],
  roadmap: string,
  read: (relPath: string) => string,
): string[] {
  const failures: string[] = [];
  for (const claim of claims) {
    const implemented = claim.pattern.test(read(claim.file));
    const row = roadmapRow(roadmap, claim.id);
    if (!row) {
      failures.push(`claim ${claim.id}: no ROADMAP row to compare against`);
      continue;
    }
    const level = statusLevel(row);
    if (implemented && level === "none") {
      failures.push(
        `claim ${claim.id} (${claim.capability}) is implemented in ${claim.file} ` +
          `but its ROADMAP row has no status marker (✅/🟡)`,
      );
    }
    if (!implemented && level !== "none") {
      failures.push(
        `claim ${claim.id} ROADMAP row claims "${level}" but no probe matched in ${claim.file}`,
      );
    }
    if (implemented && claim.minStatus === "done" && level === "partial") {
      failures.push(
        `claim ${claim.id} (${claim.capability}) is declared done but the ROADMAP row is only partial`,
      );
    }
  }
  return failures;
}

/**
 * Publishable packages that depend on an unpublished `@adaptivemcp/*` package.
 *
 * npm resolves `dependencies` at install time: a published package pointing at an
 * unpublished one is uninstallable for every consumer, and no test in this repo would notice
 * because `workspace:`/`link:` resolves locally. This shipped broken once (`routing` and
 * `evaluation` both depended on a non-publishable `graph-analysis`).
 */
export function publishClosureFailures(
  packages: readonly ManifestedPackage[],
  publishable: readonly string[],
): string[] {
  const published = new Set(publishable);
  const failures: string[] = [];
  for (const pkg of packages) {
    if (!published.has(pkg.name)) continue;
    const deps = Object.keys(pkg.dependencies ?? {}).filter((dep) =>
      dep.startsWith("@adaptivemcp/"),
    );
    for (const dep of deps) {
      if (!published.has(dep)) {
        failures.push(
          `publishable package ${pkg.name} depends on unpublished ${dep}; ` +
            `add it to PUBLISHABLE_PACKAGES or drop the dependency`,
        );
      }
    }
  }
  return failures;
}

/** A citation prefix that deliberately names paths this repository does not have. */
export interface CitationIgnore {
  /** Repo-relative prefix, e.g. `packages/sdk/`. */
  prefix: string;
  /** Why the paths are exempt, for the human reading the allowlist. */
  reason: string;
}

/** One markdown document the citation rule scans. */
export interface CitedDocument {
  /** How failures name the document (its repo-relative path). */
  label: string;
  text: string;
}

/** Backticked in-repo paths: the only citations whose existence is a claim about this repo. */
export const CITATION_PATTERN = /`((?:packages|examples|docs|scripts|apps)\/[\w./-]+)`/g;

/**
 * Backticked in-repo paths in the prose must exist, and an exemption must still be needed.
 *
 * Prose citations decay silently when a file is renamed or a planned path is written as if it
 * were real (`examples/src/scenarios/conformance.js` never existed). An exemption rots the
 * same way in both directions: one that matches nothing is dead weight in the allowlist, and
 * one whose paths all exist no longer exempts anything — the existence check would pass
 * without it. Both are failures, so an allowlist can only shrink as the repo grows.
 */
export function citationFailures(
  docs: readonly CitedDocument[],
  ignoresByLabel: Readonly<Record<string, readonly CitationIgnore[]>>,
  exists: (path: string) => boolean,
  pattern: RegExp = CITATION_PATTERN,
): string[] {
  const failures: string[] = [];
  for (const doc of docs) {
    const ignores = ignoresByLabel[doc.label] ?? [];
    /** Prefixes some citation matched. */
    const matched = new Set<string>();
    /** Prefixes that actually carried a missing path — the reason the exemption exists. */
    const needed = new Set<string>();
    const missing: string[] = [];
    for (const match of doc.text.matchAll(pattern)) {
      const raw = match[1];
      if (raw === undefined) continue;
      // Sentences cite `path`, `path.` and `path/`; only the path itself is checked.
      const path = raw.replace(/[.,;:]+$/, "").replace(/\/$/, "");
      const override = ignores.find((entry) => raw.startsWith(entry.prefix));
      if (override) {
        matched.add(override.prefix);
        if (!exists(path)) needed.add(override.prefix);
        continue;
      }
      if (!exists(path)) missing.push(raw);
    }
    for (const path of missing) {
      failures.push(`${doc.label} cites \`${path}\`, which does not exist`);
    }
    for (const ignore of ignores) {
      if (!matched.has(ignore.prefix)) {
        failures.push(
          `${doc.label} exemption for \`${ignore.prefix}*\` matches nothing; remove it`,
        );
      } else if (!needed.has(ignore.prefix)) {
        failures.push(
          `${doc.label} exemption for \`${ignore.prefix}*\` is no longer needed — ` +
            `every cited path exists; remove it`,
        );
      }
    }
  }
  return failures;
}

/**
 * A sentence the prose should no longer contain once a capability ships.
 *
 * The status table has probes; the paragraphs under it did not, which is how item 6f ended
 * up marked "✅ done" above a body still saying "does not yet emit". These guards are
 * deliberately ugly regexes over exact stale sentences: a broad rule would fail on history
 * worth keeping.
 */
export interface ProseGuard {
  capability: string;
  /** File whose presence/content proves the capability. */
  probeFile: string;
  probe: RegExp;
  /** Sentence that must be gone once `probe` matches. */
  forbidden: RegExp;
}

/** Filesystem access the prose rule needs, injected so tests can fabricate a checkout. */
export interface GuardFiles {
  /** Whether the path is in *this* checkout — a probe file may live in a sibling repo. */
  exists(path: string): boolean;
  /** The file's text (unused when absent). */
  read(path: string): string;
}

/**
 * Stale sentences left behind by a capability that has since shipped.
 *
 * A guard only speaks when both halves are true: the probe file is in this checkout and its
 * content matches. A missing probe file means the capability is not here (the sibling
 * `agent` repo on a clean checkout), so the prose cannot be contradicted — an absent file
 * must not be read as an empty one that fails or passes by accident.
 */
export function proseClaimFailures(
  guards: readonly ProseGuard[],
  proseLabel: string,
  prose: string,
  files: GuardFiles,
): string[] {
  const failures: string[] = [];
  for (const guard of guards) {
    if (!files.exists(guard.probeFile)) continue;
    if (!guard.probe.test(files.read(guard.probeFile))) continue;
    if (guard.forbidden.test(prose)) {
      failures.push(
        `${proseLabel} still says "${guard.forbidden.source}" while ` +
          `${guard.probeFile} shows ${guard.capability}; update the prose`,
      );
    }
  }
  return failures;
}

/** The manifest subset the version rule needs. */
export interface DependencyManifest {
  dependencies?: Record<string, string>;
}

/**
 * The SDK range quoted in `docs/sdk-tiers.md` must be the one the wrapper depends on.
 *
 * The package name was wrong here once; the version drifts the same way after a dependency
 * bump (the doc said `^1.30.1` while the manifest had moved). A caret range is a claim about
 * the code, so it is read from the manifest rather than maintained by hand — and a document
 * that quotes nothing, or a wrapper that no longer depends on the SDK, makes no claim to
 * disagree with.
 */
export function quotedVersionFailures(
  docLabel: string,
  docText: string,
  manifestLabel: string,
  manifest: DependencyManifest,
  dependency = "@modelcontextprotocol/sdk",
): string[] {
  const actual = manifest.dependencies?.[dependency];
  if (!actual) return [];
  const quoted = [...docText.matchAll(/`(\^\d+\.\d+\.\d+)`/g)]
    .map((match) => match[1])
    .filter((range): range is string => range !== undefined);
  const failures: string[] = [];
  for (const range of quoted) {
    if (range !== actual) {
      failures.push(
        `${docLabel} quotes the SDK range ${range}, but ${manifestLabel} depends on ${actual}`,
      );
    }
  }
  return failures;
}

/** A package directory and the name its `package.json` declares. */
export interface PackageEntry {
  name: string;
  dir: string;
}

/**
 * Every package on disk must be accounted for: published, or explicitly exempted with a
 * reason. An unlisted package is invisible to consumers and to `pnpm docs` — it is on disk
 * but in neither story, which is how a new package can sit here unbuilt for a release.
 */
export function packageInventoryFailures(
  packages: readonly PackageEntry[],
  publishable: readonly string[],
  unpublished: Readonly<Record<string, string>>,
): string[] {
  const failures: string[] = [];
  for (const pkg of packages) {
    if (!publishable.includes(pkg.name) && !(pkg.name in unpublished)) {
      failures.push(
        `package ${pkg.name} (${pkg.dir}) is neither in PUBLISHABLE_PACKAGES nor the ` +
          `UNPUBLISHED_PACKAGES allowlist in scripts/check-docs.ts`,
      );
    }
  }
  return failures;
}

/** The marker pair around the generated published-package table. */
const PUBLISHED_TABLE = {
  start: "<!-- packages:published:start -->",
  end: "<!-- packages:published:end -->",
};

/**
 * The generated table between the markers must list exactly the publishable set.
 *
 * Only the marked block is scanned: the README names packages in prose too, and those
 * mentions are not the table's claim. A missing marker means the table cannot be checked at
 * all, which is its own failure (`pnpm docs` owns the region).
 */
export function readmeTableFailures(
  readme: string,
  publishable: readonly string[],
  label = "README.md",
): string[] {
  const start = readme.indexOf(PUBLISHED_TABLE.start);
  const end = readme.indexOf(PUBLISHED_TABLE.end);
  if (start === -1 || end === -1) {
    return [`${label} is missing the packages:published markers`];
  }
  const block = readme.slice(start, end);
  const listed = new Set(
    [...block.matchAll(/`(@adaptivemcp\/[a-z0-9-]+)`/g)]
      .map((match) => match[1])
      .filter((name): name is string => name !== undefined),
  );
  const expected = new Set(publishable);
  const failures: string[] = [];
  for (const name of expected) {
    if (!listed.has(name))
      failures.push(`${label} published table is missing ${name} (run \`pnpm docs\`)`);
  }
  for (const name of listed) {
    if (!expected.has(name)) {
      failures.push(
        `${label} published table lists ${name}, which is not in PUBLISHABLE_PACKAGES ` +
          `(run \`pnpm docs\`)`,
      );
    }
  }
  return failures;
}

/**
 * The ROADMAP must mention every package and keep one row per tracked item id.
 *
 * Items are the plan's commitments: a row that disappears takes its status marker with it,
 * and the status-claim check then has nothing to compare against. Package mentions are the
 * weaker half — a package absent from the roadmap is either new (add it) or dead (remove it).
 */
export function roadmapInventoryFailures(
  roadmap: string,
  packages: readonly PackageEntry[],
  itemIds: readonly string[],
  label = "docs/ROADMAP.md",
): string[] {
  if (!roadmap) return [`${label} is missing`];
  const failures: string[] = [];
  for (const pkg of packages) {
    if (!roadmap.includes(pkg.name)) failures.push(`${label} does not mention ${pkg.name}`);
  }
  for (const id of itemIds) {
    if (!roadmapRow(roadmap, id)) failures.push(`${label} is missing item row ${id}`);
  }
  return failures;
}

/**
 * The release runbook and the release workflow must describe the same thing.
 *
 * `docs/RELEASE.md` Flow C claims what the workflow does: which tag shapes start it, that it
 * publishes with `release.ts --no-version`, and that its registry wait has a raised ceiling.
 * Those are claims about a file nothing checked — narrowing the trigger to `v*` would have
 * left the runbook telling you to push `mcp-binary-v0.2.2` into a workflow that ignores it.
 */
export function releaseWorkflowFailures(workflow: string, docs: string): string[] {
  const failures: string[] = [];
  const require = (haystack: string, needle: string, claim: string): void => {
    if (!haystack.includes(needle)) failures.push(`${claim} no longer mentions \`${needle}\``);
  };

  // The workflow is what runs; the runbook is what tells you to run it.
  require(workflow, 'tags: ["v*", "*-v*"]', "the release workflow trigger");
  require(workflow, "scripts/release.ts --no-version", "the release workflow publish step");
  require(workflow, "RELEASE_REGISTRY_TIMEOUT_MS", "the release workflow registry wait");
  require(docs, "*-v*", "docs/RELEASE.md Flow C");
  require(docs, "release.ts --no-version", "docs/RELEASE.md Flow C");
  require(docs, "RELEASE_REGISTRY_TIMEOUT_MS", "docs/RELEASE.md Flow C");
  return failures;
}
