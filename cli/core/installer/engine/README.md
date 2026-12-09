<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Installer Modules

`cli/core/installer/engine/index.ts` is the public facade. It preserves the installer's public exports; new code should import the facade unless it is part of the installer engine implementation itself.

Implementation modules are layered. A module may import only from modules below it:

| Layer | Module | Responsibility |
| --- | --- | --- |
| 0 | `types.ts` | Shared plans, outcomes, execution context, and error classes |
| 1 | `shared.ts` | Fetch/proxy state, progress and stage reporting, locks, receipts, DSH paths, and common catalog helpers |
| 2 | `python.ts` | Python metadata, wheels, virtual environments, and dependency compatibility |
| 3 | `github.ts` | GitHub locators, source trees, pinned checkout, and source inspection |
| 4 | `mcp.ts` | MCP probing, configuration, environment validation, and runtime preparation |
| 5 | `cli.ts` | CLI resolution, package preparation, launchers, and activation |
| 6 | `skill.ts` | Skill discovery, naming, and materialization |
| 7 | `orchestrate.ts` | Install planning, execution, rollback, and uninstall |

Mutable proxy state and shared caches live in `shared.ts`; do not copy them into another module. Cross-layer helpers are exported for implementation use, but are not automatically part of the facade's public API.

After modifying installer modules, run typecheck (`tsc --noEmit`), build (`pnpm run build`), and the installer contract tests under `cli/tests/` (including `test-install-dependency-budget.mjs`, `test-mcp-install-selection.mjs`, `test-user-install-overrides.mjs`, and `smoke-standalone-package.mjs`). `package.json` must continue to ship the compiled `dist/` tree including `dist/core/installer/engine/*.js`.
