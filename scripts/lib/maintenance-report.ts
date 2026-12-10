/**
 * What `scripts/maintenance.ts status` and `stale-dist` print, as values.
 *
 * Both subcommands only ever ran against the real workspace, so their output was asserted by
 * the workspace happening to have the expected dist/ directories. Rendering is pure; the
 * script reads the filesystem and asks these.
 */

/** One package line in the `status` report. */
export interface PackageRow {
  name: string;
  version: string;
  /** A `dist/` output exists. */
  built: boolean;
  private?: boolean;
}

/** The `status` report: workspace state, then one line per package, then the publish set. */
export function statusLines(
  workspace: { sha: string; dirty: boolean },
  packages: readonly PackageRow[],
  publishable: readonly string[],
): string[] {
  return [
    `workspace @ ${workspace.sha}  dirty=${workspace.dirty}`,
    ...packages.map(
      (pkg) =>
        `  ${pkg.name.padEnd(28)} ${pkg.version.padEnd(8)} ${pkg.built ? "built" : "NO DIST"}` +
        (pkg.private ? " (private)" : ""),
    ),
    `publishable: ${publishable.join(", ")}`,
  ];
}

/** The package directories with no `dist/` output — the stale-dist list. */
export function staleDistDirs(
  dirs: readonly string[],
  hasDist: (dir: string) => boolean,
): string[] {
  return dirs.filter((dir) => !hasDist(dir));
}
