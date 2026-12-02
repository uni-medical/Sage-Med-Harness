# Runtime strategy authoring — 0.10.0-alpha2.1

This candidate targets Harness **0.2.2-alpha.2**. It was developed in an isolated copy of 0.9.8-alpha2.1 and incorporates the concurrent 0.9.9-alpha2.1 Entry/CLI adapter changes. Installing the candidate is a separate action.

## Changes

| Surface | Implementation |
|---|---|
| Native capabilities | `tools` accepts native DSH modules; `composition.agent` accepts nested Cordis groups, isolation realms and plugin Config. The 12-entry constant remains a compatibility sample list, not an allowlist. |
| Loop/workflow | Compose actual goal, workflow, subagent or custom policy plugins. The creator itself now has the delegation/workflow group from the installed alpha.2 cordis preset. |
| Compaction | Explicit native compaction/pruner groups are emitted unchanged into the generated preset. |
| Runtime | Native AgentOptions, activation depth, model-call count and reported-token stopping thresholds. Model identity and request-control fingerprints are separate. |
| Memory | Native file/prompt contributions and custom memory modules can be authored and configured. No universal or automatically enabled long-term memory backend is claimed. |
| Host extensions | Build bundles can declare Host plugins and use the existing native installation/approval path. Shared-Host paired evaluation still rejects Host changes. |
| Advanced native authoring | Editable Profiles expose official plugin-manager and market tools. Full Loader YAML can be authored as a separate native bundle; it is not automatically an experiment/library record. |
| Comparison | `composition` and `runtime` are additional intervention families. Model route and unrelated declarations remain frozen; output-token caps may be the declared runtime intervention. |
| Ordinary tasks | Explicit preset-local delegation, native model routing and dynamic scoped tool registrations are permitted and observed. Newly inherited globals remain excluded. |

The detailed authoring contract is [runtime-strategy skill reference](../skills/medical-create/references/runtime-strategy.md). A complete declaration is [examples/runtime-strategy.json](../examples/runtime-strategy.json). It is a composition example, not medical validation.

## Evidence and limits

Tests exercise emitted bundle files, generated runtime plugin callbacks, the actual extracted alpha.2 `startActivation` method with contract doubles, coordinator forwarding, model/request identity, budget stops, native task tools, comparison freezing, install states and human-only saving. Test models and Host services are doubles; no paid inference is used.

Real Desktop activation, context compression on a long model conversation and live delegated task execution must be verified after installation. A passing contract test is not that evidence. Ordinary child runs default to the Host's native in-process spawn provider; `runtime.activationProvider` can select another compatible native local provider. An external root provider needs another evidence adapter. Replacing a provider or AgentFactory is a Host extension with its own lifecycle, not a `runtime.loop` string.

Token thresholds are enforced between requests and can overshoot by one request. They do not include descendant Agents, external API/tool billing or currency amounts. Shared external memory state is not frozen by hashing the bundle. Descendant aggregation and isolated-Profile comparison backends are not implemented in this candidate.

## Migration

Existing specs acquire no new optional fields and retain their normalized bytes. Saved bundles, versions, source hashes, task contracts and Save decisions are untouched. New source authoring should use a fresh version. Runtime receipt evidence revision is 5; older installed versions follow the existing explicit startup-recheck path.

Do not change the installed package directory by copying files. Review and install the generated candidate archive through DSH's native bundle manager, then verify `application`, activation and startup separately. This development copy does not restart Desktop or change its Profile.

Internal preflight, trial and reviewer sessions are archived through the native workspace registry after exact activation disposal. Transcripts remain durable and accessible through native archive/history. Pinned or still-active sessions are not forced into archive; failures are recorded as deferred. Parent conversations are preserved.
