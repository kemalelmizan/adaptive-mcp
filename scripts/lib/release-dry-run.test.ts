/**
 * `scripts/README.md`: `release.ts --dry-run` "previews pending changesets; no mutation".
 *
 * The guarantee is an early return in `main()`, before the tree check, `changeset version`
 * and the publish waves — so it needs a real process to exercise. The environment is pinned
 * to an empty npm userconfig: if the guard is ever removed, the run stops at the login check
 * instead of publishing anything.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PUBLISHABLE_PACKAGES, REPO_ROOT } from "./workspace.ts";

function digest(files: readonly string[]): string {
  const hash = createHash("sha256");
  for (const file of files) hash.update(readFileSync(file)).update("\0");
  return hash.digest("hex");
}

describe("release.ts --dry-run", () => {
  it("previews the pending changesets without mutating the workspace", () => {
    const dir = mkdtempSync(join(tmpdir(), "release-dry-run-"));
    const userconfig = join(dir, "npmrc");
    writeFileSync(userconfig, "");
    const env: NodeJS.ProcessEnv = { ...process.env, NPM_CONFIG_USERCONFIG: userconfig };
    delete env.NPM_TOKEN;

    const manifests = PUBLISHABLE_PACKAGES.map((pkg) =>
      join(REPO_ROOT, "packages", pkg.replace("@adaptivemcp/", ""), "package.json"),
    );
    const changesetDir = join(REPO_ROOT, ".changeset");
    const changesets = () => readdirSync(changesetDir).sort().join(",");
    const before = `${digest(manifests)}|${changesets()}`;

    const out = execFileSync(
      process.execPath,
      [join(REPO_ROOT, "scripts", "release.ts"), "--dry-run"],
      { cwd: REPO_ROOT, encoding: "utf8", env, timeout: 90_000 },
    );

    expect(out).toContain("--dry-run: previewing pending changesets");
    expect(out).toContain("no build, no publish, no version bump");
    // It still previews the ordering the real run would use.
    expect(out).toContain("publish waves");

    // No version bump, no consumed changesets: the workspace is byte-identical.
    expect(`${digest(manifests)}|${changesets()}`).toBe(before);

    rmSync(dir, { recursive: true, force: true });
  }, 120_000);
});
