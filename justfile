# chaosbringer monorepo — `just <recipe>` shortcuts.
# Recipes are workspace-aware: `just build` / `just test` etc. operate on every package
# via `pnpm -r`. Use `just <pkg> <recipe>` to scope to one package, e.g. `just chaosbringer test`.

set shell := ["bash", "-c"]
set positional-arguments

default:
    @just --list

# The dogfood runner uses the patched sibling checkout until its next release.
# These recipes require Node 24 even though the packages support Node 22.
jev-plan:
    node --experimental-strip-types ../jev-lint/src/cli.ts check --dry-run --cache none

jev-check:
    node --experimental-strip-types ../jev-lint/src/cli.ts check

# install deps for the whole workspace
install:
    pnpm install --frozen-lockfile

# build every package in topological order
build:
    pnpm -r build

# run every package's vitest suite (chaosbringer's includes the Playwright fixture e2e)
test:
    pnpm -r test

# fail the build when any source file contains a NUL byte (background: see scripts/check-no-nul.mjs)
lint-nul:
    pnpm -r lint:nul

# import boundaries (rules/*.yml) — needs astscan on PATH (scripts/install-astscan.sh <dir>),
# or BOUNDARY_SCANNER=ast-grep just boundaries
boundaries:
    pnpm check:boundaries

# remove dist + node_modules across the workspace
clean:
    rm -rf packages/*/dist packages/*/node_modules node_modules

# run a script within one package: `just pkg chaosbringer build`
pkg name *args:
    pnpm -F {{name}} {{args}}

# @mizchi/kitesurf-faults on a real workerd + Kitesurf. Needs KITESURF_DIR: a Kitesurf
# checkout at the revision in examples/kitesurf-faults/kitesurf-revision.json, with its
# assets built (see examples/kitesurf-faults/README.md). Fails, never skips, without it.
# Not run by CI: it needs that checkout and about half a minute of workerd.
kitesurf-faults-integration:
    pnpm -F "@mizchi/kitesurf-faults..." build
    pnpm -F @mizchi/chaosbringer-example-kitesurf-faults test:integration

# run the fixture site standalone (chaosbringer dev loop)
fixture-serve:
    pnpm -F chaosbringer fixture:serve

# crawl the local fixture (assumes fixture-serve is running on PORT=4173)
fixture-crawl:
    pnpm -F chaosbringer fixture:run

# release ops — see docs/RELEASING.md for the full procedure
release-please:
    gh workflow run release-please.yml --ref main

# manual publish for the FIRST release of a new package (OIDC bootstrap; no --provenance from local)
publish-bootstrap pkg:
    cd packages/{{pkg}} && npm publish --access public
