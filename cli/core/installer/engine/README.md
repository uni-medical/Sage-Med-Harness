# Installer modules

`src/install/index.ts` is the public facade. It preserves every existing export from `install.js`; new
code should import the facade unless it is part of the installer implementation.

Implementation modules are layered. A module may import only from modules below it:

| Layer | Module | Responsibility |
| --- | --- | --- |
| 0 | `types.ts` | Shared plans, outcomes, execution context and error classes |
| 1 | `shared.ts` | Fetch/proxy state, progress and stage reporting, locks, receipts, DSH paths and common catalog helpers |
| 2 | `python.ts` | Python metadata, wheels, virtual environments and dependency compatibility |
| 3 | `github.ts` | GitHub locators, source trees, pinned checkout and source inspection |
| 4 | `mcp.ts` | MCP probing, configuration, environment validation and runtime preparation |
| 5 | `cli.ts` | CLI resolution, package preparation, launchers and activation |
| 6 | `skill.ts` | Skill discovery, naming and materialization |
| 7 | `orchestrate.ts` | Install planning, execution, rollback and uninstall |

Mutable proxy state and shared caches live in `shared.ts`; do not copy them into another module.
Cross-layer helpers are exported for implementation use, but are not automatically part of the
facade's public API.

`tests/install-module-layout.test.ts` enforces the dependency direction. After changes run the
typecheck and the install/package-contract tests. `package.json` must continue to ship
`dist/install/*.js` and their declarations.
