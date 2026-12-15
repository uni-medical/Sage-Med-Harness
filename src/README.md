# src layout

`sagemed-cli` source, compiled by `tsc` from `src/` to `dist/` with the same folder structure.

| Path | Responsibility |
| :--- | :--- |
| `dsh-med.ts` | Entry point for the `sagemed-cli` and `dsh-med` binaries |
| `cli.ts` | Entry point for the `biomed-forge` binary |
| `cli/` | Command routing, unified 3-stage `Install & Verify` pipeline (`install-execution.ts`, `install-verify-cli.ts`, `install-contract-check.ts`, `repair-cli.ts`), legacy command dispatch, and cross-domain command handlers (`api`, `evaluate`, `inspect`/`neighbors`, `run tool`) |
| `search/` | `search` command, query parsing, local search index, capability retrieval and ranking quality |
| `directory/` | Agentic directory query and discovery (`query`, `discover`) |
| `catalog/` | Static catalog loading, candidates, revision review, DSH plugin compatibility |
| `entry/` | Unified Entry index, Entry support data, QA policy and intake state |
| `inventory/` | User and Formal inventories, inventory digests and admission QA |
| `authoring/` | `create` / `metaharness edit`: Entry drafting, paper intake, generated component install checks |
| `metaharness/` | Meta Harness declarations, planning, assembly, runs and feedback |
| `workflow/` | Workflow execution, checks, context, results, delegation and DSH profiles |
| `relations/` | Capability registry, component relations, compositions and relation evidence |
| `dependencies/` | Tool dependency inference, review and composition |
| `ecosystem/` | Ecosystem extraction, enrichment, catalog publishers and model prompts (`prompts/`) |
| `install/` | `install` / `uninstall` orchestration, receipts, verification stages and source adapters |
| `runtime/` | MCP configuration, Python and Node source runtimes, provider process environment |
| `adapters/` | Component-specific runtime adapters for pinned upstream services |
| `forge/` | `biomed-forge` specification, conversion, bundle writer and verification |
| `paper2plugin/`, `paper-plugin-graph/` | Paper-derived plugins and their relation graph |
| `shared/` | Stable JSON, digests, logging, process execution and request budgets |

Domain modules import each other through relative paths; packaged data is resolved from the package root (`data/`, `schemas/`).
