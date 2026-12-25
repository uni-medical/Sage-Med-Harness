<!-- LOCKED: false -->

# generated_components — Generated Paper Components & Dependency Graph

This directory lives alongside the official component directories (`domain_resources/` and `runtime_controls/` on `refactor/repo-reorganization`; `data/` on `main`). It stores the latest SHA-256-verified paper-generated component snapshot (`recovery-20261220T0520Z`, ledger digest `63068cc9aa65…`) and wires its dependency and capability edges into the repository's relation graph reader.

## Summary

| Component Type | Total | Formal (verified) | Candidate |
|---|---:|---:|---:|
| Skill | 986 | 678 | 308 |
| CLI | 446 | 351 | 95 |
| DSH Mechanism Plugin (`dsh-plugin`) | 505 | 424 | 81 |
| **Total** | **1937** | **1453** | **484** |

- **Papers**: 975 scanned, 694 with generated components; undefined deduplicated Python wheel locks.
- **Disjoint from official catalog**: 0 overlap with `domain_resources/entry-index.json` (`9,916` on `refactor`, `9,633` on `main`) and 0 overlap with the earlier 432 official paper plugins (`runtime_controls/inventory.json` / `data/paper-plugin-inventory.json`).
- **Mechanism plugin overlap note**: the `424` formal plugins in `generated_components/runtime_controls/` are the exact `dsh-plugin` subset of the `1453` formal entries in `generated_components/domain_resources/paper-components.json`. Do not double-count them.
- **Dependency & relation graph (`relations.json`)**:
  - `1753` capability claims (`1753` `provides` edges)
  - `129` `requires` + `73` `composes_with` (`declared-use`) dependency edges: **99** targeting **58** official catalog Entries (all present on both `main` and `refactor/repo-reorganization`) and **103** targeting **88** generated formal Entries
  - `1` `alternative_to` native DSH replacement edge (`@deepseek-ai/dsh-session-persistence-jsonl`)
  - Loaded automatically by `openComponentRelationReader()` with `evidenceNamespace: 'generated-components'` when reading the default component relations snapshot.

## Directory Layout

| Path | Contents |
|---|---|
| `manifest.json` | Snapshot identity, SHA-256 digests, and aggregate counts |
| `relations.json` | Digest-verified capability & dependency graph fused into `openComponentRelationReader()` |
| `transfer.json` | Portable handoff proof (`indexSha256`, `selected: 1453`, `verified: 1453`) |
| `domain_resources/` | `paper-components.json`, `install/specs/` (1453 YAML specs), `install/pinned_deps/`, `install/requirements/`, `policies/entry-qa-policy.json`, `observations/candidates.json`, `SHA256SUMS` |
| `runtime_controls/` | `inventory.json` (424 formal plugins), `candidates.json` (81 candidates), `plugins/`, `checks/`, `SHA256SUMS` |
| `inputs/` | Portable entry payloads (`inputs/entries/`: 1453 JSON files with `entry`, `capabilities`, `relations`, and inline `materials`) and independent checks (`inputs/checks/`) |
| `sources/` | Pinned Python source files for generated Python CLIs (two historical sources with suspected embedded credentials were withheld during handoff export) |
| `SHA256SUMS` | Checksums covering all files in `generated_components/` |

## Verification

```bash
cd generated_components && sha256sum -c SHA256SUMS --quiet
cd domain_resources && sha256sum -c SHA256SUMS --quiet
cd ../runtime_controls && sha256sum -c SHA256SUMS --quiet
```

## Provenance & Boundaries

- All `1453` formal records carry fresh-inventory reinstall verification proofs from the `recovery-20261220T0520Z` snapshot. Verification covers engineering installation, startup, and declared checks — not clinical or scientific validity.
- On `refactor/repo-reorganization`, the earlier 100-paper D01 pilot remains in `tests/paper2component/domain_resources/` and is intentionally excluded here to avoid duplicating 79 overlapping papers.
- 30 files in `inputs/entries/` retain build-time prefreeze log path strings inside version-bound `paper.json` materials; they are kept byte-identical so `transfer.json` and `SHA256SUMS` verify cleanly.
- These components are tracked separately from the immutable official `entry-index.json` and `component-relations.json` archives so all existing catalog digests and QA audits remain unchanged.
