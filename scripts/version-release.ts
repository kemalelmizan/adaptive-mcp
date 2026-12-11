/**
 * scripts/version-release.ts — commit the version bump and push tags to GitHub.
 *
 * `release.ts` publishes to npm but deliberately does NOT touch git history
 * (so the version bump and the publish stay independent). This script closes
 * that gap: after a successful publish, run it to record the release as a
 * commit + annotated tag and push both to the remote.
 *
 * It derives the release version from the published packages (the highest
 * `version` among the explicitly-changed packages) and uses it for the tag/
 * commit message. When run standalone (Flow B), pass the changed packages via
 * `--packages spec,memory` so the tag reflects the right version; without it,
 * it falls back to the highest version among PUBLISHABLE_PACKAGES.
 *
 * A scope of exactly one package is tagged `<pkg>-vX.Y.Z` rather than `vX.Y.Z`:
 * the `vX.Y.Z` namespace belongs to workspace releases (v0.1.0 .. v0.7.1), and a
 * one-package release on its own version line would otherwise reuse it.
 *
 * Before touching git it verifies that every package in scope is on npm (the
 * registry is polled briefly — it lags a publish by seconds). The tag is a claim
 * about the registry, so a version that is missing refuses the tag rather than
 * recording a release nobody can install. `--skip-verify` tags anyway, for when
 * the registry itself cannot be read.
 *
 * Usage:
 *   node scripts/version-release.ts                       # commit + tag + push --follow-tags
 *   node scripts/version-release.ts --packages spec,memory # scope the version to these
 *   node scripts/version-release.ts --dry-run             # show what would happen, no push
 *   node scripts/version-release.ts --no-push             # commit + tag, but do not push
 *   node scripts/version-release.ts --skip-verify         # tag without checking npm
 *                                                        # (required by the tag-first flow)
 *
 * Requires: a clean working tree (the version bump from `release.ts` must be
 * the only change) and a configured git remote.
 */

import {
  PUBLISHABLE_PACKAGES,
  REPO_ROOT,
  run,
  isDirty,
  onlyBumpIsDirty,
  gitSha,
  findUnpublished,
  waitForPublished,
} from "./lib/workspace.ts";
import { RegistryGapError, assertPublished } from "./lib/release-gate.ts";
import { resumeCommand } from "./lib/release-plan.ts";
import {
  PUSH_COMMAND,
  checkTree,
  commitCommand,
  dryRunLine,
  parseVersionReleaseArgs,
  releaseActions,
  releaseLines,
  releaseMessage,
  releaseScope,
  releaseTag,
  releaseVersion,
  tagCommand,
} from "./lib/version-release-plan.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const {
  dryRun: DRY_RUN,
  noPush: NO_PUSH,
  skipVerify: SKIP_VERIFY,
  scopedPackages: SCOPED_PACKAGES,
} = parseVersionReleaseArgs(process.argv.slice(2));

// `isExpectedBumpFile` / `onlyBumpIsDirty` live in scripts/lib/workspace.ts and
// are shared with release.ts (`--continue`).

/** Read the current version of a package from its package.json. */
function packageVersion(pkg: string): string {
  const file = join(REPO_ROOT, "packages", pkg.replace("@adaptivemcp/", ""), "package.json");
  const json = JSON.parse(readFileSync(file, "utf8")) as { version: string };
  return json.version;
}

/** Highest semver among the (scoped) packages — the release version. */
function currentReleaseVersion(): string {
  return releaseVersion(
    releaseScope({ scopedPackages: SCOPED_PACKAGES }, PUBLISHABLE_PACKAGES),
    packageVersion,
  );
}

async function main(): Promise<void> {
  const tree = checkTree({ dirty: isDirty(), onlyBumpDirty: onlyBumpIsDirty() });
  if (tree.refusal) {
    console.error(tree.refusal);
    process.exit(1);
  }
  if (tree.note) console.log(tree.note);

  // The tag claims a release happened. Nothing else verified that the packages
  // it names are installable: v0.6.0 was tagged while `memory@0.6.0` was never
  // published, because the publish-failure was worked around rather than
  // resumed. Check before any git operation, so a gap costs nothing to fix.
  const scope = releaseScope({ scopedPackages: SCOPED_PACKAGES }, PUBLISHABLE_PACKAGES);
  try {
    await assertPublished({
      scope,
      dryRun: DRY_RUN,
      skip: SKIP_VERIFY,
      find: findUnpublished,
      wait: waitForPublished,
      log: (line) => console.log(line),
    });
  } catch (error) {
    if (!(error instanceof RegistryGapError)) throw error;
    console.error(
      `[version-release] refusing to tag: ${error.missing.length} version(s) are not on the registry:`,
    );
    for (const m of error.missing) console.error(`[version-release]   ${m.pkg}@${m.version}`);
    console.error(
      "[version-release] publish them first (the registry is eventually consistent, so " +
        "re-check before concluding a publish failed), then re-run:",
    );
    console.error(`[version-release]   ${resumeCommand(process.env)}`);
    console.error("[version-release] (registry unreachable? pass --skip-verify to tag anyway)");
    process.exit(1);
  }

  const version = currentReleaseVersion();
  const tag = releaseTag(version, SCOPED_PACKAGES);
  const message = releaseMessage(version, SCOPED_PACKAGES);

  for (const line of releaseLines(version, SCOPED_PACKAGES)) console.log(line);

  // A dry run returns before the actions, but it is `releaseActions` that guarantees no git
  // operation can run: every step below is gated on the plan, not on a second flag check.
  if (DRY_RUN) {
    console.log(dryRunLine(version, SCOPED_PACKAGES));
    return;
  }
  const actions = releaseActions({ dryRun: DRY_RUN, noPush: NO_PUSH });

  // 1. Commit the version bump + CHANGELOGs (only if there is something to commit).
  if (actions.commit) {
    run("git", ["add", "-A"], { cwd: REPO_ROOT });
    const staged = run("git", ["diff", "--cached", "--name-only"], {
      cwd: REPO_ROOT,
      silent: true,
    }).trim();
    const commit = commitCommand(message, staged.length > 0);
    if (!commit) {
      console.log("[version-release] nothing staged to commit; skipping commit.");
    } else {
      run("git", commit, { cwd: REPO_ROOT });
    }
  }

  // 2. Annotated tag (skip if it already exists — e.g. a re-run with no new
  //    version bump, or a re-tag after an interrupted push).
  if (actions.tag) {
    const tagExists = run("git", ["tag", "-l", tag], { silent: true }).trim() === tag;
    if (tagExists) {
      console.log(`[version-release] tag ${tag} already exists; skipping tag creation.`);
    } else {
      run("git", tagCommand(tag, message), { cwd: REPO_ROOT });
    }
  }

  // 3. Push commit + tags.
  if (!actions.push) {
    console.log("[version-release] --no-push: commit + tag created locally; not pushed.");
    return;
  }
  run("git", [...PUSH_COMMAND], { cwd: REPO_ROOT });

  console.log(`[version-release] done. Pushed ${tag} (from ${gitSha()}).`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
