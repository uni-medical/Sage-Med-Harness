<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# `cards/` — User Cards and Workbench Market Snapshots

This directory stores display cards, quality evaluation summaries, and market snapshot assets for end users and the **Shusheng Qingnang** (`integrations/shusheng-qingnang/`) DSH Agent Workbench.

## Files

| File / Directory | Contents |
| :--- | :--- |
| `user-cards.zh.json` | Chinese user cards for catalog entries |
| `user-cards.en.json.gz` | English user cards (gzip-compressed) |
| `quality.json` | Static security audit, six-dimension quality scores, and installation observations |
| `display-metadata.json` | Standardized display domains, tags, and UI presentation fields |
| `reference.json.gz` | Public market reference snapshot (with provenance and evaluation bindings) |
| `market-snapshots/` | Workbench market view snapshots and bindings: `catalog.json`, `market-metadata.json`, `market-v6-capabilities.json`, `market-card-bindings.json`, `market-install-bindings.json`, `market-duplicate-bindings.json`, `meta.json` |

`market-duplicate-bindings.json` — Schema v3 records the number of removed same-repository mirrors and cross-repository sources grouped by current card ID. The snapshot hash binds these sources to the catalog. Archived sources have no lookup IDs.

The market lists each published Skill ID separately. Same-name variants with different invocation rules or supporting files remain searchable. Source paths distinguish entries when their titles collide.

## Packaging Boundary

- **Excluded from the `sagemed-cli` npm package:** Pure CLI usage does not require display cards, keeping the npm tarball compact.
- **Bundled with the standalone workbench archive:** `release:standalone` compresses and packages these assets alongside `graph/atlas/atlas.json` into the standalone plugin's `data/` directory; during local development, the workbench reads directly from this directory as a fallback.
