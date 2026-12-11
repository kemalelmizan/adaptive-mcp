/**
 * `release.ts` runs git and npm at import, so its decisions live in `release-plan.ts` to be
 * testable. These pin what `--continue` means — resume a failed publish, on a tree holding
 * only the version bump — and the registry quirks the docs call out.
 */
import { describe, expect, it } from "vitest";

import {
  changedPackagesFrom,
  checkReleaseTree,
  classifyPublishError,
  tarballIn,
  isAlreadyPublishedError,
  nothingToPublish,
  parsePackagesArg,
  parseReleaseArgs,
  postPublishOutcome,
  registryWaitTimeout,
  resumeCommand,
  skipsAuthPrecheck,
  releasePlan,
} from "./release-plan.ts";

const PUBLISHABLE = ["@adaptivemcp/spec", "@adaptivemcp/memory"] as const;

describe("release.ts's decisions", () => {
  it("parses the flags, including values that take one", () => {
    expect(parseReleaseArgs([])).toEqual({
      dryRun: false,
      noVersion: false,
      continueRelease: false,
      tag: false,
      otp: undefined,
      packagesArg: undefined,
    });
    expect(parseReleaseArgs(["--continue", "--tag", "--dry-run", "--no-version"])).toMatchObject({
      continueRelease: true,
      tag: true,
      dryRun: true,
      noVersion: true,
    });
    expect(parseReleaseArgs(["--otp", "123456"])).toMatchObject({ otp: "123456" });
    expect(parseReleaseArgs(["--packages", "spec,memory"])).toMatchObject({
      packagesArg: "spec,memory",
    });
  });

  it("allows a bump-only tree under --continue, and nothing else", () => {
    // Resuming a failed publish is the only reason a dirty tree may proceed.
    expect(checkReleaseTree({ dirty: true, onlyBumpDirty: true, continueRelease: true })).toEqual({
      note: "[release] --continue: tree holds the version bump; resuming the release.",
    });
    expect(
      checkReleaseTree({ dirty: true, onlyBumpDirty: true, continueRelease: false }).refusal,
    ).toContain("working tree is dirty");
    expect(
      checkReleaseTree({ dirty: true, onlyBumpDirty: false, continueRelease: true }).refusal,
    ).toContain("with --continue, a tree holding only the version bump is allowed");
    expect(
      checkReleaseTree({ dirty: false, onlyBumpDirty: false, continueRelease: false }),
    ).toEqual({});
  });

  it("selects the mode and whether changesets are applied", () => {
    const flags = (extra: Partial<ReturnType<typeof parseReleaseArgs>> = {}) => ({
      ...parseReleaseArgs([]),
      ...extra,
    });

    expect(releasePlan(flags())).toEqual({
      mode: "version (apply changesets)",
      applyChangesets: true,
    });
    expect(releasePlan(flags({ continueRelease: true }))).toEqual({
      mode: "continue (resume a failed release)",
      applyChangesets: false,
    });
    expect(releasePlan(flags({ packagesArg: "spec" }))).toEqual({
      mode: "manual --packages",
      applyChangesets: false,
    });
    expect(releasePlan(flags({ noVersion: true }))).toEqual({
      mode: "no-version (skip changeset version)",
      applyChangesets: false,
    });
  });

  it("stops only when applying changesets with none pending", () => {
    const base = parseReleaseArgs([]);
    expect(nothingToPublish(base, 0)).toBe(true);
    expect(nothingToPublish(base, 2)).toBe(false);
    // The three republish paths are exactly the ways to run without a changeset.
    expect(nothingToPublish({ ...base, continueRelease: true }, 0)).toBe(false);
    expect(nothingToPublish({ ...base, noVersion: true }, 0)).toBe(false);
    expect(nothingToPublish({ ...base, packagesArg: "spec" }, 0)).toBe(false);
  });

  it("validates --packages, naming the invalid entries and the valid ones", () => {
    expect(parsePackagesArg("spec,@adaptivemcp/memory", PUBLISHABLE)).toEqual({
      packages: ["@adaptivemcp/spec", "@adaptivemcp/memory"],
    });

    const invalid = parsePackagesArg("spec,nope", PUBLISHABLE);
    expect(invalid.packages).toBeUndefined();
    expect(invalid.error).toContain("unknown package(s): @adaptivemcp/nope");
    expect(invalid.error).toContain("@adaptivemcp/spec, @adaptivemcp/memory");
  });

  it("treats a duplicate publish as skipped, not failed", () => {
    // docs/RELEASE.md: the registry is eventually consistent, so a just-published version can
    // read as missing and npm then rejects the publish as a conflict — "NOT a failure".
    expect(isAlreadyPublishedError("npm error code EPUBLISHCONFLICT")).toBe(true);
    expect(
      isAlreadyPublishedError("You cannot publish over the previously published versions"),
    ).toBe(true);
    expect(isAlreadyPublishedError("cannot publish over 0.7.0")).toBe(true);
    expect(isAlreadyPublishedError("npm error code E401 Unauthorized")).toBe(false);
  });
});

describe("the pending-changeset guard", () => {
  const changeset = (frontmatter: string) => `---\n${frontmatter}\n---\n\nBody text.\n`;

  it("reads publishable names from the frontmatter", () => {
    expect(
      changedPackagesFrom(
        [
          { name: "brave-pandas.md", text: changeset('"@adaptivemcp/spec": minor') },
          { name: "calm-otters.md", text: changeset('"@adaptivemcp/memory": patch') },
        ],
        PUBLISHABLE,
      ),
    ).toEqual(["@adaptivemcp/spec", "@adaptivemcp/memory"]);
  });

  it("skips README.md and non-markdown files", () => {
    expect(
      changedPackagesFrom(
        [
          { name: "README.md", text: changeset('"@adaptivemcp/spec": minor') },
          { name: "config.json", text: changeset('"@adaptivemcp/memory": major') },
        ],
        PUBLISHABLE,
      ),
    ).toEqual([]);
  });

  it("filters names that are not publishable", () => {
    expect(
      changedPackagesFrom(
        [
          // A private example package can appear in a changeset; it must not reach the label.
          { name: "a.md", text: changeset('"@adaptivemcp/examples": patch') },
          { name: "b.md", text: changeset('"@adaptivemcp/spec": patch') },
        ],
        PUBLISHABLE,
      ),
    ).toEqual(["@adaptivemcp/spec"]);
  });

  it("accepts exactly patch, minor and major", () => {
    expect(
      changedPackagesFrom(
        [{ name: "a.md", text: changeset('"@adaptivemcp/spec": minor') }],
        PUBLISHABLE,
      ),
    ).toEqual(["@adaptivemcp/spec"]);
    for (const bump of ["version", "major!", "PATCH", ""]) {
      expect(
        changedPackagesFrom(
          [{ name: "a.md", text: changeset(`"@adaptivemcp/spec": ${bump}`) }],
          PUBLISHABLE,
        ),
      ).toEqual([]);
    }
  });

  it("ignores malformed or missing frontmatter", () => {
    expect(
      changedPackagesFrom(
        [
          { name: "no-frontmatter.md", text: '"@adaptivemcp/spec": minor\n' },
          { name: "unterminated.md", text: '---\n"@adaptivemcp/spec": minor\n' },
          { name: "unquoted.md", text: changeset("@adaptivemcp/spec: minor") },
        ],
        PUBLISHABLE,
      ),
    ).toEqual([]);
  });

  it("deduplicates across files, keeping first-seen order", () => {
    expect(
      changedPackagesFrom(
        [
          { name: "b.md", text: changeset('"@adaptivemcp/memory": patch') },
          { name: "a.md", text: changeset('"@adaptivemcp/spec": minor') },
          { name: "c.md", text: changeset('"@adaptivemcp/memory": major') },
        ],
        PUBLISHABLE,
      ),
    ).toEqual(["@adaptivemcp/memory", "@adaptivemcp/spec"]);
  });

  it("reads several entries from one frontmatter block", () => {
    expect(
      changedPackagesFrom(
        [
          {
            name: "a.md",
            text: changeset('"@adaptivemcp/spec": minor\n"@adaptivemcp/memory": patch'),
          },
        ],
        PUBLISHABLE,
      ),
    ).toEqual(["@adaptivemcp/spec", "@adaptivemcp/memory"]);
  });
});

describe("publish outcomes", () => {
  it("finds the packed tarball, and only a complete one", () => {
    expect(tarballIn(["package.json", "adaptivemcp-spec-0.7.0.tgz", "README.md"])).toBe(
      "adaptivemcp-spec-0.7.0.tgz",
    );
    expect(tarballIn(["package.json"])).toBeUndefined();
    // A partial download is not a tarball `npm publish` can use.
    expect(tarballIn(["adaptivemcp-spec-0.7.0.tgz.part"])).toBeUndefined();
  });

  it("treats a version the registry already serves as skipped, not failed", () => {
    // Eventual consistency: a just-published version reads as missing, the publish is
    // attempted, and npm answers with a conflict.
    expect(
      classifyPublishError("npm error code EPUBLISHCONFLICT\nnpm error cannot publish over 0.7.0"),
    ).toEqual({ status: "skipped" });
    expect(classifyPublishError("previously published")).toEqual({ status: "skipped" });
  });

  it("fails anything else, keeping the last four lines of output", () => {
    const raw = [
      "noise 1",
      "noise 2",
      "line 3",
      "line 4",
      "npm error code E401",
      "npm error Unauthorized",
    ].join("\n");
    expect(classifyPublishError(raw)).toEqual({
      status: "failed",
      error: "line 3 | line 4 | npm error code E401 | npm error Unauthorized",
    });
  });

  it("reports an empty failure without inventing detail", () => {
    expect(classifyPublishError("")).toEqual({ status: "failed", error: "" });
  });
});

describe("after the publish", () => {
  const candidates = ["@adaptivemcp/spec", "@adaptivemcp/memory"] as const;

  it("refuses to tag while a version is still missing from the registry", () => {
    // The rule behind the v0.6.0 incident: a tag is a claim about npm.
    expect(postPublishOutcome({ missing: 1, tag: true, candidates })).toEqual({
      status: "registry-gap",
    });
    expect(postPublishOutcome({ missing: 2, tag: false, candidates })).toEqual({
      status: "registry-gap",
    });
  });

  it("tags only when asked, and with the scope that was published", () => {
    expect(postPublishOutcome({ missing: 0, tag: false, candidates })).toEqual({
      status: "published",
    });
    expect(postPublishOutcome({ missing: 0, tag: true, candidates })).toEqual({
      status: "published",
      tagPackages: "@adaptivemcp/spec,@adaptivemcp/memory",
    });
  });
});

describe("trusted publishing", () => {
  it("skips the npm whoami precheck only when GitHub OIDC is available", () => {
    // `npm whoami` is not a trusted-publishing check; a plain Actions run without
    // `id-token: write` still has no way to publish, so it keeps the preflight.
    expect(skipsAuthPrecheck({})).toBe(false);
    expect(skipsAuthPrecheck({ GITHUB_ACTIONS: "true" })).toBe(false);
    expect(
      skipsAuthPrecheck({
        GITHUB_ACTIONS: "true",
        ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/token",
      }),
    ).toBe(true);
  });
});

describe("registry wait deadline", () => {
  it("defaults to 60s and honours the environment", () => {
    // A workstation should fail fast; a hosted run needs a longer ceiling than the registry's
    // "may take a few minutes".
    expect(registryWaitTimeout({})).toBe(60_000);
    expect(registryWaitTimeout({ RELEASE_REGISTRY_TIMEOUT_MS: "" })).toBe(60_000);
    expect(registryWaitTimeout({ RELEASE_REGISTRY_TIMEOUT_MS: "  " })).toBe(60_000);
    expect(registryWaitTimeout({ RELEASE_REGISTRY_TIMEOUT_MS: "300000" })).toBe(300_000);
  });

  it("refuses a value that would otherwise become a silent zero or a NaN deadline", () => {
    for (const bad of ["0", "-5000", "1.5", "abc", "5_000"]) {
      expect(() => registryWaitTimeout({ RELEASE_REGISTRY_TIMEOUT_MS: bad })).toThrow(
        /positive whole number of milliseconds/,
      );
    }
  });
});

describe("resume hint", () => {
  it("does not ask for an OTP when the workflow is the credential", () => {
    expect(resumeCommand({ ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid" })).toBe(
      "gh run rerun --failed",
    );
    expect(resumeCommand({})).toBe("node scripts/release.ts --continue --otp <NEW_CODE>");
  });
});
