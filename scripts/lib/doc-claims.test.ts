/**
 * `scripts/check-docs.ts`'s decisions, pinned without a repository whose docs happen to be
 * consistent. Both rules here encode failures that shipped: a ROADMAP marker outliving the
 * code (and a status understating it), and a published package depending on an unpublished
 * one.
 */
import { describe, expect, it } from "vitest";

import {
  citationFailures,
  claimFailures,
  packageInventoryFailures,
  proseClaimFailures,
  readmeTableFailures,
  releaseWorkflowFailures,
  roadmapInventoryFailures,
  publishClosureFailures,
  quotedVersionFailures,
  roadmapRow,
  statusLevel,
  type DependencyManifest,
  type DocClaim,
} from "./doc-claims.ts";

const CLAIM: DocClaim = {
  id: "6a",
  capability: "glob pattern matching",
  file: "packages/approval/src/gate.ts",
  pattern: /matchGlob\s*\(/,
  minStatus: "done",
};

function roadmap(level: "none" | "partial" | "done", id = "6a"): string {
  const marker = level === "done" ? "✅ done" : level === "partial" ? "🟡 partial" : "planned";
  return ["| id | status |", "| --- | --- |", `| ${id} | ${marker} |`].join("\n");
}

describe("roadmap rows", () => {
  it("finds a row whose id cell is padded, and does not confuse a longer id", () => {
    // Prettier right-pads markdown cells; the check used to require exactly `| 6a |`.
    const padded = "| id | status |\n| --- | --- |\n| 6a    | ✅ done |\n| 6a1 | ✅ done |";
    expect(roadmapRow(padded, "6a")).toBe("| 6a    | ✅ done |");
    expect(roadmapRow(padded, "6a1")).toBe("| 6a1 | ✅ done |");
    expect(roadmapRow(padded, "6b")).toBeUndefined();
  });

  it("reads ✅ as done, 🟡 as partial, and nothing else as no marker", () => {
    expect(statusLevel("| 6a | ✅ done |")).toBe("done");
    expect(statusLevel("| 6a | 🟡 partial |")).toBe("partial");
    expect(statusLevel("| 6a | planned |")).toBe("none");
    // A row that mentions both is done: the stronger marker is the claim.
    expect(statusLevel("| 6a | ✅ done (🟡 backlog item) |")).toBe("done");
  });
});

describe("claim verdicts", () => {
  const read = (file: string) => (file === CLAIM.file ? "class Gate { matchGlob() {} }" : "");

  it("accepts an implemented claim at or above its minimum status", () => {
    expect(claimFailures([CLAIM], roadmap("done"), read)).toEqual([]);
    expect(claimFailures([{ ...CLAIM, minStatus: "partial" }], roadmap("partial"), read)).toEqual(
      [],
    );
  });

  it("fails when the code implements a capability the plan does not mark", () => {
    expect(claimFailures([CLAIM], roadmap("none"), read)).toEqual([
      expect.stringContaining("is implemented in packages/approval/src/gate.ts"),
    ]);
  });

  it("fails when a marker outlives the code", () => {
    const gone = () => "";
    expect(claimFailures([CLAIM], roadmap("partial"), gone)).toEqual([
      expect.stringContaining('ROADMAP row claims "partial" but no probe matched'),
    ]);
  });

  it("fails when a claim declared done is only partial", () => {
    expect(claimFailures([CLAIM], roadmap("partial"), read)).toEqual([
      expect.stringContaining("is declared done but the ROADMAP row is only partial"),
    ]);
  });

  it("fails when there is no row to compare against", () => {
    expect(claimFailures([CLAIM], "| id | status |\n| --- | --- |", read)).toEqual([
      "claim 6a: no ROADMAP row to compare against",
    ]);
  });
});

describe("publishable dependency closure", () => {
  const publishable = ["@adaptivemcp/spec", "@adaptivemcp/memory"];

  it("fails a published package that depends on an unpublished @adaptivemcp package", () => {
    // This shipped broken once: `routing` and `evaluation` both depended on an
    // unpublished `graph-analysis`, and `workspace:` resolution hid it locally.
    expect(
      publishClosureFailures(
        [
          {
            name: "@adaptivemcp/routing",
            dir: "packages/routing",
            dependencies: { "@adaptivemcp/graph-analysis": "workspace:*" },
          },
        ],
        [...publishable, "@adaptivemcp/routing"],
      ),
    ).toEqual([expect.stringContaining("depends on unpublished @adaptivemcp/graph-analysis")]);
  });

  it("accepts published-to-published and ignores non-adaptivemcp dependencies", () => {
    expect(
      publishClosureFailures(
        [
          {
            name: "@adaptivemcp/routing",
            dir: "packages/routing",
            dependencies: { "@adaptivemcp/spec": "workspace:*", zod: "^3.23.0" },
          },
        ],
        [...publishable, "@adaptivemcp/routing"],
      ),
    ).toEqual([]);
  });

  it("only constrains publishable packages", () => {
    // A private example may depend on anything; nothing is installed from it.
    expect(
      publishClosureFailures(
        [
          {
            name: "@adaptivemcp/examples",
            dir: "examples",
            dependencies: { "@adaptivemcp/not-published": "workspace:*" },
          },
        ],
        publishable,
      ),
    ).toEqual([]);
  });
});

describe("prose citations", () => {
  const existsIn =
    (paths: readonly string[]) =>
    (path: string): boolean =>
      paths.includes(path);

  it("fails a cited in-repo path that does not exist", () => {
    expect(
      citationFailures(
        [{ label: "docs/x.md", text: "see `docs/ROADMAP.md` and `docs/GONE.md`." }],
        {},
        existsIn(["docs/ROADMAP.md"]),
      ),
    ).toEqual(["docs/x.md cites `docs/GONE.md`, which does not exist"]);
  });

  it("checks the path behind trailing punctuation", () => {
    // Prose writes `docs/ROADMAP.md`. and `examples/src/scenarios/` — the suffix is not
    // part of the path.
    expect(
      citationFailures(
        [{ label: "README.md", text: "`docs/ROADMAP.md`. `examples/src/`" }],
        {},
        existsIn(["docs/ROADMAP.md", "examples/src"]),
      ),
    ).toEqual([]);
  });

  it("passes an exemption that still carries a missing path", () => {
    // The real case: docs/doubts.md cites proposed files inside the upstream SDK.
    expect(
      citationFailures(
        [{ label: "docs/doubts.md", text: "`packages/sdk/src/client.ts`" }],
        { "docs/doubts.md": [{ prefix: "packages/sdk/", reason: "upstream SDK" }] },
        existsIn([]),
      ),
    ).toEqual([]);
  });

  it("fails an exemption that matches nothing", () => {
    expect(
      citationFailures(
        [{ label: "docs/doubts.md", text: "no citations here" }],
        { "docs/doubts.md": [{ prefix: "packages/sdk/", reason: "upstream SDK" }] },
        existsIn([]),
      ),
    ).toEqual(["docs/doubts.md exemption for `packages/sdk/*` matches nothing; remove it"]);
  });

  it("fails an exemption whose paths now exist", () => {
    // The allowlist may only shrink: once the proposed files are real, the exemption
    // exempts nothing and is exactly the stale entry that lets the list rot.
    expect(
      citationFailures(
        [{ label: "docs/doubts.md", text: "`packages/sdk/src/client.ts`" }],
        { "docs/doubts.md": [{ prefix: "packages/sdk/", reason: "upstream SDK" }] },
        existsIn(["packages/sdk/src/client.ts"]),
      ),
    ).toEqual([
      "docs/doubts.md exemption for `packages/sdk/*` is no longer needed — every cited path exists; remove it",
    ]);
  });

  it("ignores citations that are not in-repo paths", () => {
    // Bare package names and URLs are claims about the world, not about this checkout.
    expect(
      citationFailures(
        [{ label: "README.md", text: "`zod` and `https://example.com/x`" }],
        {},
        existsIn([]),
      ),
    ).toEqual([]);
  });

  it("only applies a document's own exemptions", () => {
    const text = "`packages/sdk/src/client.ts`";
    expect(
      citationFailures(
        [{ label: "docs/other.md", text }],
        { "docs/doubts.md": [{ prefix: "packages/sdk/", reason: "upstream SDK" }] },
        existsIn([]),
      ),
    ).toEqual(["docs/other.md cites `packages/sdk/src/client.ts`, which does not exist"]);
  });
});

describe("stale prose guards", () => {
  const guard = {
    capability: "the agent repo has an HTTP MCP transport",
    probeFile: "../agent/src/mcp/http.ts",
    probe: /class HttpToolset/,
    forbidden: /no HTTP transport in the agent yet/,
  };
  const stale = "Roadmap: no HTTP transport in the agent yet.";
  const files = (checkout: Record<string, string>) => ({
    exists: (path: string) => Object.hasOwn(checkout, path),
    read: (path: string) => checkout[path] ?? "",
  });

  it("fails when the probe is present, matches, and the sentence survived", () => {
    expect(
      proseClaimFailures(
        [guard],
        "docs/ROADMAP.md",
        stale,
        files({ [guard.probeFile]: "export class HttpToolset {}" }),
      ),
    ).toEqual([
      'docs/ROADMAP.md still says "no HTTP transport in the agent yet" while ' +
        "../agent/src/mcp/http.ts shows the agent repo has an HTTP MCP transport; " +
        "update the prose",
    ]);
  });

  it("stays silent when the probe file is absent from this checkout", () => {
    // The sibling agent repo is not checked out in CI; an absent file must not be read as
    // an empty one. The `^` probe would match an empty string, which is the trap.
    const matchesAnything = { ...guard, probe: /^/ };
    expect(proseClaimFailures([matchesAnything], "docs/ROADMAP.md", stale, files({}))).toEqual([]);
  });

  it("stays silent when the file exists but the capability is not in it", () => {
    expect(
      proseClaimFailures(
        [guard],
        "docs/ROADMAP.md",
        stale,
        files({ [guard.probeFile]: "// transport not written yet" }),
      ),
    ).toEqual([]);
  });

  it("passes when the stale sentence is already gone", () => {
    expect(
      proseClaimFailures(
        [guard],
        "docs/ROADMAP.md",
        "Roadmap: HTTP transport is implemented.",
        files({ [guard.probeFile]: "export class HttpToolset {}" }),
      ),
    ).toEqual([]);
  });

  it("keeps each guard independent", () => {
    const other = { ...guard, probeFile: "packages/x/src/y.ts", forbidden: /never shipped/ };
    expect(
      proseClaimFailures(
        [guard, other],
        "docs/ROADMAP.md",
        `${stale} never shipped.`,
        files({ [guard.probeFile]: "export class HttpToolset {}" }),
      ),
    ).toHaveLength(1);
  });
});

describe("quoted SDK ranges", () => {
  const manifest = { dependencies: { "@modelcontextprotocol/sdk": "^1.31.0" } };
  const check = (doc: string, deps: DependencyManifest = manifest) =>
    quotedVersionFailures("docs/sdk-tiers.md", doc, "packages/mcp-binary", deps);

  it("accepts a doc that quotes the manifest's range", () => {
    expect(check("verified against `@modelcontextprotocol/sdk` `^1.31.0`")).toEqual([]);
  });

  it("fails a doc that drifted from the manifest", () => {
    // The real drift: the doc said `^1.30.1` while the manifest had moved on.
    expect(check("verified against `^1.30.1`")).toEqual([
      "docs/sdk-tiers.md quotes the SDK range ^1.30.1, but packages/mcp-binary depends on ^1.31.0",
    ]);
  });

  it("checks every quoted range, not just the first", () => {
    expect(check("`^1.31.0` in prose, `^1.29.0` in the table")).toEqual([
      "docs/sdk-tiers.md quotes the SDK range ^1.29.0, but packages/mcp-binary depends on ^1.31.0",
    ]);
  });

  it("says nothing when the wrapper no longer depends on the SDK", () => {
    // No dependency means the document's quote is not a claim about this package.
    expect(check("`^1.30.1`", { dependencies: { zod: "^3.23.0" } })).toEqual([]);
  });

  it("says nothing when the doc quotes no caret range", () => {
    // `~`, bare versions and open ranges are not the claim this rule guards.
    expect(check("`~1.30.1`, `1.30.1`, `>=1.30.0`")).toEqual([]);
    expect(check("no versions here")).toEqual([]);
  });
});

describe("package inventory", () => {
  const publishable = ["@adaptivemcp/spec"];
  const unpublished = { "@adaptivemcp/examples": "private examples package" };

  it("accepts published and explicitly exempted packages", () => {
    expect(
      packageInventoryFailures(
        [
          { name: "@adaptivemcp/spec", dir: "packages/spec" },
          { name: "@adaptivemcp/examples", dir: "examples" },
        ],
        publishable,
        unpublished,
      ),
    ).toEqual([]);
  });

  it("fails a package in neither list, naming the package and its directory", () => {
    expect(
      packageInventoryFailures(
        [{ name: "@adaptivemcp/new", dir: "packages/new" }],
        publishable,
        unpublished,
      ),
    ).toEqual([
      "package @adaptivemcp/new (packages/new) is neither in PUBLISHABLE_PACKAGES nor the " +
        "UNPUBLISHED_PACKAGES allowlist in scripts/check-docs.ts",
    ]);
  });
});

describe("README published table", () => {
  const table = (names: string[], after = "") =>
    `# Repo\n\n<!-- packages:published:start -->\n${names
      .map((name) => `\`${name}\``)
      .join(" ")}\n<!-- packages:published:end -->\n${after}`;

  it("accepts a table that lists exactly the publishable set", () => {
    expect(
      readmeTableFailures(table(["@adaptivemcp/spec", "@adaptivemcp/memory"]), [
        "@adaptivemcp/spec",
        "@adaptivemcp/memory",
      ]),
    ).toEqual([]);
  });

  it("ignores package mentions outside the markers", () => {
    // The prose after the table names packages too; only the marked block is the table.
    const readme = table(["@adaptivemcp/spec"], "Also see `@adaptivemcp/prose-only`.");
    expect(readmeTableFailures(readme, ["@adaptivemcp/spec"])).toEqual([]);
  });

  it("fails a stale entry the publishable set no longer contains", () => {
    expect(readmeTableFailures(table(["@adaptivemcp/gone"]), ["@adaptivemcp/spec"])).toEqual([
      "README.md published table is missing @adaptivemcp/spec (run `pnpm docs`)",
      "README.md published table lists @adaptivemcp/gone, which is not in PUBLISHABLE_PACKAGES (run `pnpm docs`)",
    ]);
  });

  it("fails when the markers are gone", () => {
    expect(readmeTableFailures("`@adaptivemcp/spec`", ["@adaptivemcp/spec"])).toEqual([
      "README.md is missing the packages:published markers",
    ]);
  });
});

describe("ROADMAP inventory", () => {
  const roadmap = [
    "# Roadmap",
    "`@adaptivemcp/spec` is planned; `@adaptivemcp/memory` is done.",
    "| id | status |",
    "| --- | --- |",
    "| 6a  | ✅ done |",
  ].join("\n");
  const packages = [
    { name: "@adaptivemcp/spec", dir: "packages/spec" },
    { name: "@adaptivemcp/memory", dir: "packages/memory" },
  ];

  it("accepts a package mention and a padded item row", () => {
    expect(roadmapInventoryFailures(roadmap, packages, ["6a"])).toEqual([]);
  });

  it("fails a package the roadmap never mentions", () => {
    expect(
      roadmapInventoryFailures(
        roadmap,
        [...packages, { name: "@adaptivemcp/queue", dir: "packages/queue" }],
        ["6a"],
      ),
    ).toEqual(["docs/ROADMAP.md does not mention @adaptivemcp/queue"]);
  });

  it("fails a missing item row", () => {
    expect(roadmapInventoryFailures(roadmap, packages, ["6a", "6b"])).toEqual([
      "docs/ROADMAP.md is missing item row 6b",
    ]);
  });

  it("fails an empty roadmap outright", () => {
    expect(roadmapInventoryFailures("", packages, ["6a"])).toEqual(["docs/ROADMAP.md is missing"]);
  });
});

describe("the release runbook and the release workflow", () => {
  const WORKFLOW = `"on":\n  push:\n    tags: ["v*", "*-v*"]\nrun: node scripts/release.ts --no-version`;
  const DOCS = "accepts `v*` and `*-v*` ... `node scripts/release.ts --no-version`";

  it("passes when both describe the same trigger, command and wait", () => {
    expect(
      releaseWorkflowFailures(
        `${WORKFLOW}\n          RELEASE_REGISTRY_TIMEOUT_MS: "300000"`,
        `${DOCS} ... RELEASE_REGISTRY_TIMEOUT_MS: "300000"`,
      ),
    ).toEqual([]);
  });

  it("fails a workflow that stopped accepting the per-package tag", () => {
    // The runbook tells you to push `mcp-binary-v0.2.2`; a `v*`-only trigger ignores it.
    const narrowed = WORKFLOW.replace('["v*", "*-v*"]', '["v*"]');

    expect(
      releaseWorkflowFailures(
        `${narrowed}\nRELEASE_REGISTRY_TIMEOUT_MS`,
        `${DOCS} RELEASE_REGISTRY_TIMEOUT_MS`,
      ),
    ).toEqual(['the release workflow trigger no longer mentions `tags: ["v*", "*-v*"]`']);
  });

  it("fails a workflow that stopped running the publish script", () => {
    const renamed = WORKFLOW.replace("scripts/release.ts --no-version", "npm publish");

    expect(
      releaseWorkflowFailures(
        `${renamed} RELEASE_REGISTRY_TIMEOUT_MS`,
        `${DOCS} RELEASE_REGISTRY_TIMEOUT_MS`,
      ),
    ).toEqual([
      "the release workflow publish step no longer mentions `scripts/release.ts --no-version`",
    ]);
  });

  it("fails a runbook that stopped naming the per-package tag", () => {
    // The workflow still accepts `*-v*`; a runbook that only documents `v*` sends you to the
    // wrong tag name for a single-package release.
    expect(
      releaseWorkflowFailures(
        `${WORKFLOW} RELEASE_REGISTRY_TIMEOUT_MS`,
        `${DOCS.replaceAll("*-v*", "v*")} RELEASE_REGISTRY_TIMEOUT_MS`,
      ),
    ).toEqual(["docs/RELEASE.md Flow C no longer mentions `*-v*`"]);
  });

  it("fails when either side drops the command or the wait", () => {
    expect(
      releaseWorkflowFailures(
        `${WORKFLOW} RELEASE_REGISTRY_TIMEOUT_MS`,
        "accepts `v*` and `*-v*` ... RELEASE_REGISTRY_TIMEOUT_MS",
      ),
    ).toEqual(["docs/RELEASE.md Flow C no longer mentions `release.ts --no-version`"]);

    expect(releaseWorkflowFailures(WORKFLOW, DOCS)).toContain(
      "the release workflow registry wait no longer mentions `RELEASE_REGISTRY_TIMEOUT_MS`",
    );
    expect(releaseWorkflowFailures(WORKFLOW, DOCS)).toContain(
      "docs/RELEASE.md Flow C no longer mentions `RELEASE_REGISTRY_TIMEOUT_MS`",
    );
  });
});
