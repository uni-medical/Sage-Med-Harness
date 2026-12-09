# License scope

- SageMed Harness first-party CLI and catalog repository: CC0-1.0, as recorded in the repository-root `LICENSE`.
- First-party code and maintenance scripts in `integrations/shusheng-qingnang/`: MIT under that directory's `LICENSE`, authorized by the project owner for this integration.
- Third-party code, copied Skills, catalog records, documentation and component implementations retain their individual licenses/notices. The plugin's `NOTICE`, `docs/licenses/`, skill license files and vendored notices apply. Neither root CC0 nor plugin MIT relicenses third-party material.
- Production npm dependency license texts are retained in `dsh-med/node_modules/<package>/`. Exact names, versions and license identifiers appear in `release-manifest.json`.
- Public paper component source/QC is a pinned reference collection. Recorded provenance/license fields do not grant additional rights. Unknown or restricted component licenses require review before redistribution/use beyond the rights recorded by their sources.
- The optional integrated QC Kit is distributed separately from the default ecosystem archive. Its first-party base source is pinned to `b327789ef8c5ff6e0185dd224305cae2ebd88365`, with the paper converter and its consumers from `cf9572b2b63e7a6efd76bcedb3dd633af8253eb6` plus recorded local boundary fixes. The CC0 source license is included. Vendored DeepSeek code, npm dependencies, parser components and fonts retain their own notices/terms; the plugin's MIT license does not relicense them.

The integrated kit retains five locked parser libraries (Go, JavaScript, Rust, TSX and TypeScript). Eight exact upstream license texts, source revisions and binary hashes are preserved under `LICENSES/parsers/`. The unused whole-language bundle is removed. This resolves the recorded notice gap for the retained parser footprint; it does not assert that every grammar from the original whole-language bundle has been cleared. Linux native parsing and complete QC execution remain separate, unperformed runtime checks.

The original `qc-kit-20261125` archive is retained unchanged for provenance. Its whole-language parser bundle has broader, unresolved notice coverage; do not use the integrated kit's narrower review to label that original archive fully reviewed. The original asset's first-party source license is preserved beside it.

The archive is an ecosystem distribution with multiple license scopes, not a claim that every listed upstream component is MIT or CC0.
