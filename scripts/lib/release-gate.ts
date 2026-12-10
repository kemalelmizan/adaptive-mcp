/**
 * The pre-tag registry check, as a seam.
 *
 * `version-release.ts` refuses to tag while a package in scope is absent from npm: the tag is
 * a claim about the registry, and v0.6.0 was tagged while `memory@0.6.0` was never published
 * (#55). The decision lives here, with the checkers injected, so it can be tested without
 * git, npm, or argv — the script itself was the only place this guard existed.
 */
import type { MissingPackage } from "./workspace.ts";

export interface RegistryGateOptions {
  /** Published package names the tag will claim. */
  scope: readonly string[];
  /**
   * A dry run reports the gaps as they are now; a real run gives the registry a moment to
   * catch up with the publish it was just asked to serve.
   */
  dryRun: boolean;
  /** `--skip-verify`: tag anyway, for when the registry itself cannot be read. */
  skip: boolean;
  find: (scope: readonly string[]) => Promise<MissingPackage[]>;
  wait: (scope: readonly string[]) => Promise<MissingPackage[]>;
  log?: (message: string) => void;
}

/** Thrown when the tag would name versions npm cannot serve. */
export class RegistryGapError extends Error {
  readonly missing: MissingPackage[];

  constructor(missing: MissingPackage[]) {
    super(`refusing to tag: ${missing.length} version(s) are not on the registry`);
    this.name = "RegistryGapError";
    this.missing = missing;
  }
}

/**
 * Resolve when every package in scope is on the registry; throw {@link RegistryGapError}
 * when one is missing. `--skip-verify` bypasses the check and says so in the log, because a
 * silent bypass would make the tag look verified.
 */
export async function assertPublished(options: RegistryGateOptions): Promise<void> {
  if (options.skip) {
    options.log?.("[version-release] --skip-verify: tagging without checking the registry");
    return;
  }

  const missing = options.dryRun
    ? await options.find(options.scope)
    : await options.wait(options.scope);

  if (missing.length > 0) throw new RegistryGapError(missing);
  options.log?.(
    `[version-release] verified ${options.scope.length} package version(s) on the registry`,
  );
}
