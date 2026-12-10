/**
 * scripts/build.ts — build the publishable Adaptive MCP packages.
 *
 * Builds every `@adaptivemcp/*` library package (the same set that `release.ts`
 * publishes). The `examples` and `apps` workspaces are excluded — they are
 * runnable demos, not distributable libraries.
 *
 * Usage:
 *   node scripts/build.ts            # build all publishable packages
 *   node scripts/build.ts --check    # build, then fail if git tree is dirty
 *                                     # (used by `pnpm ci` to catch missing rebuilds)
 */

import { buildOutputDrift } from "./lib/build-check.ts";
import { PUBLISHABLE_PACKAGES, pnpm, dirtyFiles, gitSha } from "./lib/workspace.ts";

const CHECK = process.argv.includes("--check");

function main(): void {
  console.log(`[build] publishable packages: ${PUBLISHABLE_PACKAGES.join(", ")}`);
  console.log(`[build] workspace @ ${gitSha()}`);

  // Snapshot before building: the check is about files *the build* touched. A developer's
  // open edit is not a missing rebuild, and treating it as one made this unusable outside a
  // pristine checkout.
  const before = CHECK ? dirtyFiles() : [];
  pnpm(["-r", ...PUBLISHABLE_PACKAGES.flatMap((p) => ["--filter", p]), "run", "build"]);

  console.log("[build] done.");
  if (CHECK) {
    const drift = buildOutputDrift(before, dirtyFiles());
    if (drift.length > 0) {
      console.error(
        `[build] --check: the build changed ${drift.length} committed file(s) — commit the ` +
          "regenerated dist/ outputs (or adjust .gitignore):",
      );
      for (const file of drift) console.error(`[build]   ${file}`);
      process.exit(1);
    }
  }
}

main();
