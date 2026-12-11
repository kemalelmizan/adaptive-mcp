/**
 * scripts/release.ts — publish the core @adaptivemcp/* packages to npm.
 *
 * IMPORTANT: this script does NOT build. Building is a separate, slow step that
 * does not need the npm 2FA OTP, so it is kept out of the publish path. Run
 * `pnpm build:publishable` (scripts/build.ts) BEFORE this script so the `dist/`
 * outputs already exist on disk; this script only bumps versions and calls
 * `pnpm publish`.
 *
 * IMPORTANT: publish with `pnpm publish`, never `npm publish`. Packages depend
 * on each other via the `workspace:` protocol, and only pnpm rewrites those
 * specs to real semver ranges at pack time; `npm publish` ships `workspace:*`
 * verbatim, which consumers fail to resolve (`EUNSUPPORTEDPROTOCOL`). See #20.
 *
 * Flow:
 *   1. ensure a clean working tree (or, with `--continue`, a tree that holds
 *      only the version bump from a previous interrupted run);
 *   2. require at least one pending changeset (unless `--no-version`,
 *      `--continue`, or `--packages`);
 *   3. run `changeset version` to apply pending changesets and bump versions
 *      (skipped with `--no-version` / `--continue` / `--packages`);
 *   4. publish every publishable package whose version is not yet on the
 *      registry, in dependency waves (parallel within a wave, dependencies
 *      first), skipping already-published versions (resume-safe).
 *
 * Publishable set (defined once in scripts/lib/workspace.ts →
 * PUBLISHABLE_PACKAGES): every @adaptivemcp/* package listed there. `examples`
 * and `apps` stay private.
 *
 * Usage:
 *   pnpm build:publishable            # SEPARATE step: build dist/ (no OTP)
 *   node scripts/release.ts           # version + publish every unpublished package
 *   node scripts/release.ts --dry-run # preview pending changesets; no mutation
 *   node scripts/release.ts --continue --otp <NEW_CODE>  # resume a failed release
 *   node scripts/release.ts --no-version # skip version; publish all publishable
 *   node scripts/release.ts --packages extension,runtime --otp <CODE> # only these
 *   node scripts/release.ts --tag     # also commit the bump + push the tag
 *
 * Requires: `NPM_TOKEN` in the environment (or a logged-in npm session), network
 * access to the registry, and — when 2FA is enabled — a fresh `--otp`/`NPM_OTP`.
 * The OTP is reused across the parallel publishes within a wave; if it expires,
 * the run reports exactly which packages failed and `--continue --otp <NEW>`
 * resumes from where it stopped.
 *
 * Note: the npm registry is eventually consistent, so right after a publish
 * `isPublished()` can still read a version as missing. A resulting
 * `EPUBLISHCONFLICT` is treated as "already published" (skipped), never as a
 * failure.
 */

import {
  PUBLISHABLE_PACKAGES,
  REPO_ROOT,
  pnpm,
  run,
  runAsync,
  isDirty,
  npmAuthUser,
  onlyBumpIsDirty,
  npmRegistry,
  changesetStatus,
  readPackageJson,
  packageVersion,
  isPublished,
  waitForPublished,
} from "./lib/workspace.ts";
import {
  changedPackagesFrom,
  checkReleaseTree,
  classifyPublishError,
  nothingToPublish,
  postPublishOutcome,
  registryWaitTimeout,
  resumeCommand,
  skipsAuthPrecheck,
  parsePackagesArg as validatePackagesArg,
  parseReleaseArgs,
  releasePlan,
} from "./lib/release-plan.ts";
import { tarballIn } from "./lib/release-plan.ts";
import { dependencyWaves } from "./lib/release-waves.ts";
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CHANGESET_DIR = join(REPO_ROOT, ".changeset");

const {
  dryRun: DRY_RUN,
  noVersion: SKIP_VERSION,
  continueRelease: CONTINUE,
  tag: TAG,
  otp: OTP,
  packagesArg: PACKAGES_ARG,
} = parseReleaseArgs(process.argv.slice(2));

const PUBLISHABLE = PUBLISHABLE_PACKAGES as readonly string[];

function packageDir(pkg: string): string {
  return join(REPO_ROOT, "packages", pkg.replace("@adaptivemcp/", ""));
}

/**
 * Publishable packages named in pending changeset files. Used as the "is there
 * anything to release?" guard and for the log label — NOT as the publish set.
 * The actual publish set is every publishable package whose current version is
 * not yet on the registry, which also covers internal dependents cascaded by
 * Changesets and first-time publishes.
 */
function changedPackages(): string[] {
  if (!existsSync(CHANGESET_DIR)) return [];
  const files = readdirSync(CHANGESET_DIR).map((name) => ({
    name,
    text: readFileSync(join(CHANGESET_DIR, name), "utf8"),
  }));
  return changedPackagesFrom(files, PUBLISHABLE);
}

/**
 * Parse + validate a `--packages a,b` argument into a publish set. Accepts
 * bare names (`extension`) or fully-qualified (`@adaptivemcp/extension`).
 * Exits with a clear error if any named package is not in PUBLISHABLE_PACKAGES.
 */
function parsePackagesArg(raw: string): string[] {
  const { packages, error } = validatePackagesArg(raw, PUBLISHABLE);
  if (error) {
    console.error(error);
    process.exit(1);
  }
  return packages ?? [];
}

/** Internal @adaptivemcp dependencies of a publishable package. */
function internalDeps(pkg: string): string[] {
  const json = readPackageJson(join("packages", pkg.replace("@adaptivemcp/", "")));
  return Object.keys(json.dependencies ?? {}).filter((dep) => PUBLISHABLE.includes(dep));
}

/** The project's own dependencies, in the order the manifest lists them. */
function buildWaves(): string[][] {
  return dependencyWaves(PUBLISHABLE_PACKAGES, (pkg) => internalDeps(pkg));
}

interface PublishResult {
  pkg: string;
  version: string;
  status: "published" | "skipped" | "failed";
  error?: string;
}

async function publishOne(pkg: string): Promise<PublishResult> {
  const version = packageVersion(pkg);
  if (await isPublished(pkg, version)) {
    return { pkg, version, status: "skipped" };
  }
  // Pack with `pnpm pack` first so `workspace:*` deps are rewritten to real
  // semver ranges, then publish the tarball with `npm publish` (stdio inherited)
  // so npm's browser-based 2FA auth link streams directly to the terminal.
  const packDir = mkdtempSync(join(tmpdir(), "adaptivemcp-pack-"));
  try {
    await runAsync("pnpm", ["pack", "--pack-destination", packDir], { cwd: packageDir(pkg) });
    const tarball = tarballIn(readdirSync(packDir));
    if (!tarball) {
      return { pkg, version, status: "failed", error: "pnpm pack produced no .tgz tarball" };
    }
    const args = ["publish", join(packDir, tarball), "--access", "public", "--ignore-scripts"];
    if (OTP) args.push("--otp", OTP);
    if (OTP) {
      await runAsync("npm", args, { cwd: packageDir(pkg) });
    } else {
      run("npm", args, { cwd: packageDir(pkg) });
    }
    return { pkg, version, status: "published" };
  } catch (error) {
    // When running in parallel (--otp), pnpm/npm reports errors on stdout/stderr;
    // when running sequentially (browser link), stdio was already printed above.
    const e = error as { stderr?: string; stdout?: string; message?: string };
    const outcome = classifyPublishError(
      `${e.stderr ?? ""}\n${e.stdout ?? ""}\n${e.message ?? ""}`,
    );
    if (outcome.status === "skipped") {
      // A conflict means the version is already on npm: skipped, not failed.
      return { pkg, version, status: "skipped" };
    }
    return { pkg, version, status: "failed", error: outcome.error };
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
}

/** Publish all candidate packages, wave by wave, and report per-package results. */
async function publishAll(candidates: string[]): Promise<PublishResult[]> {
  const waves = buildWaves();
  const results: PublishResult[] = [];
  for (const [index, wave] of waves.entries()) {
    const due = wave.filter((p) => candidates.includes(p));
    if (due.length === 0) continue;
    console.log(`[release] wave ${index + 1}/${waves.length} (${due.length}): ${due.join(", ")}`);
    let settled: PublishResult[];
    if (OTP) {
      settled = await Promise.all(due.map((pkg) => publishOne(pkg)));
    } else {
      // Browser-based auth prints an interactive link per publish; run sequentially
      // so prompts never interleave.
      settled = [];
      for (const pkg of due) {
        settled.push(await publishOne(pkg));
      }
    }
    for (const result of settled) {
      const icon = result.status === "published" ? "✓" : result.status === "skipped" ? "=" : "✗";
      const suffix = result.status === "failed" ? ` — ${result.error}` : "";
      console.log(`[release]   ${icon} ${result.pkg}@${result.version}${suffix}`);
    }
    results.push(...settled);
  }
  return results;
}

async function main(): Promise<void> {
  console.log(`[release] registry: ${npmRegistry()}`);
  console.log(`[release] packages: ${PUBLISHABLE_PACKAGES.join(", ")}`);

  if (DRY_RUN) {
    // True dry run: preview the pending changesets WITHOUT consuming them or
    // bumping versions. Build separately with `pnpm build:publishable` first.
    console.log(
      "[release] --dry-run: previewing pending changesets (no build, no publish, no version bump)",
    );
    changesetStatus();
    console.log("[release] --dry-run: publish waves (dependency order, parallel within a wave):");
    for (const [index, wave] of buildWaves().entries()) {
      console.log(`[release]   wave ${index + 1}: ${wave.join(", ")}`);
    }
    console.log(
      "[release] --dry-run: done. Build separately with `pnpm build:publishable`, " +
        "then re-run without --dry-run to publish every unpublished package.",
    );
    return;
  }

  const tree = checkReleaseTree({
    dirty: isDirty(),
    onlyBumpDirty: onlyBumpIsDirty(),
    continueRelease: CONTINUE,
  });
  if (tree.refusal) {
    console.error(tree.refusal);
    process.exit(1);
  }
  if (tree.note) console.log(tree.note);

  // Read the deadline before anything is published: a typo in the variable should stop the
  // run, not surface after npm has accepted a version.
  const registryTimeoutMs = registryWaitTimeout(process.env);

  // Fail once with the real reason. Without this, a shell that is not logged in to npm
  // reports every package as a publish failure, which reads like a network problem or a
  // timed-out OTP (#84). A trusted-publishing run has no interactive credential to check —
  // `npm whoami` needs traditional auth and is not an OIDC check — so it skips this.
  if (!skipsAuthPrecheck(process.env) && !(await npmAuthUser())) {
    console.error(
      "[release] not logged in to npm: run `npm login` (or export NPM_TOKEN) in this shell " +
        "before releasing, otherwise every publish fails with E401.",
    );
    process.exit(1);
  }

  const packagesArg = PACKAGES_ARG ? parsePackagesArg(PACKAGES_ARG) : undefined;
  const changed = changedPackages();

  if (
    nothingToPublish(
      {
        dryRun: DRY_RUN,
        noVersion: SKIP_VERSION,
        continueRelease: CONTINUE,
        tag: TAG,
        packagesArg: PACKAGES_ARG,
      },
      changed.length,
    )
  ) {
    console.log(
      "[release] no pending changesets; nothing to publish. " +
        "Author a changeset, or pass --no-version to republish all publishable packages.",
    );
    return;
  }

  const candidates = packagesArg ?? [...PUBLISHABLE_PACKAGES];
  const plan = releasePlan({
    dryRun: DRY_RUN,
    noVersion: SKIP_VERSION,
    continueRelease: CONTINUE,
    tag: TAG,
    packagesArg: PACKAGES_ARG,
  });
  console.log(`[release] mode: ${plan.mode}`);
  if (!packagesArg) {
    console.log(`[release] changesets: ${changed.length > 0 ? changed.join(", ") : "(none)"}`);
  }

  // Apply pending changesets (skipped with --no-version / --continue / --packages).
  if (plan.applyChangesets) {
    pnpm(["changeset", "version"]);
  }

  const results = await publishAll(candidates);
  const published = results.filter((r) => r.status === "published");
  const skipped = results.filter((r) => r.status === "skipped");
  const failed = results.filter((r) => r.status === "failed");

  console.log(
    `[release] published ${published.length}, skipped ${skipped.length} (already on npm), failed ${failed.length}`,
  );

  if (failed.length > 0) {
    console.error(`[release] FAILED: ${failed.map((f) => `${f.pkg}@${f.version}`).join(", ")}`);
    // The resume line already carries `--otp` for a local run, or the workflow for OIDC.
    console.error("[release] not tagging. Fix the cause, then resume with:");
    console.error(`[release]   ${resumeCommand(process.env)}`);
    process.exit(1);
  }

  // Verify the outcome, not the intent. "published" is pnpm's report, and the
  // tag this script is about to create is a claim about npm: a release recorded
  // as done while a package is missing from the registry cannot be installed by
  // anyone. v0.6.0 shipped `spec` but not `memory` and was tagged anyway, so the
  // publish loop's own verdict is no longer taken as proof. The registry lags a
  // publish by seconds, hence the poll rather than a single read.
  const missing = await waitForPublished(candidates, { timeoutMs: registryTimeoutMs });
  const outcome = postPublishOutcome({ missing: missing.length, tag: TAG, candidates });
  if (outcome.status === "registry-gap") {
    console.error("[release] these versions are still not on the registry:");
    for (const m of missing) console.error(`[release]   ${m.pkg}@${m.version}`);
    console.error("[release] not tagging. Re-check the registry, then resume with:");
    console.error(`[release]   ${resumeCommand(process.env)}`);
    process.exit(1);
  }
  console.log(`[release] verified ${candidates.length} version(s) on the registry`);

  console.log("[release] done.");
  if (outcome.tagPackages !== undefined) {
    console.log("[release] --tag: committing version bump + pushing tag");
    run(
      "node",
      [join(REPO_ROOT, "scripts", "version-release.ts"), "--packages", outcome.tagPackages],
      {
        cwd: REPO_ROOT,
      },
    );
  } else {
    console.log("[release] remember to push the version commit + tags (or re-run with --tag).");
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
