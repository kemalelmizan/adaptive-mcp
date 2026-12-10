/**
 * The generation contract of `scripts/docs.ts`, kept pure.
 *
 * `docs/*.md` in the site repo (and the two READMEs) carry the package tables between
 * marker comments; the prose around them is hand-written and must survive regeneration.
 * The script ran only against the real workspace, so both halves of that sentence were
 * asserted by "nobody had edited the markers".
 */

/** The npm badge the published table renders instead of a literal version. */
export function badge(name: string): string {
  return `[![npm](https://img.shields.io/npm/v/${name})](https://www.npmjs.com/package/${name})`;
}

export interface TablePackage {
  name: string;
  description?: string;
}

/** The published-packages table: name, live npm badge, package description. */
export function publishedTable(pkgs: readonly TablePackage[]): string {
  const rows = pkgs.map(
    (pkg) => `| \`${pkg.name}\` | ${badge(pkg.name)} | ${pkg.description ?? ""} |`,
  );
  return ["| Package | Version | Description |", "| --- | --- | --- |", ...rows].join("\n");
}

/** The responsibilities table: name and description only. */
export function responsibilitiesTable(pkgs: readonly TablePackage[]): string {
  const rows = pkgs.map((pkg) => `| \`${pkg.name}\` | ${pkg.description ?? ""} |`);
  return ["| Package | Responsibility |", "| --- | --- |", ...rows].join("\n");
}

/**
 * Replace the text between `<!-- marker:start -->` and `<!-- marker:end -->`.
 *
 * Everything outside the two tags — the prose a maintainer wrote — is preserved verbatim.
 * A missing or reversed pair throws: silently appending would duplicate the table on every
 * run, and silently skipping would leave the docs stale without saying so.
 */
export function replaceRegion(text: string, marker: string, content: string): string {
  const startTag = `<!-- ${marker}:start -->`;
  const endTag = `<!-- ${marker}:end -->`;
  const i = text.indexOf(startTag);
  const j = text.indexOf(endTag);
  if (i === -1 || j === -1 || j < i) {
    throw new Error(`markers "${marker}" not found`);
  }
  const before = text.slice(0, i + startTag.length);
  const after = text.slice(j);
  return `${before}\n${content}\n${after}`;
}
