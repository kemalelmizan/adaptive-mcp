/**
 * The format gate's rule: AGENTS.md says a **new** file, or a file that was already clean at
 * the merge base, must be formatted; a file that was already drifting is listed as a warning
 * and not gated (#49). That distinction is what keeps the gate from forcing a mass reformat —
 * and from quietly letting a mangled new file through.
 */
import { describe, expect, it } from "vitest";

import { baseCandidates, classifyFormatFile } from "./format-gate.mjs";

describe("the format gate's merge-base rule", () => {
  it("has nothing to say about a file that is formatted now", () => {
    for (const existedAtBase of [true, false]) {
      for (const formattedAtBase of [true, false, undefined]) {
        expect(classifyFormatFile({ formattedNow: true, existedAtBase, formattedAtBase })).toBe(
          "clean",
        );
      }
    }
  });

  it("grandfathers drift that was already there at the merge base", () => {
    expect(
      classifyFormatFile({ formattedNow: false, existedAtBase: true, formattedAtBase: false }),
    ).toBe("grandfathered");
  });

  it("fails a new unformatted file: it has no excuse", () => {
    expect(
      classifyFormatFile({ formattedNow: false, existedAtBase: false, formattedAtBase: undefined }),
    ).toBe("violation");
    // A file that existed but was clean at the base is this change's drift, not the base's.
    expect(
      classifyFormatFile({ formattedNow: false, existedAtBase: true, formattedAtBase: true }),
    ).toBe("violation");
  });

  it("tries FORMAT_BASE first, then origin/main, main and HEAD~1", () => {
    expect(baseCandidates({})).toEqual(["origin/main", "main", "HEAD~1"]);
    expect(baseCandidates({ FORMAT_BASE: "v0.7.0" })).toEqual([
      "v0.7.0",
      "origin/main",
      "main",
      "HEAD~1",
    ]);
    // An empty override is "unset", not a ref named "".
    expect(baseCandidates({ FORMAT_BASE: "" })).toEqual(["origin/main", "main", "HEAD~1"]);
  });
});
