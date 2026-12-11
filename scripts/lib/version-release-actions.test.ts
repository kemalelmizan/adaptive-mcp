/**
 * `docs/RELEASE.md`: `version-release.ts --dry-run` previews what the tag would claim and
 * performs no git operation, while `--no-push` commits and tags locally and stops before the
 * remote.
 *
 * The script checks the tree before the dry-run return, so the test cannot rely on the checkout
 * being clean — it puts a fake `git` first on `PATH` that reports a clean tree and records every
 * mutating command. The registry is a dead local port, which the gate reads as "not on the
 * registry": deterministic and offline, exactly the state a dry run is meant to report.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PUBLISHABLE_PACKAGES, REPO_ROOT, packageVersion } from "./workspace.ts";
import { releaseVersion } from "./version-release-plan.ts";

const FAKE_GIT = `#!/bin/sh
echo "$@" >> "$GIT_LOG"
case "$1 $2" in
  "status --porcelain") exit 0 ;;
  "rev-parse --short") echo "abc1234" ;;
  "diff --cached") echo "packages/spec/package.json" ;;
  "tag -l") exit 0 ;;
  *) exit 0 ;;
esac
`;

/** A registry that serves every requested version, for the paths that need the gate to pass. */
const FAKE_NPM = `#!/bin/sh
echo "$@" >> "$NPM_LOG"
case "$1" in
  view) echo "$3" | sed -E 's/^.*@//' ;;
  config) echo "http://127.0.0.1:1/" ;;
  whoami) echo "qc-test" ;;
  *) exit 0 ;;
esac
`;

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
  /** Every git invocation the script attempted, in order. */
  gitCalls: string[];
}

function run(args: string[], options: { served?: boolean; script?: string } = {}): Run {
  const dir = mkdtempSync(join(tmpdir(), "version-release-dry-"));
  const bin = join(dir, "bin");
  const gitLog = join(dir, "git.log");
  const git = join(bin, "git");
  spawnSync("mkdir", ["-p", bin]);
  writeFileSync(git, FAKE_GIT);
  chmodSync(git, 0o755);
  writeFileSync(gitLog, "");
  const npmLog = join(dir, "npm.log");
  if (options.served) {
    writeFileSync(join(bin, "npm"), FAKE_NPM);
    chmodSync(join(bin, "npm"), 0o755);
    writeFileSync(npmLog, "");
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_LOG: gitLog,
    NPM_LOG: npmLog,
    // An empty user config, no token, and an unreachable registry. npm retries a failed
    // fetch with backoff by default, which turned this into a 70-second test.
    NPM_CONFIG_USERCONFIG: "/dev/null",
    npm_config_registry: "http://127.0.0.1:1/",
    npm_config_fetch_retries: "0",
    npm_config_fetch_timeout: "1000",
    npm_config_fetch_retry_mintimeout: "10",
    npm_config_fetch_retry_maxtimeout: "20",
  };
  delete env.NPM_TOKEN;

  const out = spawnSync(
    process.execPath,
    [join(REPO_ROOT, "scripts", options.script ?? "version-release.ts"), ...args],
    { cwd: REPO_ROOT, encoding: "utf8", env, timeout: 90_000 },
  );
  const gitCalls = readFileSync(gitLog, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  rmSync(dir, { recursive: true, force: true });
  return {
    status: out.status,
    stdout: out.stdout,
    stderr: out.stderr,
    gitCalls,
  };
}

const mutations = (calls: readonly string[]): string[] =>
  calls.filter((call) => !/^(status|rev-parse|tag -l)\b/.test(call));

describe("version-release.ts --dry-run", () => {
  it("reports registry gaps without touching git", () => {
    const out = run(["--dry-run"]);

    // A dry run still asks the registry; offline, every version looks missing.
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("refusing to tag");
    expect(out.stderr).toContain("not on the registry");
    expect(mutations(out.gitCalls)).toEqual([]);
  }, 120_000);

  it("prints the preview and performs no git operation when the check is skipped", () => {
    const out = run(["--dry-run", "--skip-verify"]);

    expect(out.status).toBe(0);
    expect(out.stdout).toContain("--skip-verify: tagging without checking the registry");
    expect(out.stdout).toContain("would tag v");
    expect(out.stdout).toContain("No git operations performed.");
    // …and it does not fall through to the local-commit report a real run prints.
    expect(out.stdout).not.toContain("--no-push");
    // No commit, no tag, no push: the three things a bug here would run.
    expect(mutations(out.gitCalls)).toEqual([]);
  }, 120_000);
});

describe("version-release.ts --no-push", () => {
  it("commits and tags locally, and never pushes", () => {
    // With a registry that serves every version, the run gets past the gate and reaches the
    // actions — the only place `--no-push` means anything.
    const out = run(["--no-push"], { served: true });

    expect(out.status).toBe(0);
    expect(out.stdout).toContain("--no-push: commit + tag created locally; not pushed.");

    const commits = out.gitCalls.filter((call) => call.startsWith("commit -m "));
    const tags = out.gitCalls.filter(
      (call) => call.startsWith("tag -a v") && call.includes("-m release: @adaptivemcp/* v"),
    );
    expect(commits).toHaveLength(1);
    expect(tags).toHaveLength(1);
    // The one thing this flag exists to prevent.
    expect(out.gitCalls.filter((call) => call.startsWith("push"))).toEqual([]);
  }, 120_000);
});

describe("release.ts --tag", () => {
  it("tags the released scope and pushes with --follow-tags", () => {
    // Derived from the manifests, not pinned: every release bumps these, and a hardcoded
    // version failed this test for a reason that had nothing to do with `--tag`.
    const version = packageVersion("@adaptivemcp/middleware");
    // A one-package release names the package: `vX.Y.Z` belongs to workspace releases.
    const scoped = `middleware-v${version}`;
    const highest = `v${releaseVersion(PUBLISHABLE_PACKAGES, packageVersion)}`;
    // `middleware` is not the highest publishable version, so the tag proves the `--packages`
    // scope reached `version-release.ts` rather than "all publishable".
    expect(scoped).not.toBe(highest);

    const out = run(["--tag", "--packages", "middleware"], {
      served: true,
      script: "release.ts",
    });

    expect(out.status).toBe(0);
    expect(out.stdout).toContain("--tag: committing version bump + pushing tag");

    const message = `release: @adaptivemcp/middleware v${version}`;
    expect(out.gitCalls.filter((call) => call === `commit -m ${message}`)).toHaveLength(1);
    expect(out.gitCalls.filter((call) => call === `tag -a ${scoped} -m ${message}`)).toHaveLength(
      1,
    );
    // `--tag` is the flow that pushes; it is not the `--no-push` one.
    expect(out.gitCalls.filter((call) => call === "push --follow-tags")).toHaveLength(1);
    // The version comes from the released scope, not the highest publishable package.
    expect(out.gitCalls.some((call) => call.includes(highest))).toBe(false);
  }, 120_000);
});
