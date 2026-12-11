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

/** One file in `.changeset/`, as the guard sees it. */
export interface ChangesetFile {
  name: string;
  text: string;
}

/**
 * Publishable packages named in pending changeset files.
 *
 * Changesets are markdown with YAML frontmatter, one `"pkg": bump` line per package:
 *
 *     ---
 *     "@adaptivemcp/memory": minor
 *     ---
 *
 * This is the "is there anything to release?" guard (and the log label) — not the publish
 * set, which is every publishable package whose version is not yet on the registry. The
 * rules were inline in `release.ts`, so they were only exercised by the real `.changeset/`
 * directory: a malformed block silently skipped, a README counted as a changeset, or a
 * private package leaking into the label.
 *
 * A file without a frontmatter block, or with an unrecognised bump, contributes nothing; an
 * unquoted name is not a changeset entry (Changesets always quotes).
 */
export function changedPackagesFrom(
  files: readonly ChangesetFile[],
  publishable: readonly string[],
): string[] {
  const names = new Set<string>();
  for (const file of files) {
    if (!file.name.endsWith(".md") || file.name === "README.md") continue;
    const frontmatter = file.text.match(/^---\n([\s\S]*?)\n---/);
    if (!frontmatter) continue;
    for (const line of (frontmatter[1] ?? "").split("\n")) {
      const entry = line.match(/^\s*"([^"]+)":\s*(patch|minor|major)\s*$/);
      if (entry?.[1]) names.add(entry[1]);
    }
  }
  return [...names].filter((name) => publishable.includes(name));
}

/** The tarball `pnpm pack` produced, if any. */
export function tarballIn(files: readonly string[]): string | undefined {
  return files.find((file) => file.endsWith(".tgz"));
}

/**
 * Classify a `pnpm pack` / `npm publish` failure.
 *
 * The registry is eventually consistent, so a version published moments ago can still read as
 * missing: the publish is attempted and npm rejects it as a conflict. That is **skipped**, not
 * failed — the version is already on npm. Everything else is a failure, reported with the last
 * few lines of output (npm prints the useful detail at the end) and never the whole log.
 */
export function classifyPublishError(
  raw: string,
): { status: "skipped" } | { status: "failed"; error: string } {
  if (isAlreadyPublishedError(raw)) return { status: "skipped" };
  return { status: "failed", error: raw.trim().split("\n").slice(-4).join(" | ") };
}

/**
 * What happens after publishing, given the registry check.
 *
 * The tag is a claim about npm, so a version still missing after the poll refuses it — that
 * rule is why `v0.6.0` is not repeated (it was tagged while `memory@0.6.0` was unpublished).
 * The tag arm passes the *released* scope to `version-release.ts` rather than "all publishable
 * packages", so a `--packages` release is tagged for the packages it actually shipped.
 */
export type PostPublishOutcome =
  { status: "registry-gap" } | { status: "published"; tagPackages?: string };

export function postPublishOutcome(state: {
  missing: number;
  tag: boolean;
  candidates: readonly string[];
}): PostPublishOutcome {
  if (state.missing > 0) return { status: "registry-gap" };
  return state.tag
    ? { status: "published", tagPackages: state.candidates.join(",") }
    : { status: "published" };
}

/**
 * True when this run publishes through GitHub OIDC instead of a stored credential.
 *
 * `ACTIONS_ID_TOKEN_REQUEST_URL` exists only when the workflow granted `id-token: write`,
 * which is exactly the trusted-publishing case. npm's docs are explicit that `npm whoami`
 * "is not a check of trusted publishing permissions" and still needs traditional auth, so
 * the preflight would fail a CI run that can publish fine.
 */
export function skipsAuthPrecheck(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.ACTIONS_ID_TOKEN_REQUEST_URL);
}

/**
 * How long `release.ts` waits for npm to serve a version it just published.
 *
 * A workstation default of 60s surfaces a genuinely broken publish quickly. A hosted run is
 * slower: the first trusted-publishing release reported success with provenance and npm said
 * "your package is being processed and may take a few minutes", then the 60s check exited 1
 * at 70s with the version already live. The workflow raises the ceiling through the
 * environment; the check itself is unchanged, so a package that never appears still fails.
 */
export function registryWaitTimeout(env: NodeJS.ProcessEnv): number {
  const raw = env.RELEASE_REGISTRY_TIMEOUT_MS?.trim();
  if (!raw) return 60_000;
  if (!/^[1-9][0-9]*$/.test(raw)) {
    throw new Error(
      `[release] RELEASE_REGISTRY_TIMEOUT_MS must be a positive whole number of ` +
        `milliseconds, got "${raw}"`,
    );
  }
  return Number(raw);
}

/**
 * The command that resumes a release that stopped after publishing, whatever authenticated it.
 *
 * Under trusted publishing there is no OTP to supply: the workflow is the credential, so the
 * resume is another run of the same job. Printing `--otp <NEW_CODE>` there sent the operator
 * looking for a code that does not exist.
 */
export function resumeCommand(env: NodeJS.ProcessEnv): string {
  return skipsAuthPrecheck(env)
    ? "gh run rerun --failed"
    : "node scripts/release.ts --continue --otp <NEW_CODE>";
}
