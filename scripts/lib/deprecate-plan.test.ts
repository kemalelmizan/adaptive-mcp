/**
 * `scripts/deprecate.ts` decides which published versions are uninstallable and how to
 * deprecate them. The logic only ran against the live registry, so it was asserted by the
 * registry happening to contain broken versions.
 */
import { describe, expect, it } from "vitest";

import { compareVersions, deprecationSpecs, needsOtp, parsePackageList } from "./deprecate-plan.ts";

const WORKSPACE = { dependencies: { "@adaptivemcp/spec": "workspace:*" } };
const CLEAN = { dependencies: { "@adaptivemcp/spec": "^0.7.0" } };

describe("deprecation specs", () => {
  it("collapses a clean prefix to one `<=X` range", () => {
    // 1.0.0, 1.0.1, 2.0.0 are all broken and everything at or below 2.0.0 is broken.
    expect(
      deprecationSpecs("@adaptivemcp/runtime", {
        versions: { "1.0.0": WORKSPACE, "1.0.1": WORKSPACE, "2.0.0": WORKSPACE },
      }),
    ).toEqual(["@adaptivemcp/runtime@<=2.0.0"]);
  });

  it("names each broken version when a clean one sits below the highest", () => {
    // 1.0.0 is fine, so a `<=2.0.0` range would lie about it.
    expect(
      deprecationSpecs("@adaptivemcp/runtime", {
        versions: {
          "1.0.0": CLEAN,
          "1.1.0": WORKSPACE,
          "2.0.0": WORKSPACE,
        },
      }),
    ).toEqual(["@adaptivemcp/runtime@1.1.0", "@adaptivemcp/runtime@2.0.0"]);
  });

  it("does nothing when every published version is clean", () => {
    expect(deprecationSpecs("@adaptivemcp/spec", { versions: { "0.7.0": CLEAN } })).toEqual([]);
    expect(deprecationSpecs("@adaptivemcp/spec", {})).toEqual([]);
  });

  it("sorts prereleases below their release", () => {
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
    expect(compareVersions("1.0.0", "1.0.1")).toBeLessThan(0);
    // A prerelease of the highest broken version still gets the range.
    expect(
      deprecationSpecs("@adaptivemcp/x", {
        versions: { "1.0.0-rc.1": WORKSPACE, "1.0.0": WORKSPACE },
      }),
    ).toEqual(["@adaptivemcp/x@<=1.0.0"]);
  });
});

describe("the script's guards", () => {
  it("accepts bare names and rejects unknown ones", () => {
    expect(
      parsePackageList("runtime,memory", ["@adaptivemcp/runtime", "@adaptivemcp/memory"]),
    ).toEqual({ packages: ["@adaptivemcp/runtime", "@adaptivemcp/memory"] });
    expect(parsePackageList("runtime,nope", ["@adaptivemcp/runtime"])).toEqual({
      invalid: ["@adaptivemcp/nope"],
    });
  });

  it("requires an OTP except on a dry run", () => {
    expect(needsOtp(false, undefined)).toBe(true);
    expect(needsOtp(false, "123456")).toBe(false);
    expect(needsOtp(true, undefined)).toBe(false);
  });
});
