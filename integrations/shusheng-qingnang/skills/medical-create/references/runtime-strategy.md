# Medical Creator: native runtime strategies

Target: installed Harness **0.2.2-alpha.2**. The research checkout at rc.5 is not this runtime's API contract. Read the actual Host Config with `cordis_inspect_*` before selecting a plugin.

`medical_creator` is a versioned authoring and trial coordinator. DSH still owns the Agent loop, scopes, subagents, compaction, permissions and installation. This extension does not define a replacement harness file or CLI.

## Native composition

`spec.composition.agent` is a Cordis entry list appended to the generated preset. Rows may include `id`, `name`, `config`, `group`, `isolate`, `inject`, `intercept` and `disabled`. Nested `cordis:group` lists retain their structure. Native package modules are resolved by DSH, without the former 12-package whitelist. A native name is not proof that a plugin exists or mounts on this Host.

For compaction, use a group isolating `compaction` and `toolResultPruner`, containing `dsh-compaction-basic`, `dsh-command-compact`, and optionally `dsh-compaction-tool-result-pruner`. Pass actual Config fields, such as `thresholdRatio`, `retainTokens` and summary `maxTokens`. Scope all consumers of a replaced service together. Creator's own compaction does not configure the child.

For loop behavior, compose goal tools, workflow tools, delegation tools and scoped policy plugins. Native `goal-round-driver` and a replacement AgentFactory belong to the Host when they consume Host-owned services. A round limit, optimization attempts and model-call limit are three different quantities.

For memory, choose a concrete implementation: versioned prompt notes, native workspace files read through `agent-instructions`/file tools, or a custom retrieval/writeback plugin. Use `files`/`sourceFiles` plus a row named `$bundle/memory` to export and mount `memory.mjs`/`memory.js`. There is no universal DSH `memory:true` setting. Define memory location, namespace, read/write rules and lifecycle in that plugin's Config. Conversation persistence, compression and cross-task memory are distinct. Ordinary task working directories differ; do not describe task-local files as persistent cross-task memory. Shared external state is not frozen merely because the source bundle is hashed.

`spec.composition.host` produces Host rows in the same installable bundle. Build-mode installation uses native `plugin_manager` approval and preserves applied/restart-required/overridden. Host changes cannot enter the existing shared-Host paired evaluator; separate Profile/process evaluation remains unimplemented. This is an evaluation-backend boundary, not a prohibition on authoring drivers.

External packages need an exact `dependencies` pin. Native modules use the Host's installed packages. `$bundle/subpath` mounts the corresponding bundled JS module and generates its package export. Do not put API secrets in spec, source or config; use the native credential service.

## Runtime launch controls

```json
{"runtime":{"agentOptions":{"maxTokens":4096},"maxDepth":2,"budget":{"maxModelCalls":20,"maxTotalTokens":100000}}}
```

`agentOptions` supports the alpha.2 native fields `provider`, `model`, `reasoningEffort`, `maxTokens`. Supply provider and model together. `maxTokens` limits **each conversation response**, not the whole task. The creator sends them through native `startActivation.request.agentOptions`. A bundled plugin applies the route at Agent creation/first activation and the output cap through alpha.2's native `agent/request` waterfall. This also handles selecting a preset on an already-created blank session without mutating its prior AgentOptions. The waterfall is deprecated in rc.5: port this seam explicitly before changing the compatibility target.

`runtime.activationProvider` selects a registered native local provider; default is `spawn`. It must support explicit preset/options/depth and observable local Agent lifecycle. An absent or incompatible provider fails with a capability diagnostic, never silently falls back. External providers can still be composed through native delegation tools, but the current managed execution/evidence adapter does not observe an external root Agent. `maxDepth` configures creator activation; separately configure native delegation-tool `maxDepth` for direct use outside the creator.

Budget checks observe the current Agent's direct model calls and attributable auxiliary calls, and stop **before a subsequent request**. The token threshold can overshoot by one request; absent counters cause the next request to stop with `usage-unavailable`. Descendant Agent calls, tool-internal APIs and monetary costs are excluded. Do not call this a global hard cost cap. Native goal/round-driver policies remain available where their actual Config supports the desired stopping rule.

Ordinary tasks can use explicit preset-local delegation and dynamic tool contributions. Newly inherited Host tools stay hidden; observations distinguish changing tool sets from a frozen set. Paired comparisons freeze actual conversation routes and tool definitions. They do not yet aggregate descendant runs or freeze arbitrary external memory; use an ordinary task for those strategies until the relevant evaluator exists.

## Versioning and comparison

Use build mode to create/revise without a benchmark. `install` then `run_task` keeps execution inside the creator conversation. `publish` requests human Save; it never saves automatically.

For explicit comparisons, omitted intervention or `intervention:auto` derives actual changed families and permits necessary joint Agent repairs. Optional frozen `contract.allowedChanges` selects prompts, domain-resources and/or runtime-controls. Known fields are structurally checked; shared source, dependencies, custom plugins, composition and artifact checks receive semantic review by the existing Critic. This is not isolation of arbitrary plugin behavior. Legacy explicit `intervention:composition` and `intervention:runtime` retain their narrower field restrictions. `output` requires an unchanged spec and is never mixed with Agent revision. A single comparison cannot change provider/model/reasoning effort. Actual request fingerprints include maxTokens; model-identity comparison excludes it so a declared output-cap intervention is meaningful. The reviewer keeps its original request settings. Custom plugin code edits remain source-version changes; no static declaration proves a third-party plugin is isolated.

For advanced Loader YAML expressions or profile patches beyond this JSON authoring interface, editable Profiles expose the official `plugin_manager` and plugin-market tools, as in cordis. Author a separate native bundle and verify it through those native tools. Such a native-only install is not automatically imported into medical_creator's experiment/library. Never edit a locked generated bundle to use this path. Explain this distinction instead of pretending the managed format covers every Loader feature.

Verify package/source, actual installed composition, startup, real execution and comparison separately. A schema check or generated file does not establish successful activation or model execution.

Internal preflight, trial and reviewer sessions are archived through the native workspace registry after exact activation disposal. Transcripts remain durable and accessible through native archive/history. Pinned or still-active sessions are not forced into archive; failures are recorded as deferred. Parent conversations are preserved.
