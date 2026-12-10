/**
 * scripts/deprecate.ts — deprecate published @adaptivemcp/* versions that still
 * carry `workspace:` dependency specs on the registry.
 *
 * Context: an older release path published with `npm publish`, which ships
 * `workspace:*` verbatim, so those versions are uninstallable by consumers
 * (EUNSUPPORTEDPROTOCOL). npm versions are immutable — they can never be fixed
 * in place — so the remedy is to *deprecate* them with a pointer to a working
 * version. See #20.
 *
 * The set is computed from the registry (any version whose manifest declares a
 * `workspace:` dependency), so there is no hard-coded version list to drift.
 * Where a package's broken versions are exactly every version at or below the
 * highest broken one, they are deprecated with a single `<=X` range instead of
 * one call per version — which keeps a single 2FA OTP valid for the whole run.
 *
 * Usage:
 *   node scripts/deprecate.ts --dry-run            # list the plan (no auth, no changes)
 *   node scripts/deprecate.ts --otp <CODE>         # deprecate each (one OTP for all)
 *   node scripts/deprecate.ts --otp <CODE> --packages runtime,memory
 *   node scripts/deprecate.ts --otp <CODE> --message "use a newer version"
 *
 * Requires npm publish rights (an npm session or token). With 2FA on, pass
 * `--otp`/`NPM_OTP` — the code is reused across every `npm deprecate` call.
 */

import {
  deprecationSpecs,
  needsOtp,
  parsePackageList,
  type Packument,
} from "./lib/deprecate-plan.ts";
import { PUBLISHABLE_PACKAGES, npmRegistry, runAsync } from "./lib/workspace.ts";

const DRY_RUN = process.argv.includes("--dry-run");
const OTP_INDEX = process.argv.indexOf("--otp");
const OTP = OTP_INDEX >= 0 ? process.argv[OTP_INDEX + 1] : process.env.NPM_OTP;
const MSG_INDEX = process.argv.indexOf("--message");
const MESSAGE =
  (MSG_INDEX >= 0 ? process.argv[MSG_INDEX + 1] : undefined) ??
  "broken workspace: dependency spec — install a newer version";
const PKG_INDEX = process.argv.indexOf("--packages");
const PACKAGES_ARG = PKG_INDEX >= 0 ? process.argv[PKG_INDEX + 1] : undefined;

const PUBLISHABLE = PUBLISHABLE_PACKAGES as readonly string[];

async function fetchPackument(pkg: string): Promise<Packument | null> {
  const url = `${npmRegistry()}${encodeURIComponent(pkg)}`;
  try {
    const res = await fetch(url, { headers: { accept: "application/json" } });
    if (!res.ok) return null;
    return (await res.json()) as Packument;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  if (needsOtp(DRY_RUN, OTP)) {
    console.error(
      "[deprecate] an OTP is required to deprecate (2FA). Pass --otp <CODE> or set NPM_OTP.\n" +
        "[deprecate] run with --dry-run to preview the plan without authenticating.",
    );
    process.exit(1);
  }

  const parsed = PACKAGES_ARG ? parsePackageList(PACKAGES_ARG, PUBLISHABLE) : {};
  if (parsed.invalid) {
    console.error(`[deprecate] unknown package(s): ${parsed.invalid.join(", ")}`);
    process.exit(1);
  }
  const packages = parsed.packages ?? [...PUBLISHABLE];

  console.log(`[deprecate] registry: ${npmRegistry()}`);
  console.log(`[deprecate] mode: ${DRY_RUN ? "dry-run (list only)" : "deprecate"}`);
  console.log(`[deprecate] message: ${MESSAGE}`);

  const planned: string[] = [];
  for (const pkg of packages) {
    const packument = await fetchPackument(pkg);
    if (!packument) {
      console.log(`[deprecate]   ? ${pkg}: not on the registry — skipped`);
      continue;
    }
    const specs = deprecationSpecs(pkg, packument);
    if (specs.length === 0) {
      console.log(`[deprecate]   = ${pkg}: no workspace: versions — nothing to do`);
      continue;
    }
    planned.push(...specs);
    const shown = specs.map((s) => s.slice(pkg.length + 1)).join(", ");
    console.log(`[deprecate]   • ${pkg}: ${shown}`);
  }

  if (planned.length === 0) {
    console.log("[deprecate] nothing to deprecate.");
    return;
  }

  if (DRY_RUN) {
    console.log(`[deprecate] dry-run: would deprecate ${planned.length} spec(s).`);
    return;
  }

  // Sequential on purpose: the same OTP is reused across calls, and deprecate
  // is cheap. Report per-spec so a mid-run failure is obvious.
  let ok = 0;
  const failed: string[] = [];
  for (const spec of planned) {
    try {
      await runAsync("npm", ["deprecate", spec, MESSAGE, "--otp", OTP!]);
      console.log(`[deprecate]   ✓ ${spec}`);
      ok += 1;
    } catch (error) {
      const e = error as { stderr?: string; message?: string };
      const detail = `${e.stderr ?? ""}\n${e.message ?? ""}`
        .trim()
        .split("\n")
        .slice(-2)
        .join(" | ");
      console.log(`[deprecate]   ✗ ${spec} — ${detail}`);
      failed.push(spec);
    }
  }

  console.log(`[deprecate] deprecated ${ok}, failed ${failed.length}`);
  if (failed.length > 0) {
    console.error("[deprecate] FAILED:", failed.join(", "));
    console.error("[deprecate] re-run with a fresh OTP: node scripts/deprecate.ts --otp <CODE>");
    process.exit(1);
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
