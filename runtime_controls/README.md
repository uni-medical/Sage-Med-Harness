<!-- LOCKED: false -->
<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# `runtime_controls/` — Verified Runtime Controls & Paper Mechanism Plugins

This directory stores verified paper-derived mechanism plugins, three-tier admission checks, and pinned native DSH runtime facts. Only entries that pass actual installation, independent DSH host behavior checks, and full DSH integration task checks are admitted as Formal. Integration checks use deterministic model responses; live model performance and scientific validity are evaluated separately.

```mermaid
flowchart LR
  C[Candidate Entry] --> I[Real Installation]
  I --> B[Independent Host Behavior]
  B --> T[Full Agent Integration Task]
  T --> F[Formal Index, Artifacts & Evidence]
  F --> U[Copy Complete Directory & Install]
```

| Path | Contents |
| :--- | :--- |
| `inventory.json` | Formal paper plugin inventory (432 verified mechanism plugins with source locators and evidence digests) |
| `native-runtime.json` | Pinned native DSH runtime mechanism package facts and digests |
| `plugins/` | Reviewable source directories for mechanism plugins (`plugins/<entry-id-suffix>/<entry-version>/`) |
| `checks/` | Independent check modules, three-tier admission reports, and installation receipt snapshots (excluding original host environments) |

When delivering an external formal inventory bundle, copy the complete directory, point `DSH_MED_FORMAL_INVENTORY` to the copy, and install with `sagemed-cli install ENTRY_ID --profile PROFILE`. See the [Meta Harness guide](../docs/metaharness.md) for full steps. Installation does not re-read papers or call generation models; first-time MCP installs may still download pinned dependencies, and users supply their own external service credentials.

Legacy admission versions are never promoted on historical Formal tags alone. Failed re-checks return the current entry to Candidate while preserving historical evidence. Never hand-edit index rows, mutate `trust`, or overwrite immutable artifacts.

## Paper Mechanism Plugin Source

This Git repository provides `index.mjs`, `tests.mjs`, and `manifest.json` for the 432 formal paper mechanism plugins listed in [inventory.json](inventory.json) under `plugins/<entry-id-suffix>/<entry-version>/`. Each record's `locator.definition_file` and `locator.manifest` identify the exact source and file digests, and `evidence` points to the corresponding independent check module, three-tier report, and installation receipt snapshot.

Files in Git support code review, unit testing, and historical QC audits. CLI installation and full three-tier re-admission use the complete formal inventory, which also carries frozen paper materials, installable artifacts, and the formal index.
