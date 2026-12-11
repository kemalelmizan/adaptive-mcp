/**
 * The parts of `scripts/version-release.ts` that are decisions rather than actions.
 *
 * The script itself runs git and npm and exits, so it cannot be imported by a test; before
 * this, the flag parsing, the dirty-tree refusal and the "dry run touches nothing" guarantee
 * were only ever exercised by running the real thing. Keeping them here makes each one a
 * value a test can check. The script is the only caller.
 */

import { compareVersions } from "./deprecate-plan.ts";

/** The flags `version-release.ts` accepts. */
export interface VersionReleaseOptions {
  dryRun: boolean;
  noPush: boolean;
  /** `--skip-verify`: tag without asking npm whether it can serve the version. */
  skipVerify: boolean;
  /** `--packages spec,memory`, normalised to published names; unset means every package. */
  scopedPackages?: string[];
}

/**
 * Parse the flags this script accepts.
 *
 * `--packages` is documented in bare form (`spec,memory`) and normalised here, so the
 * registry check and the tag message use the names a user can install. A trailing
 * `--packages` with no value behaves as "unset", which is what the script has always done.
 */
export function parseVersionReleaseArgs(argv: readonly string[]): VersionReleaseOptions {
  const at = argv.indexOf("--packages");
  const raw = at >= 0 ? argv[at + 1] : undefined;
  const scopedPackages = raw
    ? raw
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
        .map((entry) => (entry.startsWith("@adaptivemcp/") ? entry : `@adaptivemcp/${entry}`))
    : undefined;

  return {
    dryRun: argv.includes("--dry-run"),
    noPush: argv.includes("--no-push"),
    skipVerify: argv.includes("--skip-verify"),
    scopedPackages,
  };
}

/** What `git status --porcelain` implies for this script. */
export interface TreeState {
  dirty: boolean;
  /** The dirty entries are only the version bump (package.json/CHANGELOG.md/.changeset). */
  onlyBumpDirty: boolean;
}

/** Either a refusal (unexpected changes) or a note (the expected bump), never both. */
export function checkTree(state: TreeState): { refusal?: string; note?: string } {
  if (state.dirty && !state.onlyBumpDirty) {
    return {
      refusal:
        "[version-release] working tree is dirty with unexpected changes. " +
        "Only the version bump (package.json/CHANGELOG.md under packages/* and " +
        "consumed .changeset files) is allowed. Stash or commit other changes first.",
    };
  }
  if (state.dirty) {
    return {
      note: "[version-release] working tree has the expected version bump; proceeding to commit it.",
    };
  }
  return {};
}

/** Which git operations the run may perform. A dry run performs none of them. */
export interface ReleaseActions {
  commit: boolean;
  tag: boolean;
  push: boolean;
}

export function releaseActions(
  options: Pick<VersionReleaseOptions, "dryRun" | "noPush">,
): ReleaseActions {
  const write = !options.dryRun;
  return { commit: write, tag: write, push: write && !options.noPush };
}

/**
 * Highest semver among `packages`, using the injected reader (the script reads package.json).
 *
 * Semver order, not string order: `localeCompare(numeric)` gets multi-digit minors right but
 * ranks `1.0.0-rc.1` *above* `1.0.0` (a hyphen sorts after end-of-string), so a release cut
 * after an rc would have tagged the rc. `compareVersions` sorts a prerelease below its
 * release, which is what the tag message should claim.
 */
export function releaseVersion(
  packages: readonly string[],
  versionOf: (pkg: string) => string,
): string {
  const versions = packages.map(versionOf);
  return versions.sort((a, b) => -compareVersions(a, b))[0] ?? "0.0.0";
}

/** The three lines that say what the tag will claim. */
export function releaseLines(version: string): string[] {
  const tag = `v${version}`;
  return [
    `[version-release] release version: ${version}`,
    `[version-release] tag: ${tag}`,
    `[version-release] message: release: @adaptivemcp/* ${tag}`,
  ];
}

/** The line a dry run prints instead of touching git. */
export function dryRunLine(version: string, scopedPackages?: readonly string[]): string {
  return (
    `[version-release] --dry-run: would tag v${version} from ` +
    (scopedPackages ? scopedPackages.join(", ") : "all publishable packages") +
    ". No git operations performed."
  );
}

/**
 * The packages a run is about: `--packages` names the release, and an unset scope means
 * everything publishable. One value feeds the registry check, the derived version and the
 * tag, so they cannot disagree about what was released.
 */
export function releaseScope(
  options: Pick<VersionReleaseOptions, "scopedPackages">,
  publishable: readonly string[],
): string[] {
  return options.scopedPackages ?? [...publishable];
}

/**
 * The annotated tag command. `-a` matters: a lightweight tag carries no tagger or date, and
 * the release record this script exists to create would lose its message.
 */
export function tagCommand(tag: string, message: string): string[] {
  return ["tag", "-a", tag, "-m", message];
}

/** The commit command, or nothing when there is nothing staged (a re-run with no bump). */
export function commitCommand(message: string, staged: boolean): string[] | undefined {
  return staged ? ["commit", "-m", message] : undefined;
}

/** `git push --follow-tags`: the commit and the annotated tag go out together. */
export const PUSH_COMMAND = ["push", "--follow-tags"] as const;
