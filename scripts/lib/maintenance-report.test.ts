/**
 * `scripts/maintenance.ts status` / `stale-dist` output, pinned without a workspace whose
 * dist/ happens to be built (or not). Both were only ever asserted by their side effects on
 * this machine.
 */
import { describe, expect, it } from "vitest";

import { staleDistDirs, statusLines } from "./maintenance-report.ts";

describe("maintenance status", () => {
  it("renders the workspace line, one line per package, and the publish set", () => {
    expect(
      statusLines(
        { sha: "abc1234", dirty: true },
        [
          { name: "@adaptivemcp/spec", version: "0.7.0", built: true },
          { name: "@adaptivemcp/examples", version: "0.0.1", built: false, private: true },
        ],
        ["@adaptivemcp/spec", "@adaptivemcp/memory"],
      ),
    ).toEqual([
      "workspace @ abc1234  dirty=true",
      "  @adaptivemcp/spec            0.7.0    built",
      "  @adaptivemcp/examples        0.0.1    NO DIST (private)",
      "publishable: @adaptivemcp/spec, @adaptivemcp/memory",
    ]);
  });
});

describe("maintenance stale-dist", () => {
  it("lists exactly the dirs without a dist output", () => {
    const dirs = ["packages/spec", "packages/memory", "examples"];
    expect(staleDistDirs(dirs, (dir) => dir !== "examples")).toEqual(["examples"]);
    expect(staleDistDirs(dirs, () => true)).toEqual([]);
  });

  it("treats every dir as stale when nothing is built", () => {
    expect(staleDistDirs(["a", "b"], () => false)).toEqual(["a", "b"]);
  });
});
