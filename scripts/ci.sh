#!/usr/bin/env bash
# Local CI. GitHub Actions are deliberately not used for this repository: every gate runs on
# the maintainer's machine, so there is no hosted runner to configure or bill.
#
#   pnpm ci                 # everything (verify + integration)
#   pnpm ci --verify        # skip the real-server integration tests
#
# The step order mirrors the old hosted workflow: cheap checks first, so a lint or doc error
# fails in seconds instead of after a build.
set -euo pipefail
cd "$(dirname "$0")/.."

run_verify() {
  pnpm install --frozen-lockfile
  pnpm lint
  # Scoped on purpose: the committed tree predates prettier's current markdown and
  # argument-wrapping output, so a repository-wide check cannot pass (#49). This requires new
  # files, and files already clean at the merge base, to stay clean.
  pnpm format:check
  pnpm typecheck
  pnpm docs:check
  pnpm deps:check
  # `--check`: the build must not leave committed dist/ outputs dirty (stale rebuild).
  # It compares dirty files before/after, so an open edit is not mistaken for one.
  node scripts/build.ts --check
  pnpm test
  pnpm test:coverage
  # Release dry-run gate: the publish path (build + changeset status) must be healthy.
  node scripts/release.ts --dry-run
}

run_integration() {
  pnpm install --frozen-lockfile
  pnpm -r --filter "./packages/*" run build
  pnpm --filter @adaptivemcp/examples run build
  pnpm test:integration
}

case "${1:-all}" in
  all) run_verify; run_integration ;;
  --verify | verify) run_verify ;;
  --integration | integration) run_integration ;;
  *)
    echo "usage: scripts/ci.sh [--verify|--integration]" >&2
    exit 2
    ;;
esac

echo "[ci] passed: ${1:-all}"
