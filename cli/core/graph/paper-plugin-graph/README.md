<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Paper Mechanism Plugin Graph

This module selects admitted paper-mechanism plugin revisions from the Formal collection, verifies their implementation at pinned Git commits, and reuses the base graph's normalization, dependency analysis, and pairwise component comparison. Historical components retain their pinned original source materials.

```mermaid
flowchart LR
    A["Formal entries and pinned source"] --> B["Evidence adaptation"]
    B --> C["LLM capability normalization"]
    C --> D["Text extraction, candidate matching, and review"]
    C --> E["Ontology recall and pairwise comparison"]
    F["Base component source materials"] --> E
    D --> G["Relation and evidence replay"]
    E --> G
    G --> H["Incremental publication and relation queries"]
```

- `model-sources.ts` aligns Formal content revisions, admission evidence, and Git commits into unified source records.
- `model-publication.ts` verifies published model increments and filters queries by current Formal revisions and admission evidence.
- `registry.ts` and `publication.ts` load and validate published manifest-declared relations.

Graph construction and publication are maintainer workflows and are not distributed with this package; this directory only ships the modules required to read, verify, and query published data (`graph/relations/paper-plugin-*.json`).
