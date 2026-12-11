# scripts

Build, release, and maintenance scripts for the Adaptive MCP monorepo.

All scripts are plain TypeScript run on **Node 22+** (Node 26 recommended) with native type stripping
(`node scripts/<name>.ts`), no `tsx`/`tshy` dependency required. They shell out
to `pnpm` / `npm` / `git` and never couple to a specific CI provider.

## Scripts

| Script                       | Purpose                                                                                                                                                                                                                                                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scripts/build.ts`           | Build the publishable `@adaptivemcp/*` packages. `--check` fails if the build leaves the git tree dirty.                                                                                                                                                                                                                               |
| `scripts/release.ts`         | Version (Changesets) + publish the publishable packages to npm; refuses to tag until npm has every version. `--dry-run` previews; `--no-version` publishes as-is; `--tag` commits the bump + pushes the tag; `--otp <CODE>` supplies the 2FA code.                                                                                     |
| `scripts/deprecate.ts`       | Deprecate published versions that still carry `workspace:` dependency specs (uninstallable by consumers). Computes the set from the registry; one `--otp <CODE>` reuses across calls; `--dry-run` lists the plan.                                                                                                                      |
| `scripts/check-deps.ts`      | Prove the workspace dependency graph in both directions: no undeclared imports (tests included), no declared-but-unused `@adaptivemcp/*` dependencies. `pnpm deps:check`.                                                                                                                                                              |
| `scripts/version-release.ts` | After publish: verify every package version is on npm, then commit the version bump, create an annotated `vX.Y.Z` tag (`<pkg>-vX.Y.Z` when `--packages` names one package), and push `--follow-tags`. `--dry-run` previews; `--no-push` keeps it local; `--skip-verify` tags without the registry check (the tag-first flow needs it). |
| `scripts/maintenance.ts`     | Repo hygiene: `status`, `stale-dist`, `check` (build+lint+test), `outdated`.                                                                                                                                                                                                                                                           |

## Publishable packages

The core subset is distributed to npm under the **`@adaptivemcp`**
organization (`https://www.npmjs.com/org/adaptivemcp`). The set is defined once
in `PUBLISHABLE_PACKAGES` (`scripts/lib/workspace.ts`):

- `@adaptivemcp/spec`
- `@adaptivemcp/graph-analysis`
- `@adaptivemcp/memory`
- `@adaptivemcp/telemetry`
- `@adaptivemcp/evaluation`
- `@adaptivemcp/extension`
- `@adaptivemcp/runtime`
- `@adaptivemcp/routing`
- `@adaptivemcp/orchestration`
- `@adaptivemcp/approval`
- `@adaptivemcp/thin-client`
- `@adaptivemcp/middleware`
- `@adaptivemcp/mcp-binary`
- `@adaptivemcp/opencode-plugin`

`examples` and `apps` stay private. To promote a package, add it to
`PUBLISHABLE_PACKAGES` and ensure its `package.json` has no `"private": true`
and a `files: ["dist"]` allowlist.

## Usage

```bash
node scripts/build.ts                 # build publishable packages
node scripts/build.ts --check         # gate: fail if the build leaves dist/ dirty
node scripts/maintenance.ts status    # versions + dist state
node scripts/maintenance.ts stale-dist # list packages missing dist/
node scripts/maintenance.ts check     # build + lint + test gate
node scripts/maintenance.ts outdated  # pnpm outdated for the workspace
node scripts/release.ts --dry-run     # version + build, no publish
node scripts/release.ts               # publish to npm (needs NPM_TOKEN)
node scripts/release.ts --tag         # publish + commit bump + push tag
node scripts/release.ts --tag --otp <CODE>  # same, with npm 2FA one-time password
node scripts/version-release.ts       # commit bump + tag + push (after publish)
node scripts/version-release.ts --no-push # commit + tag locally, no push
node scripts/version-release.ts --skip-verify # tag without the registry check
```

## Release flow

`release.ts` is the single entry point for distribution. It:

1. refuses to run on a dirty working tree;
2. applies pending Changesets (`pnpm changeset version`) — skipped with
   `--no-version` / `--continue` / `--packages`;
3. `pnpm publish --access public --ignore-scripts --no-git-checks` every
   publishable package whose version is not yet on the registry, in dependency
   order (`spec` → `memory` → `telemetry` → …);
4. re-reads the registry for every candidate and refuses to tag while any version
   is missing. The registry lags a publish by seconds, so this polls instead of
   reading once: a release is recorded only once npm can actually serve it.

A tag-triggered workflow (`.github/workflows/release.yml`) can perform the upload instead,
through npm trusted publishing: GitHub's OIDC identity is the credential, so no token or OTP
is involved. It builds and runs `release.ts --no-version`; every gate still runs locally. See
Flow C in `docs/RELEASE.md`.

It does **not** build: run `pnpm build:publishable` first (a separate, slow step
that needs no OTP) so `dist/` already exists. It never commits the version bump or
pushes tags by default. That is left to `scripts/version-release.ts`, which performs the same registry check before it
tags. Pass `--tag` to `release.ts` to do both in one
flow. See [`docs/RELEASE.md`](../docs/RELEASE.md) for the full step-by-step publish
walkthrough.

> Requires `NPM_TOKEN` (org publish rights) in the environment. If the npm
> account has **2FA for publishing**, pass `--otp <CODE>` (or `NPM_OTP`). The
> script cannot prompt for the one-time password. Use `--dry-run` to validate the
> version bump and emitted `dist/` without publishing. Full walkthrough (when to
> commit/push, npm-vs-GitHub versioning, recovery from interrupted runs) is in
> [`docs/RELEASE.md`](../docs/RELEASE.md).
