/**
 * `scripts/docs.ts` regenerates the package tables between marker comments in three
 * repositories. Two claims had no test: the markdown it renders (from `package.json`), and
 * that regeneration preserves the prose around the markers.
 */
import { describe, expect, it } from "vitest";

import { badge, publishedTable, replaceRegion, responsibilitiesTable } from "./docs-tables.ts";

const PACKAGES = [
  { name: "@adaptivemcp/spec", description: "The extension spec" },
  { name: "@adaptivemcp/memory", description: "Store and derived view" },
];

describe("the generated package tables", () => {
  it("renders the published table with a live npm badge, not a literal version", () => {
    expect(publishedTable(PACKAGES)).toBe(
      [
        "| Package | Version | Description |",
        "| --- | --- | --- |",
        "| `@adaptivemcp/spec` | [![npm](https://img.shields.io/npm/v/@adaptivemcp/spec)](https://www.npmjs.com/package/@adaptivemcp/spec) | The extension spec |",
        "| `@adaptivemcp/memory` | [![npm](https://img.shields.io/npm/v/@adaptivemcp/memory)](https://www.npmjs.com/package/@adaptivemcp/memory) | Store and derived view |",
      ].join("\n"),
    );
    expect(badge("@adaptivemcp/spec")).toContain("img.shields.io/npm/v/@adaptivemcp/spec");
  });

  it("renders the responsibilities table, and an empty description as an empty cell", () => {
    expect(responsibilitiesTable([...PACKAGES, { name: "@adaptivemcp/x" }])).toBe(
      [
        "| Package | Responsibility |",
        "| --- | --- |",
        "| `@adaptivemcp/spec` | The extension spec |",
        "| `@adaptivemcp/memory` | Store and derived view |",
        "| `@adaptivemcp/x` |  |",
      ].join("\n"),
    );
  });
});

describe("regenerating between markers", () => {
  const DOC = [
    "# Packages",
    "",
    "Hand-written prose before the table.",
    "",
    "<!-- packages:published:start -->",
    "| old | table |",
    "<!-- packages:published:end -->",
    "",
    "Hand-written prose after, which must survive.",
  ].join("\n");

  it("replaces only what is between the markers", () => {
    const out = replaceRegion(DOC, "packages:published", "NEW TABLE");

    expect(out).toContain("Hand-written prose before the table.");
    expect(out).toContain("Hand-written prose after, which must survive.");
    expect(out).toContain(
      "<!-- packages:published:start -->\nNEW TABLE\n<!-- packages:published:end -->",
    );
    expect(out).not.toContain("| old | table |");
  });

  it("is idempotent, so a second run changes nothing", () => {
    const once = replaceRegion(DOC, "packages:published", "NEW TABLE");
    expect(replaceRegion(once, "packages:published", "NEW TABLE")).toBe(once);
  });

  it("refuses to run when the markers are missing or reversed", () => {
    expect(() => replaceRegion(DOC, "packages:responsibilities", "X")).toThrow(
      /markers "packages:responsibilities" not found/,
    );
    // A start tag after its end tag is a corrupt document, not an empty region.
    const reversed = "<!-- m:end -->\ntext\n<!-- m:start -->";
    expect(() => replaceRegion(reversed, "m", "X")).toThrow(/markers "m" not found/);
  });
});
