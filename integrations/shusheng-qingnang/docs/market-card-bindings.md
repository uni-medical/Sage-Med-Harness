# Assessment version bindings

`data/market-card-bindings.json` binds existing public assessment cards to their evaluated source. It adds no scores. The snapshot digest, entry ID and card unit ID must match before a consumer uses a record. `evaluationSha256` hashes compact UTF-8 JSON with object keys recursively sorted.

- `version-verified`: the published paper-plugin source matches the full evaluated revision. The existing QC converter output binds the original inventory version and declared artifact hashes. An independent Git-object calculation checks the published manifest and code against that full revision. Text-checkout CRLF is converted to LF only when those exact source hashes and revision match.
- `identity-only`: the assessment has a known full source revision, but the normalized component has no independent current source revision. Its historical assessment may be displayed; it must not be labeled current or used as a current-version quality ranking signal.

The paper-plugin scope is `published-source`. Frozen paper material and the full install artifact are not published, so `artifactHashRecomputed` remains false. Source equality is separate from installation, execution and task effectiveness.

Regenerate with the existing QC converter output and a local clone containing the pinned QC objects:

```sh
python scripts/build-market-card-bindings.py --qc-repository /path/to/local/catalog-clone --paper-conversion /path/to/converted/entries.json
python scripts/test_market_card_bindings.py
```

The builder uses `git cat-file` locally. It does not fetch, execute components, use credentials or call a model. Recorded source paths refer to the pinned public repository, never the maintainer's machine. The builder rejects changed inventory identity, source files, declared artifact hashes, full source revisions, card risk and card scores. A changed public snapshot requires regeneration; a stale sidecar must not validate a newer snapshot.
