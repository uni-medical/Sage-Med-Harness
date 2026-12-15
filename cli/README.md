<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# `cli/` — CLI Entry Points, Core Engine, and Tests

This directory contains all TypeScript source code, build/release scripts, and test suites for both `sagemed-cli` (7 public end-user commands) and `sagemed-cli-dev` (maintainer catalog validation, repair, and development commands).

## Layered Architecture

| Directory | Responsibility | Dependency Direction |
| :--- | :--- | :--- |
| `bin/` | Dual CLI routers: `sagemed-cli.ts` (7 public commands) and `sagemed-cli-dev.ts` (maintainer commands) | Calls `commands/` and `dev-commands/` only |
| `commands/` | 7 public user commands: `search/`, `inspect/`, `neighbors/`, `install/` (unified install, 3-stage `verify`, and user-layer `repair`), `metaharness/`, `create/`, `evaluate/` | One-way dependency on `core/` |
| `dev-commands/` | Maintainer repository commands: `catalog/`, `repair/` (`sync-official` + compat forwarding), `check-entry/` (compat forwarding), `forge/`, `runtime-tools/` | One-way dependency on `core/` (plus compat wrappers) |
| `core/` | 4 shared core layers:<br>• `shared/` — Common utilities, process, HTTP, file locks, and path registry (`paths.ts`, `fs-lock.ts`)<br>• `catalog/` — Static catalog, Entry index, QA gate, user install overrides (`user-install-overrides.ts`), and user/formal inventories<br>• `graph/` — Capability registry, relation graphs, compositions, and directory tools<br>• `installer/` — Installer engine (`engine/`, including the unified 3-stage `Install & Verify` pipeline in `install-execution.ts`), runtime builders (`runtime/`), and source adapters (`adapters/`) | Same-layer or lower-layer `core/` only; never imports from command layers |
| `scripts/` | 6 build and release scripts (`build.mjs`, `build-generated-indexes.mjs`, `pack-standalone-plugin.mjs`, `prepare-ecosystem-release.mjs`, `release-staging.mjs`, `verify-ecosystem-release.mjs`) | Consumes `dist/` and static catalog assets |
| `tests/` | Deterministic unit/integration test suites (`test-*.mjs`) and 2 end-to-end smoke scripts | Consumes `dist/` and `cli/` |

All static asset paths resolve centrally through `cli/core/shared/paths.ts` (`PACKAGE_ROOT` / `REPO_PATHS` / `repoPath()`). Compiled artifacts are emitted to repository-root `dist/` (with derived indexes in `dist/indexes/`).
