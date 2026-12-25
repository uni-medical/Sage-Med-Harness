<!-- LOCKED: false -->

# generated_components — Generated Paper Components & Dependency Graph

This directory lives alongside the official component directories (`domain_resources/` and `runtime_controls/` on `refactor/repo-reorganization`; `data/` on `main`). It stores the latest SHA-256-verified paper-generated component snapshot (`recovery-20261220T0520Z`, ledger digest `5ce2e6451371…`) and wires its dependency and capability edges into the repository's relation graph reader.

## Paper batch

The table covers papers only. The graph also includes separately imported repository entries with paper number 0. These have their own sources and are excluded from the paper reinstallation count.

| Component Type | Total | Formal (verified) | Candidate |
|---|---:|---:|---:|
| Skill | 986 | 678 | 308 |
| CLI | 446 | 352 | 94 |
| DSH Mechanism Plugin (`dsh-plugin`) | 505 | 429 | 76 |
| **Total** | **1937** | **1459** | **478** |

- **Paper coverage** includes 975 scanned papers, 694 of which produced components.
- **Python dependencies** are recorded in [the paper ledger](domain_resources/paper-components.json). The 282 formal Python adapters with wheel locks reference 92 distinct locks in [install/pinned_deps](domain_resources/install/pinned_deps/). The 15 additional locks in [observations/pinned_deps](domain_resources/observations/pinned_deps/) belong to candidate trials.
- Native Python commands can also have a `commandBuild` receipt in [fresh-inventory.json](fresh-inventory.json). Its `wheelSources` lists the verified filenames, download URLs, sizes and SHA-256 hashes. A command with a reviewed Git lock also records `gitLockSha256`, which binds it to `distribution.reuse.gitLock` in the ledger.
- **Disjoint from official catalog**: 0 overlap with `domain_resources/entry-index.json` (`9,916` on `refactor`, `9,633` on `main`) and 0 overlap with the earlier 432 official paper plugins (`runtime_controls/inventory.json` / `data/paper-plugin-inventory.json`).
- **Mechanism plugin overlap note**: the `429` formal plugins in `generated_components/runtime_controls/` are the exact `dsh-plugin` subset of the `1459` formal entries in `generated_components/domain_resources/paper-components.json`. Do not double-count them.
- **Dependency & relation graph (`relations.json`)**:
  - `1772` capability claims (`1772` `provides` edges)
  - `129` `requires` + `73` `composes_with` (`declared-use`) dependency edges: **99** targeting **58** official catalog Entries (all present on both `main` and `refactor/repo-reorganization`) and **103** targeting **88** generated formal Entries
  - `1` `alternative_to` native DSH replacement edge (`@deepseek-ai/dsh-session-persistence-jsonl`)
  - Loaded automatically by `openComponentRelationReader()` with `evidenceNamespace: 'generated-components'` when reading the default component relations snapshot.

## Directory Layout

| Path | Contents |
|---|---|
| `manifest.json` | Snapshot identity, SHA-256 digests, and aggregate counts |
| `relations.json` | Digest-verified capability & dependency graph fused into `openComponentRelationReader()` |
| `transfer.json` | Portable handoff proof (`indexSha256`, `selected: 1459`, `verified: 1459`) |
| `fresh-inventory.json` | One fresh-install record per formal entry, bound to the paper ledger by SHA-256 |
| `domain_resources/` | `paper-components.json`, `install/specs/` (1459 paper YAML specs), `install/pinned_deps/`, `install/requirements/`, `policies/entry-qa-policy.json`, `observations/candidates.json`, `SHA256SUMS` |
| `runtime_controls/` | `inventory.json` (429 formal plugins), `candidates.json` (76 candidates), `plugins/`, `checks/`, `SHA256SUMS` |
| `inputs/` | Portable entry payloads (`inputs/entries/`: 1459 paper entries with `entry`, `capabilities`, `relations`, and inline `materials`) and independent checks (`inputs/checks/`) |
| `sources/` | Pinned Python source files for generated Python CLIs (two historical sources with suspected embedded credentials were withheld during handoff export) |
| `SHA256SUMS` | Checksums covering all files in `generated_components/` |

## Verification

```bash
cd generated_components && sha256sum -c SHA256SUMS --quiet
cd domain_resources && sha256sum -c SHA256SUMS --quiet
cd ../runtime_controls && sha256sum -c SHA256SUMS --quiet
```

## Provenance & Boundaries

- All `1459` formal records carry fresh-inventory reinstall verification proofs from the `recovery-20261220T0520Z` snapshot. Verification covers engineering installation, startup and the declared checks. It does not establish clinical or scientific validity.
- On `refactor/repo-reorganization`, the earlier 100-paper D01 pilot remains in `tests/paper2component/domain_resources/` and is intentionally excluded here to avoid duplicating 79 overlapping papers.
- 30 files in `inputs/entries/` retain build-time prefreeze log path strings inside version-bound `paper.json` materials; they are kept byte-identical so `transfer.json` and `SHA256SUMS` verify cleanly.
- These components are tracked separately from the immutable official `entry-index.json` and `component-relations.json` archives so all existing catalog digests and QA audits remain unchanged.
