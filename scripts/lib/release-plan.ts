/**
 * The decisions `scripts/release.ts` makes around publishing, kept out of the script.
 *
 * `release.ts` runs git and npm at import, so nothing can import it; these were only ever
 * exercised by running a real release. `--continue` in particular means "resume a failed
 * publish", and the difference between resuming and releasing whatever is lying around is
 * decided here.
 */

/** The flags `release.ts` accepts. */
export interface ReleaseFlags {
  dryRun: boolean;
  /** `--no-version`: skip `changeset version` and republish every publishable package. */
  noVersion: boolean;
  /** `--continue`: resume a partially failed release (version bump already applied). */
  continueRelease: boolean;
  /** `--tag`: also tag after publishing. */
  tag: boolean;
  otp?: string;
  /** `--packages a,b` as written; `parsePackagesArg` validates it. */
  packagesArg?: string;
}

export function parseReleaseArgs(argv: readonly string[]): ReleaseFlags {
  const value = (flag: string): string | undefined => {
    const at = argv.indexOf(flag);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  return {
    dryRun: argv.includes("--dry-run"),
    noVersion: argv.includes("--no-version"),
    continueRelease: argv.includes("--continue"),
    tag: argv.includes("--tag"),
    otp: value("--otp"),
    packagesArg: value("--packages"),
  };
}

/** What `git status --porcelain` implies for a release. */
export interface ReleaseTreeState {
  dirty: boolean;
  /** The dirty entries are only the version bump (package.json/CHANGELOG.md/.changeset). */
  onlyBumpDirty: boolean;
  continueRelease: boolean;
}

/**
 * Either a refusal or the note that the tree holds the expected version bump.
 *
 * `--continue` resumes a publish, so it may run on a tree that holds the bump; nothing else
 * may, or the release would commit unrelated work.
 */
export function checkReleaseTree(state: ReleaseTreeState): { refusal?: string; note?: string } {
  if (state.dirty && !(state.continueRelease && state.onlyBumpDirty)) {
    return {
      refusal:
        "[release] working tree is dirty. Commit or stash changes before releasing " +
        "(with --continue, a tree holding only the version bump is allowed).",
    };
  }
  if (state.dirty) {
    return { note: "[release] --continue: tree holds the version bump; resuming the release." };
  }
  return {};
}

/** The publish plan the flags select. */
export interface ReleasePlan {
  mode: string;
  /** Apply pending changesets first (`changeset version`). */
  applyChangesets: boolean;
}

export function releasePlan(flags: ReleaseFlags): ReleasePlan {
  const applyChangesets = !flags.noVersion && !flags.continueRelease && !flags.packagesArg;
  const mode = flags.continueRelease
    ? "continue (resume a failed release)"
    : flags.packagesArg
      ? "manual --packages"
      : flags.noVersion
        ? "no-version (skip changeset version)"
        : "version (apply changesets)";
  return { mode, applyChangesets };
}

/**
 * True when a version-release run has nothing to publish: it would apply changesets and no
 * changeset is pending. `--no-version`, `--continue` and `--packages` all bypass this, which
 * is the point — they are the ways to republish.
 */
export function nothingToPublish(flags: ReleaseFlags, changedCount: number): boolean {
  return releasePlan(flags).applyChangesets && changedCount === 0;
}

/** `--packages` validation, returning the reason instead of exiting. */
export function parsePackagesArg(
  raw: string,
  publishable: readonly string[],
): { packages?: string[]; error?: string } {
  const wanted = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => (entry.startsWith("@adaptivemcp/") ? entry : `@adaptivemcp/${entry}`));
  const invalid = wanted.filter((pkg) => !publishable.includes(pkg));
  if (invalid.length > 0) {
    return {
      error:
        `[release] --packages contains unknown package(s): ${invalid.join(", ")}.\n` +
        `[release] valid packages: ${publishable.join(", ")}`,
    };
  }
  return { packages: wanted };
}

/**
 * npm rejects a publish of a version it already serves as a conflict, not a failure: the
 * registry is eventually consistent, so a just-published version can still read as missing.
 * That is documented as "not a failure" and must stay classified as `skipped`.
 */
export function isAlreadyPublishedError(raw: string): boolean {
  return /EPUBLISHCONFLICT|previously published|cannot publish over/i.test(raw);
}
