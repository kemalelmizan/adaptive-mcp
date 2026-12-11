/**
 * `version-release.ts` cannot be imported: it runs git at module load and exits. Its decisions
 * live in `version-release-plan.ts` so they can be checked — otherwise the flag parsing, the
 * dirty-tree refusal and the "a dry run touches nothing" guarantee were only ever exercised
 * by running the real thing on a clean checkout.
 */
import { describe, expect, it } from "vitest";

import { assertPublished } from "./release-gate.ts";
import {
  checkTree,
  dryRunLine,
  parseVersionReleaseArgs,
  releaseActions,
  releaseLines,
  releaseVersion,
} from "./version-release-plan.ts";

describe("version-release's decisions", () => {
  it("parses the flags and normalises --packages to published names", () => {
    expect(parseVersionReleaseArgs([])).toEqual({
      dryRun: false,
      noPush: false,
      skipVerify: false,
      scopedPackages: undefined,
    });
    expect(parseVersionReleaseArgs(["--dry-run", "--no-push", "--skip-verify"])).toMatchObject({
      dryRun: true,
      noPush: true,
      skipVerify: true,
    });
    // `--packages spec,memory` is documented in bare form.
    expect(
      parseVersionReleaseArgs(["--packages", "spec,@adaptivemcp/memory"]).scopedPackages,
    ).toEqual(["@adaptivemcp/spec", "@adaptivemcp/memory"]);
    // A trailing `--packages` with no value is "unset", as it always was.
    expect(parseVersionReleaseArgs(["--packages"]).scopedPackages).toBeUndefined();
  });

  it("refuses an unexpected dirty tree and notes the expected bump", () => {
    const refusal = checkTree({ dirty: true, onlyBumpDirty: false });
    expect(refusal.refusal).toContain("dirty with unexpected changes");
    expect(refusal.note).toBeUndefined();

    expect(checkTree({ dirty: true, onlyBumpDirty: true })).toEqual({
      note: "[version-release] working tree has the expected version bump; proceeding to commit it.",
    });
    expect(checkTree({ dirty: false, onlyBumpDirty: false })).toEqual({});
  });

  it("gives a dry run no git operation to perform", () => {
    expect(releaseActions({ dryRun: true, noPush: false })).toEqual({
      commit: false,
      tag: false,
      push: false,
    });
    // `--no-push` writes locally and stops short of the remote.
    expect(releaseActions({ dryRun: false, noPush: true })).toEqual({
      commit: true,
      tag: true,
      push: false,
    });
    expect(releaseActions({ dryRun: false, noPush: false })).toEqual({
      commit: true,
      tag: true,
      push: true,
    });
  });

  it("prints the version, tag and message the tag will claim", () => {
    expect(releaseLines("0.7.0")).toEqual([
      "[version-release] release version: 0.7.0",
      "[version-release] tag: v0.7.0",
      "[version-release] message: release: @adaptivemcp/* v0.7.0",
    ]);
    expect(dryRunLine("0.7.0")).toBe(
      "[version-release] --dry-run: would tag v0.7.0 from all publishable packages. " +
        "No git operations performed.",
    );
    expect(dryRunLine("0.7.0", ["@adaptivemcp/spec"])).toContain("from @adaptivemcp/spec.");
  });

  it("takes the highest semver in scope, numerically", () => {
    const versions: Record<string, string> = {
      "@adaptivemcp/spec": "0.7.0",
      "@adaptivemcp/memory": "0.10.0",
      "@adaptivemcp/agent": "0.9.9",
    };

    expect(
      releaseVersion(["@adaptivemcp/spec", "@adaptivemcp/memory"], (pkg) => versions[pkg]!),
    ).toBe("0.10.0");
  });

  it("ranks a prerelease below its release", () => {
    // String order ranks `1.0.0-rc.1` above `1.0.0` (a hyphen sorts after end-of-string), so
    // a release cut after an rc would have been tagged with the rc version.
    const versions: Record<string, string> = {
      "@adaptivemcp/spec": "1.0.0-rc.1",
      "@adaptivemcp/memory": "1.0.0",
    };
    expect(
      releaseVersion(["@adaptivemcp/spec", "@adaptivemcp/memory"], (pkg) => versions[pkg]!),
    ).toBe("1.0.0");
    // …and rc.2 is higher than rc.1, so ordering is not just "a prerelease loses".
    expect(
      releaseVersion(["@adaptivemcp/spec", "@adaptivemcp/memory"], (pkg) =>
        pkg.endsWith("spec") ? "1.0.0-rc.2" : "1.0.0-rc.1",
      ),
    ).toBe("1.0.0-rc.2");
  });

  it("passes --skip-verify to the gate, which says so", async () => {
    // The flag's parse and the gate's message are both pinned elsewhere; this is the join
    // the script performs (parse → `skip:`), so the flag cannot become a no-op.
    const options = parseVersionReleaseArgs(["--skip-verify"]);
    const logs: string[] = [];

    await assertPublished({
      scope: ["@adaptivemcp/spec"],
      dryRun: options.dryRun,
      skip: options.skipVerify,
      find: async () => {
        throw new Error("--skip-verify must not consult the registry");
      },
      wait: async () => {
        throw new Error("--skip-verify must not consult the registry");
      },
      log: (line) => logs.push(line),
    });

    expect(logs.join("\n")).toContain("--skip-verify: tagging without checking the registry");
  });
});
