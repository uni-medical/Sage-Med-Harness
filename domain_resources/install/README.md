<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# `domain_resources/install/` — Component Installation Specifications

This directory stores structured installation specifications, pinned dependency locks, and reviewed compatibility patches for all installable components in the static catalog. The runtime installer (`sagemed-cli install`) reads these files directly without executing external dynamic resolver scripts.

## Directory Layout

| Subdirectory | Purpose | Shipped in `sagemed-cli` npm package |
| :--- | :--- | :--- |
| `specs/` | 6,453 structured YAML distribution specs (`skill` / `mcp` / `cli` / `dsh-plugin`), compiled into `dist/indexes/catalog-index.json` at build time | Yes (standalone workbench uses compiled `dist/indexes/catalog-index.json.gz` instead) |
| `pinned_deps/` | Reviewed npm/R dependency lockfiles (`npm/*.package-lock.json`, `tooluniverse-r-*.lock.json`) for reproducible installation | Yes |
| `patches/` | Reviewed runtime routing and compatibility patches: Python overlays (`python-overlays/`), offline archived Skills (`skill-archives/` + `skill-archives.json`), Skill manifest repairs (`skill-manifest-repairs.json`), route decisions (`reviewed-install-routes.json`, `mcp-install-decisions.json`), and frozen tool manifests (`everycure-biolink-model.json`, `tooluniverse-*.json`) | Yes |

## Change Rules

- Pin every upstream source to a full immutable revision (40-character Git commit SHA or exact package version + SHA-256).
- `specs/` files contain structured distribution fields only and must never contain arbitrary shell commands; after any edit, run `pnpm run build` to regenerate `dist/indexes/catalog-index.json` and verify with `sagemed-cli-dev catalog validate`.
- All patches and lockfiles are enforced by path-boundary and digest guards in `cli/core/installer/`; symlinks and path traversal are rejected.
