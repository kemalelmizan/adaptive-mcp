/**
 * The tag claims a release the registry can actually serve (#55).
 *
 * `version-release.ts` refuses to tag while any package in scope is missing from npm: v0.6.0
 * was tagged while `memory@0.6.0` was never published. The guard used to be inline in a
 * script that runs git at import time, so nothing tested it; the decision now lives in
 * `release-gate.ts` with the registry checkers injected.
 */
import { describe, expect, it } from "vitest";

import { RegistryGapError, assertPublished, type RegistryGateOptions } from "./release-gate.ts";
import type { MissingPackage } from "./workspace.ts";

const GAP: MissingPackage[] = [{ pkg: "@adaptivemcp/memory", version: "0.6.0" }];

function gate(overrides: Partial<RegistryGateOptions> = {}) {
  const calls: string[] = [];
  const logs: string[] = [];
  const options: RegistryGateOptions = {
    scope: ["@adaptivemcp/memory"],
    dryRun: true,
    skip: false,
    find: async () => {
      calls.push("find");
      return GAP;
    },
    wait: async () => {
      calls.push("wait");
      return GAP;
    },
    log: (line) => {
      logs.push(line);
    },
    ...overrides,
  };
  return { options, calls, logs };
}

describe("the tag's registry check", () => {
  it("refuses to tag when a package in scope is absent from the registry", async () => {
    const { options } = gate();

    const error = await assertPublished(options).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(RegistryGapError);
    expect((error as RegistryGapError).message).toContain("refusing to tag");
    // The error carries the gap so the script can name each missing version.
    expect((error as RegistryGapError).missing).toEqual(GAP);
  });

  it("permits the tag when every package in scope is present", async () => {
    const { options, logs } = gate({ find: async () => [], wait: async () => [] });

    await expect(assertPublished(options)).resolves.toBeUndefined();
    expect(logs.join("\n")).toContain("verified 1 package version(s)");
  });

  it("reports gaps now on a dry run, and waits for the registry on a real run", async () => {
    const dry = gate();
    await assertPublished(dry.options).catch(() => {});
    expect(dry.calls).toEqual(["find"]);

    const real = gate({ dryRun: false });
    await assertPublished(real.options).catch(() => {});
    expect(real.calls).toEqual(["wait"]);
  });

  it("--skip-verify bypasses the check and says so", async () => {
    const { options, calls, logs } = gate({ skip: true });

    await assertPublished(options);

    expect(calls).toEqual([]);
    expect(logs.join("\n")).toContain("--skip-verify");
  });
});
