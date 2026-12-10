/**
 * `scripts/deprecate.ts` decides which published versions are uninstallable and how to
 * deprecate them; the script only talks to npm. The decisions were inline in a script that
 * needs registry access, so they were asserted by the registry happening to contain broken
 * versions.
 */

export interface VersionManifest {
  dependencies?: Record<string, string>;
  deprecated?: string;
}

export interface Packument {
  versions?: Record<string, VersionManifest>;
}

/** Parse `MAJOR.MINOR.PATCH[-pre]` into comparable parts. */
export function parseVersion(version: string): [number, number, number, string] {
  const [core = "", pre = ""] = version.split("-", 2);
  const [maj = 0, min = 0, pat = 0] = core.split(".").map((n) => Number(n));
  return [maj, min, pat, pre];
}

/** Semver compare (prerelease sorts below its release). */
export function compareVersions(a: string, b: string): number {
  const [a1, a2, a3, apre] = parseVersion(a);
  const [b1, b2, b3, bpre] = parseVersion(b);
  if (a1 !== b1) return a1 - b1;
  if (a2 !== b2) return a2 - b2;
  if (a3 !== b3) return a3 - b3;
  if (!apre && bpre) return 1;
  if (apre && !bpre) return -1;
  return apre < bpre ? -1 : apre > bpre ? 1 : 0;
}

/** A published version is "broken" when it declares a `workspace:` dependency. */
export function hasWorkspaceDep(manifest: VersionManifest): boolean {
  return Object.values(manifest.dependencies ?? {}).some((spec) =>
    String(spec).startsWith("workspace:"),
  );
}

/**
 * The deprecate spec for one package: a single `<=X` range when the broken versions are
 * exactly the prefix at or below the highest broken one, else one spec per broken version.
 *
 * The range is what keeps a single 2FA OTP valid for the whole run; when a clean version sits
 * *below* the highest broken one, a range would lie about it, so each version is named.
 */
export function deprecationSpecs(pkg: string, packument: Packument): string[] {
  const versions = Object.keys(packument.versions ?? {});
  const broken = versions.filter((version) => hasWorkspaceDep(packument.versions![version]!));
  if (broken.length === 0) return [];

  const highestBroken = broken.reduce((a, b) => (compareVersions(a, b) >= 0 ? a : b));
  const atOrBelow = versions.filter((version) => compareVersions(version, highestBroken) <= 0);
  const isCleanPrefix = atOrBelow.length === broken.length;

  if (isCleanPrefix) return [`${pkg}@<=${highestBroken}`];
  return broken.sort(compareVersions).map((version) => `${pkg}@${version}`);
}

/** `--packages` validation, returning what was wrong instead of exiting. */
export function parsePackageList(
  raw: string,
  publishable: readonly string[],
): { packages?: string[]; invalid?: string[] } {
  const packages = raw
    .split(",")
    .map((entry) => entry.trim())
    .map((entry) => (entry.startsWith("@adaptivemcp/") ? entry : `@adaptivemcp/${entry}`))
    .filter(Boolean);
  const invalid = packages.filter((pkg) => !publishable.includes(pkg));
  return invalid.length > 0 ? { invalid } : { packages };
}

/** Deprecating needs a 2FA code; a dry run only lists the plan and needs none. */
export function needsOtp(dryRun: boolean, otp: string | undefined): boolean {
  return !dryRun && !otp;
}
