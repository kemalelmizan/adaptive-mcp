/**
 * `scripts/build.ts --check` is documented as "used by `pnpm ci` to catch missing rebuilds".
 * The rule is not "tree clean after building" — that fails on any open edit — but "the build
 * changed files that are committed". Pinned here without running a build.
 */
import { describe, expect, it } from "vitest";

import { buildOutputDrift } from "./build-check.ts";

describe("build --check drift", () => {
  it("is empty when the build changed nothing", () => {
    expect(buildOutputDrift([], [])).toEqual([]);
    expect(buildOutputDrift(["packages/spec/dist/x.d.ts"], ["packages/spec/dist/x.d.ts"])).toEqual(
      [],
    );
  });

  it("reports only the files the build made dirty", () => {
    // `src/edit.ts` was already open before the build: a developer's edit is not stale dist.
    expect(
      buildOutputDrift(["src/edit.ts"], ["src/edit.ts", "packages/memory/dist/store.js"]),
    ).toEqual(["packages/memory/dist/store.js"]);
  });

  it("lists drift deterministically, whatever order git reports", () => {
    expect(buildOutputDrift([], ["b.js", "a.js"])).toEqual(["a.js", "b.js"]);
  });
});
