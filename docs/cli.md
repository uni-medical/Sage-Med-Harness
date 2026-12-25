# sagemed-cli User Guide

English · [中文](cli.zh.md)

After [installing the CLI](install.md#install-the-cli), choose an entry point by task:

| What you want to do | Command |
| --- | --- |
| Find components | `sagemed-cli search "task or keywords"` |
| Inspect interfaces, sources, and config | `sagemed-cli inspect "<entry-id>"` |
| Explore dependencies, upstream/downstream, and alternatives | `sagemed-cli neighbors "<entry-id>"` |
| Let an agent execute a task | `sagemed-cli metaharness "task"` |
| Create components from a task, paper, or repository | `sagemed-cli create "task"` / `create "task" --from FILE\|PMC_ID\|URL` |
| Evaluate component quality | `sagemed-cli evaluate run --config run.yaml --live --fetch-sources` |

The natural-language task entry point is included in `sagemed-cli` (`0.2.0+`). Upgrade via the [installation guide](install.md#install-the-cli), or continue using `sagemed-cli metaharness agent --prompt-file task.md`. Complete [runtime & model setup (Chinese)](metaharness.zh.md#3-安装固定版本的-dsh) before running agent tasks, and prepare the [evaluation engine](evaluate.md#environment-and-setup) before scoring components.

## Search capabilities

```bash
sagemed-cli search "PubMed literature search" --limit 5
sagemed-cli search "literature search" --type mcp --limit 10
```

Results return each component's Entry ID, purpose, and match reasons. Copy an Entry ID to inspect details or explore relationships.

| Common option | Effect |
| --- | --- |
| `--limit N` | Maximum 1–50 results (default 50) |
| `--type TYPE` | `skill`, `cli`, `mcp`, `dsh-plugin` (comma-separated) |
| `--source SOURCE` | `native` for built-in catalog, `added` for user-added entries; omitted searches both including paper plugins |

Keyword search uses the local catalog, metadata, and component relations, and only returns Formal entries that passed admission checks. Draft and Candidate entries do not appear in ordinary search.

## Inspect a component

```bash
sagemed-cli inspect "<entry-id>"
sagemed-cli inspect "<entry-id>" --section configuration
sagemed-cli inspect "<entry-id>" --section materials
```

The default view shows an overview; `configuration` shows required settings and credentials, and `materials` lists readable source files. View configured local API profiles with `sagemed-cli inspect --api`.

## Explore relationships

```bash
sagemed-cli neighbors "<entry-id>"
sagemed-cli neighbors "<entry-id>" --mode alternatives --limit 5
```

| `--mode` | What it shows |
| --- | --- |
| `dependencies` | Dependencies and resource requirements (default) |
| `producers` / `consumers` | Upstream input providers / downstream consumers |
| `alternatives` | Alternative candidates |
| `complements` | Complementary candidates |
| `relations` | Overview of relations and provenance |

Expand dependencies up to 3 levels with `--depth 2`. Always verify interfaces and configuration for related candidates against your task.

## Install, verify, and repair components

Install an Entry into a DSH profile—unifying installation, 3-stage verification, and user-local iterative repair:

```bash
sagemed-cli install "<entry-id>" --dry-run                 # preview plan: source, destination, verification level, config
sagemed-cli install "<entry-id>"                           # install (Stage 1–2); add --install-only to skip startup checks
sagemed-cli install "<entry-id>" --checks ./checks.mjs     # install + run Stage 3 independent host & integration checks
sagemed-cli install verify "<entry-id>" [--checks FILE]    # zero-residue 3-stage verification (official & user/added/* entries)
sagemed-cli install verify "$ENTRY_A" --id "$ENTRY_B" --jobs 100 --json
sagemed-cli install repair status ["<entry-id>"] [--json]  # inspect two-layer system/user receipts and effective trust
sagemed-cli install repair run "<entry-id>" [--sandbox DIR]# local iterative repair (or shorthand: install "<entry-id>" --repair)
sagemed-cli install --list [--json]                        # installed components, path presence, install time
sagemed-cli install --status <installation-id> [--json]    # inspect one installation receipt
sagemed-cli uninstall "<installation-id>"                  # uninstall by installation-id from install output
```

Installation receipts record four verification stages: `installation` (files/package landed), `activation` (Skill directory / plugin profile / CLI command active), `startup` (startup check), and `business` (real tool call). Receipts only mark stages actually executed; unrun stages remain `unverified`. `install --list` and `--status` do not re-verify—they only report whether recorded paths still exist.

Use `--jobs N` with independent `user/added/*` entries. The default is 1 and the maximum is 100. The CLI checks all IDs and versions before dispatch. Each entry gets its own check directory and runs the existing installation and acceptance steps. Inventory updates take the write lock one at a time. `--checks FILE` applies the same checks to every entry. Omit it to replay the checks already bound to each version.

The scheduler reduces dispatch under resource pressure and gradually restores capacity. It never repeats an installation to handle pressure. With `--json`, `concurrency.requested` gives the limit and `concurrency.peak` the observed number of simultaneous jobs. Both `checks` and `interrupted` preserve their input order. Official catalog checks do not accept `--jobs`. Repair, lock recovery and joint verification of a draft remain sequential.

Within a batch, the CLI reserves at most one running slot for Python installations with 256 MiB or more of locked archives in total, incomplete local files or unknown sizes. Waiting installations leave the other slots free for lightweight checks. When present, `concurrency.serializedPython` counts these Python jobs. Estimates only affect dispatch. Each installation still verifies its lock, sources and file digests.

`--install-only` checks the installation stage. For catalog entries checked with `install verify --install-only`, `passed=true` reports a successful installation and `ready=false` indicates that startup was skipped. Skipping startup cannot promote a candidate or demote a previously verified entry. Omit this flag for a full check. The installer can record `requires-credentials` when the catalog declares required credentials and the provider supports deferred startup.

For `user/added` entries, both `install verify` and `install repair run` reject `--install-only` before running any code. Repair uses the reviewed source and an isolated directory. Source overrides are rejected.

If a CLI starts an MCP server, a dry run can list tools from its pinned entry point or a reviewed alternative. JSON output exposes the list under `plan.details.mcpEntryAlternatives`. Select the `mcp:` Entry you need and preview its own installation and configuration. The workbench's **Check current setup** action also opens the matching tool details.

When a component requires an API key, `install` returns `configure` with setup instructions. Configure it with `sagemed-cli metaharness edit api configure NAME --base-url URL --key-env ENV` and re-run.

## Run a task

```bash
sagemed-cli metaharness "Organize the lung-cancer papers in this directory into a sourced evidence table and brief"
```

The agent discovers and selects components for the task, assembles and runs the workflow in the current working directory, and records outcomes and feedback. For longer prompts, use `sagemed-cli metaharness --prompt-file task.md`.

See the [Meta Harness guide](metaharness.md), or use the [Agent workbench](install.md#install-the-agent-workbench) to run tasks directly through conversation.

Run `sagemed-cli metaharness check` for the baseline loop, or add `--id ID` to check the current Preset revision. Use `--runtime DIR` to select the installed DSH runtime. [Check reference](cli.zh.md#meta-harness-基础检查与试跑)

## Create components

```bash
sagemed-cli create "Extract study design, sample size, and primary outcomes from papers"
sagemed-cli create "Implement the method from this paper" --from ./paper.pdf
sagemed-cli create "Extract an executable workflow from this open paper" --from PMC7094941
sagemed-cli create "Wrap this open-source repository as a component" --from https://github.com/org/repo
sagemed-cli create "Find a reusable context compression mechanism" --search-papers
```

Enter a natural-language requirement directly (`draft` can be omitted). `create` checks Formal catalog entries first; when capabilities are missing, it automatically falls back to your configured local model with read-only public literature/repository search (pass `--offline` for local catalog only). `--from` auto-detects local PDF/text files, PMCIDs, GitHub repository URLs, or public HTTPS pages (`--paper` and `--pmcid` remain supported). Add `--interactive` to review in the terminal (`y` to accept, `n` to revise, `q` to quit).

Paper and repository inputs use your configured model and preserve source citations; generated components pass review and isolated installation checks before admission. [Paper input configuration (Chinese)](metaharness.zh.md#8-从论文或其他-pdf-扩充生态)

<details>
<summary>Inspect drafts, revise, and admit</summary>

```bash
sagemed-cli create history
sagemed-cli create review --draft "<draft-id>"
sagemed-cli create build --draft "<draft-id>" --accept "<review-digest>"
sagemed-cli create revise --draft "<draft-id>" --feedback "Include source page numbers and missing-field checks"
```

Continue using the current draft ID and review digest. For paper plugins, pass `--checks independent.mjs --repair` to `build`, then install the admitted Formal Entry ID into your DSH profile via `sagemed-cli install`. [Full CLI reference (Chinese)](cli.zh.md#create-从需求论文或仓库创造组件)

</details>

### Create a CLI from Python source

```bash
sagemed-cli create draft "function_name" --type cli --from "https://github.com/OWNER/REPO"
sagemed-cli create review --draft "$DRAFT"
sagemed-cli create build --draft "$DRAFT" --accept "$DIGEST" --checks cases.json
sagemed-cli create review --draft "$DRAFT" --graph
```

The CLI pins a full commit and checks declared commands first. When none exist, `--type auto` and `--type cli` can select public synchronous functions, methods of simple classes, or scripts with an `argparse` main guard. Use `Class.method`, a unique command name, or a pinned file URL such as `https://github.com/OWNER/REPO/blob/COMMIT/path/tools.py` with a 40-character commit. Discovery reads source only. See `repoProbe.pythonScan` for file coverage and counts. `repoProbe.pythonIndex` records all discovered entries and unreadable files. Automatic assessment processes successive batches of up to 48 symbols across the entire index. Source freezing uses a byte budget and separate project batches. A deferred entry can be selected in a new draft by its pinned file URL and public name.

**Review Python inputs.** The repository index records `inputCalls` when code invokes a required argument or a method unavailable on ordinary JSON values. Check the parameter path and source line, especially for calls inside branches. A task that needs a callback or a service object may require a public command that constructs it. These observations leave the indexed entry and its installation status unchanged.

Optional `GH_TOKEN` or `GITHUB_TOKEN` credentials are scoped to the repository metadata endpoints. Short rate limits allow up to three attempts. If the tree is unavailable, the scanner tries a read-only Git fetch of the same revision. Set `DSH_MED_REPO_CACHE` to cache raw files locally by verified Git blob ID. Files matching common token or private key markers are excluded before caching, on cache reads and when freezing modules. An affected entry needs a clean pinned revision.

Review the source, imports and side effects before approving startup. Functions, static methods and class methods accept named arguments via `--json '{"x":4}'` or `--json -` for stdin. For instance methods, supply `--json '{"init":{"factor":3},"args":{"x":4}}'`. Scripts retain their native arguments.

For functions and methods, `--checks cases.json` optionally runs 1–16 distinct inputs through the installed command. Each `expected` is compared to the value of `result`. This example tests a function that triples its input.

```json
{"schemaVersion":1,"cases":[{"input":{"x":4},"expected":12},{"input":{"x":0},"expected":0}]}
```

Use `--checks TARGET=cases.json` on a mixed draft. The first mismatch stops the group. Cases are stored locally and replayed for the same version. Use nonsensitive inputs and keep credentials out of test files. Running `install verify "$ENTRY_ID" --checks cases.json` explicitly replaces the cases. Without a bound case set the CLI checks installation and startup only.

**Generate Python cases with DSH.** With a named Profile, use `sagemed-cli create checks --draft "$DRAFT" --target "$TARGET" --out cases.json`. Omit `--target` for a single CLI draft. One session designs two distinct inputs from the public contract and requirements. Two further sessions independently derive the expected results in opposite orders, without implementation code or observed output. The CLI checks parameter names, supported annotations and agreement. It leaves the file absent if the results disagree or fail to distinguish the inputs.

After reviewing the file, pass `--checks "$TARGET=cases.json"` to `create build --accept`. For an auto draft, `--defer-unchecked --python-cases` also defers functions and methods without reviewed cases. Scripts retain startup verification. `--resume` preserves the original selection and files. To change that selection, approve the complete set of checks again. `pythonVerification` separates `formalStartupOnly`, `formalWithCases` and `failedCases` without changing component status.

When resuming the same approved draft, the installer can retain a successful target's existing receipt when the entry, version, independent check digest and dependency installation receipts match. Resource-dependent and Python runtime checks follow their existing configuration and verification requirements. Changed targets and their affected bindings are checked again.

**Local configuration.** After reviewing the exact code and intended recipients, set `DSH_MED_PYTHON_GRANTS` to an absolute local [grant file](./schemas/paper-python-grants.schema.json). Use `schemaVersion: 1` and an `entries` array. Each row binds the inventory `entryId` and `version` to `envRefs` containing approved resource names or supported service configuration names. Set values only in the local environment. The selected code can read them during startup probes and fixed cases. They are excluded from package installation, model feedback and shared installation records. `config.pythonGrantedRefs` carries names only. A recipient must authorize those names locally. This grant governs the CLI probes and tests. When you invoke an installed command yourself, the calling process controls its environment. A missing name in `pythonStartupConfigRefs` may surface at startup or on the first call. After authorizing the setting, use `create build --draft "$DRAFT" --resume` to replay the same cases against the same version.

**Relative file access during startup.** If `--help` fails with `FileNotFoundError` and the missing path matches a literal `open` call in the reviewed source, check the reported line. For a relative input, verify the working directory and defer reading data until invocation. For an output, create the directory and write only when invoked. The diagnostic does not export the working directory path or grant access to files.

**Verifying an explicit Python lock.** `install`, `install verify` and `create build` use the same lock selection for generated Python entries. When a dependency-bearing entry uses `DSH_MED_PYTHON_WHEEL_LOCK`, the verification report records `attemptedWheelLockSha256` even if startup fails. This digest identifies the attempt. Restoration still requires a successful report for that entry version. An entry without captured dependencies ignores the override.

**Repair pinned sources.** For an auto draft with `pythonSourceReview`, run `sagemed-cli create revise --draft "$DRAFT" --target "$TARGET" --feedback "Check the missing local import"`. The CLI can rescan the original commit read-only, preserving existing files, entry signatures and pinned declarations. DSH chooses a complete source update or replanning. The child keeps the command reference and recomputes its digest from the completed files. Review and verify the new version separately. The parent retains its original result. Offline mode skips the rescan.

**Rescan without replanning.** Append `--refresh-source` to that command for one generated Python CLI with a pinned project and a recorded source, import or module loading gap. The CLI retains the plan, refreshes commands sharing the selected module, and returns a child for review without calling a model. Offline mode, incomplete files, a required downstream rewrite or no eligible change stops this operation. It never cuts a function out of its file or approves the child. Review the new digest and run the same isolated checks.

**Dependent Skills.** When only the CLI ID or version changes, the writer verifies the approved Skill files and the original tool contract. It updates the fixed mapping and its metadata, preserving the procedure, permissions and examples. `bindingRevision` records the previous entry, version and both content digests. The new Skill still requires separate approval, a regenerated deterministic check and a joint installation with its provider. Missing implementation evidence remains visible.

A Python entry and all its imported files share a 2 MiB limit. One module may use this entire budget. The installer can pre-create an empty directory declared by a top-level `mkdir(parents=True, exist_ok=True)` on a literal path relative to `Path(__file__)`. The directory must be disjoint from source files. The sandbox keeps the program tree read-only.

A rescan can include a small public version file read explicitly by the package. A dependency is direct if startup reaches it by any unconditional import path. Conditional imports remain visible. A module actually missing at startup still needs a verified environment, even if its import was conditional.

**Omit unused local imports.** Append `--omit-unused-imports` to the revision command when a failed installation identifies a missing name in a pinned local module. This offline check requires a complete Python source manifest and a single-line import with multiple explicit names. A name must be absent from the provider and occur only in that statement across the captured files. At least one imported name must remain. The check declines ambiguous exports, wildcard imports, reflection, aliases and referenced names. Use this flag separately from `--refresh-source`.

Review the new versions of the entries sharing that module. `project.importSelection` identifies the files, line, omitted names and derived digest. Approve the new digest and rerun installation. Each launch verifies the source files and repeats the check before applying the selection to a temporary copy. The pinned revision, source digests, callable signature and previous acceptance cases stay intact. A successful startup check alone leaves functional behavior unverified.

- When `missingPythonModules` lists unavailable imports, supply them in your Python environment or set `DSH_MED_PYTHON_WHEEL_LOCK` to an absolute path to a reviewed local lock. Each line contains `SHA256  filename.whl` with two spaces. Include transitive dependencies and store wheels alongside the lock or in its `wheels/` subdirectory. The installer verifies hashes, installs offline into a separate virtual environment and runs `pip check`.
- For generated Python adapters, `--help` has up to 20 seconds, or 60 seconds when installing with a reviewed wheel lock. The enclosing process deadline still applies. A timeout calls for checking startup costs. Only a final missing import triggers the check for missing Python modules.
- For missing repository sources in `pythonProject.missing`, capture and review a complete draft. Check dynamic imports, native extensions, models and services separately.
- `sagemed-cli install verify "$ENTRY_ID"` rechecks one entry. `sagemed-cli create build --draft "$DRAFT" --resume` reruns the approved draft and checks the composition. `create history "$DRAFT"` retains prior endpoints and evidence digests.

To retry a generated entry, use `sagemed-cli install repair run "$ENTRY_ID" --max-rounds 10`. To recheck the approved draft and its dependents, run `sagemed-cli create build --draft "$DRAFT" --resume --repair --repair-rounds 10`. For an unchanged, previously built draft, `nextActions` suggests this command for repairable Python dependency failures in both `--type cli` and `--type auto`. The limit counts rechecks after the first attempt. With `DSH_MED_PYTHON_WHEEL_STORE` set to an absolute path, DSH can choose among reviewed `<name>/wheel-digests` or [exported `<SHA256>.txt` locks](../tests/paper2component/domain_resources/install/pinned_deps/) that match the failing import, declared versions and platform. A single explicit lock takes precedence. Online repair can retrieve a missing pinned file from PyPI when `DSH_MED_PYTHON_WHEEL_FETCH=pypi` is set. If no eligible set remains or a required resource is missing, the component stays a candidate with a reason.

**Restoring a recorded environment** requires the original inventory entry and a compatible Python. Point `DSH_MED_PYTHON_WHEEL_LOCK` at one reviewed lock or `DSH_MED_PYTHON_WHEEL_STORE` at a directory of reviewed locks. Set `DSH_MED_PYTHON_WHEEL_FETCH=recorded` to let `install verify`, `install repair run` and `install` retrieve exact files from the adjacent `wheel-sources.json`. Downloads are temporary. The installer verifies the file name, size and SHA-256, performs an offline install and checks startup. `DSH_MED_OFFLINE=1` disables downloads. A repeat import failure prioritizes a different eligible release. The [candidate observations](schemas/paper-candidate-observations.schema.json) distinguish missing distributions, startup configuration names and source revisions from fixed-case disagreements.

After a missing module, an incompatible import or a failed `pip check`, the CLI ranks untried sets by coverage of observed imports and then other direct imports. Installed or explicitly supplied locks can be replayed directly. When repair needs a new lock, the CLI lists verified matches for the same project first. The named DSH Profile receives versions, conflicts and the attempt history even if a single option remains. It may propose one set by number, up to six times per round. DSH can decline by returning `{"choice":null}`. The CLI then keeps the original configuration and records `declined`. If DSH is unavailable or `DSH_MED_OFFLINE=1` is set, the CLI keeps the previous configuration and records `unavailable`. Inspect `repairHistory` for each decision, `attempts` for report digests and `guidance` for missing prerequisites. If no lock matches, `repairHistory[].versionConflicts` compares requirements with versions in excluded locks. `uncoveredModules` lists observed imports with no known provider in the inspected compatible sets. The chosen lock still needs its wheel files or explicit permission to fetch them.

Exact CPython ABI tags use the shared installer to select an existing compatible interpreter. It checks `DSH_MED_PYTHON` first. Pure Python and stable ABI wheels still undergo platform checks. If `venv` or `ensurepip` cannot initialize the environment, `venv-setup` identifies the failing Python minor version. Automatic repair excludes it for the rest of this attempt and checks other compatible reviewed sets. After a bootstrap failure, the loop stops if `DSH_MED_PYTHON` or a single lock was specified.

Repair tries sets that satisfy upstream declarations first. Only after a direct import fails to expose a required name in its tested numeric `requirements.txt` pin, and no matching set remains, may the CLI try another reviewed version of that distribution. Bounds, exclusions, explicit builds, project metadata and unrelated pins still apply. An explicit single lock stays fixed. Compare `repairHistory[].pinChanges` with `config.pythonPinChanges` in the successful installation snapshot. The source declaration stays in `pythonProject`. When no set qualifies, `repairHistory[].excluded` groups exclusions by local files, platform or interpreter, module paths, version constraints and archive metadata.

The [installation snapshot](schemas/paper-install.schema.json) lives under `paper/<draft ID>/<graph digest>.json` in the Formal inventory. The CLI returns `installation.file` and `installation.digest`. It records newly generated components that passed this build, their bindings, required configuration names and verification digests. Configuration values stay local.

The [graph snapshot](schemas/paper-graph.schema.json) records source hashes, interfaces, imports, case evidence when available, current installation status (`installationStatus`) and the last composition result (`runStatus`). `graph.readyForReview` indicates eligibility for review. Publication requires separate approval.

### Create several components from one source

To derive the task directly from the paper, run `sagemed-cli create draft --type auto --from method.pdf`. The planner identifies the method’s inputs, operations, prerequisites, observable results and source passages. Catalog lookup and proposal writing stay internal. Add a task such as `"Score existing traces only"` to limit the scope.

Use `create draft "task" --type auto --from method.md` to extract requirements and review reuse, new components and gaps together. The default document route still analyzes four plugin roles. MCP entries are available for reuse only.

Review `routingPlan.items` and `outcomes`. Run `create checks --draft ID --target TARGET --out checks.mjs` for each new Skill or plugin. With multiple targets, omitting `--target` makes `--out` a directory. Review the generated checks, then append the returned `buildArgs` to `create build --draft ID --accept DIGEST`. Use `create revise --draft ID --target TARGET --feedback "change"` to create a child draft and recheck required dependents.

Each generated artifact or selected catalog entry starts as `candidate` in `components[].status`. Use `reason` and `nextActions` to distinguish pending review, missing resources, retries and revisions. Only confirmation registers a new entry. A component becomes `formal` after its checks, required dependencies and applicable joint checks pass. A failed recheck returns it to `candidate` for this combination. Use `revisionTarget` to locate the component that needs a change. Optional references do not affect the caller's status.

`componentCounts` contains only `candidate` and `formal`. `readyCount / totalCount` counts usable components against actual components. For example, if one plugin passes and a second fails to generate, progress is 1/1 and `ready=false`. Inspect `generation`, `outcomes` and `routingPlan.pending` for missing work. `completed` indicates registration. `ready` requires complete delivery. Only `usableEntryIds` are available for this combination. Verify task results separately from engineering checks.

The `create` result has an `endpoint` for the whole attempt. It remains `null` while components await review or initial verification. Standalone `install` receipts describe individual entries.

| Code | Result | What to check |
|---|---|---|
| E01 | No component | No artifact or reused entry ID. Skip installation. Check source and planning errors or, if a plan exists, generation gaps. |
| E02 | All candidates | Checks, registration or admission stopped with components present and none formal. Inspect the recorded reasons. |
| E03 | Partial delivery | At least one component is formal and `ready=false`. Check unmet requirements even if every available component passed. |
| E04 | Complete delivery | `ready=true`. Report usable IDs and the scope of verification. |

**One paper can yield multiple component types.** `--type auto` groups steps by independently verifiable result. When steps are combined, `routingPlan.needs[].parts` retains their individual criteria and citations. For each function the CLI records suitable references and reasons for CLI, MCP, Skill and DSH Plugin in `routingPlan.typeAssessments`. MCP is reuse-only. The plan assigns each deliverable to one `primaryId`. Other participating targets in `supportIds` contribute distinct work through explicit dependencies. See `routingPlan.items` for the selected components. Alternatives do not add lifecycle states.

**Long inputs are processed in batches.** The CLI numbers the selected passages, splits them into sections of roughly 48,000 UTF-16 code units and extracts functions in parallel. Adjacent sections share some context. After grouping the results, the CLI assesses up to four functions per request and checks dependencies and coverage across the full plan. Only batches that fail validation are retried. Persistent failures are reported. Set `DSH_MED_MODEL_CONCURRENCY` to limit simultaneous model calls per process (default 4, use 1 for serial calls). Repeating shared material can increase total token usage.

**Model choice in papers.** For LLM-as-judge tasks with supplied text and a rubric, the current DSH profile model (such as DeepSeek) scores the inputs directly. Preserve the dimensions, scale, criteria, aggregation and output format. Scores can differ from the paper. Keep explicit model requirements, exact replication requests and the identity of models under evaluation. Check dependencies on specialized weights, embeddings, raw probabilities, session isolation, human raters and external tools separately.

Skill declarations for external tools must match their `toolRefs`. The CLI flags network or subprocess declarations without bindings. Before writing test cases, the model checks for missing required operations against the source and the available tools. A missing prerequisite must include a verifiable quotation. For previous drafts it keeps the installation records and excludes the affected workflows and their required dependents from `usableEntryIds`. The CLI lists each unmet function once in `routingPlan.pending` when the primary target is skipped, fails to generate, or lacks a required tool or dependency. When new evidence becomes available, follow `draft-with-sources` and provide the original and additional sources with repeated `--from` options. The supporting tools can pass while `ready` remains false. Check `next` for the target and missing prerequisites before revising. Test real task results separately from installation and host loading.

**Prepare test cases from the paper.** For an automatically generated Skill without tool bindings, run `sagemed-cli create checks --draft ID --target TARGET --cases cases.json --paper-cases --out checks.mjs --repair --repair-rounds 10`. The CLI creates a new case file from the paper requirements and two inputs. Omit `--paper-cases` to reuse that file on later runs. The [PDF batch runner](./examples/metaharness/README.md#batch-pdf-generation--verification) prepares these cases by default. Review the final draft and its checks before serial admission.

**Review an existing expectation.** Run `sagemed-cli create checks --draft ID --target TARGET --paper-cases --previous cases.json --feedback "Review the source rule" --cases reviewed.json --out reviewed.mjs --repair` to request a separate version. Two independent DSH sessions must agree on a different complete answer for the original inputs and fields. The CLI preserves the old file, writes a new file exclusively and requires a second independent audit before accepting it. Use only `--cases cases.json --repair` for a normal retest.

**When a plugin fails preflight.** The CLI allows up to five generation attempts per target, including the first. Feedback to DSH keeps the module name, line number and cause, removing the local module directory from the stack. A recoverable draft stays a `candidate`. Read `outcomes[].precheckWarning` in automatic and four-role runs, or the draft summary for a single role. New plugin inputs keep these diagnostics out of `paper.json`. Raw installation traces stay in the local `verification.json`. Admission still requires independent checks.

**When a follow-up is missing.** The host can reject a write while publishing an event in the same session. Check `sessionReentry` for the failing task or `tasksWithReentry` for completed tasks. Record observations in `session/event` and send follow-ups at an appropriate agent hook. `calls` and `results` count session log entries. `dispatches` and `dispatchErrors` count tool results and errors observed for the same agent, including internal calls. Check individual calls and return values before drawing conclusions.

**Who makes changes.** Initial read-only analysis can call the configured model directly. Planning the deliverables, authoring, proposing corrections and writing tests use separate sessions under the named DSH Profile. Authoring sessions have no tools. A live test may load only the specified Skills. The CLI validates proposals, writes the artifacts and checks admission. If DSH is unavailable, the existing draft stays in place.

**Optional live Skill test.** For a self-contained Skill generated by `--type auto`, run `sagemed-cli create checks --draft ID --cases cases.json --out checks.mjs`. Use `--target ID` to select one Skill. For example, a missing-field counter could use this file.

```json
{
  "input": "For [1,null] and [1,2], return missingCount for each row in order.",
  "expected": [{"missingCount": 1}, {"missingCount": 0}]
}
```

DSH loads the draft instructions in a temporary named profile. The task model receives only the synthetic input. The CLI checks the expected fields locally, allowing extra object fields and absolute numeric error up to `1e-8`. Types, nulls, array lengths and order must match. A mismatch returns exit code 2 with `taskCheck.differences` and no new checks or build arguments. Follow the revision guidance in `nextActions` and rerun the same cases. The draft state stays unchanged. The regular Skill checks verify the reviewed body and tool invocation independently.

**Admission and retries.** All component types accept `create build --draft ID --accept DIGEST --repair`. Online builds check identity, installation and startup or loading. Reuse preserves the entry ID. Offline reuse records catalog evidence only. CLI and MCP retries keep the same upstream revision and stop on missing configuration. Supply `--checks TARGET=FILE` for generated Skills and Plugins. Plugins can repair their implementation against independent checks. Compatible host components are also checked together where applicable.

With `--paper-cases --repair`, at least two independent derivations must agree on both rows before the CLI freezes a new case file. The CLI can check a previously frozen file for disagreement without changing it. See `caseReview` for new assertions and `repair.history[].caseAudit` for a review of existing assertions.

For one self-contained Skill, add `--target TARGET --repair` to the live test above. If at least two rechecks remain after a mismatch, the CLI can retry once with field names and error categories. A pass then requires a fresh session without feedback. Both runs count toward the limit. If the mismatch persists, inspect `repair.history[].review` for the failed assumption, source quotes, correction and a distinguishing counterexample. The loop stops when evidence is insufficient. A revision creates a child draft and runs the same frozen cases. Review the returned `draftId` and `review.digest` before building with its `buildArgs`. Each command allows an initial check plus up to ten rechecks per target. Use `--repair-rounds N` to lower the limit or pass the remaining budget after an interruption. Each implementation repair round allows up to six proposals and stops if none is usable.

A live Skill task retries only on an explicit `RATE_LIMIT` before any answer, with no tool calls or only successful read-only Skill loads. Up to five retries fit within the original deadline. Waits use 75–100% of 12, 24, 48, 96 and 120 seconds. `taskCheck.attempts` counts task attempts, including the initial one. Rate-limit retries do not use any of the ten repair rounds. After an interruption, resume only if `repair.retryable` is true and `repair.remainingRechecks` is positive. Keep the returned `draftId` and frozen cases. The optional `repair.interruptedDraftId` identifies an unfinished proposal for inspection only. A previously completed first run makes the first resumed execution count as a recheck. Use `repair.resumeRepairRounds` for `--repair-rounds` when positive. With just one recheck left, replay independently supported cases once using `--cases` alone.

Skill repair saves diagnostic summaries under the inventory's `repairs/skill-feedback/`. A subsequent repair automatically loads the last eleven observations for the same draft, review digest, target and frozen cases. They are also available in `repair.feedbackSummary`. Rule review and revision use these summaries, while independent case derivation and live execution receive their own inputs.

A maintenance continuation can retain both matching blind executions of identical reviewed Skill artifacts and frozen cases if the second execution stopped solely because the independent source audit lacked evidence. The CLI verifies both original observations, repeats the independent calculations and coverage review, and retains the actual execution count before ordinary installation admission.

For an open source-rule delivery, the CLI persists the actual execution and each completed independent review. A `pendingRuleReview` receipt indicates that the same reviewed task and `--cases` can continue the unfinished review from the stored delivery.

**Model limits.** `metaharness setup` reserves 131,072 output tokens by default. The CLI accepts limits from 256 to 393,216 tokens. For a model and provider that support the maximum, pass `--context-window 1000000 --max-tokens 393216`. The window includes input, history, tool results and output. Provider limits still apply. Older settings without a window inherit the matching profile model's limits when available. Otherwise the window defaults to the greater of 131,072 and twice the output limit. Automatic planning selects at most 131,072 UTF-16 code units per source, subject to available space and source count. Inspect `routingPlan.materialWindows` and `routingPlan.evidenceSpans` for the original offsets.

`--offline` suppresses external source discovery. Analyzing supplied documents can still call the configured model service.

### Configure APIs required by Skills

If a generated or installed component requires an external domain API, register its real base URL and environment variable name:

```bash
sagemed-cli metaharness edit api configure example --base-url https://api.example.org/v1 --key-env EXAMPLE_API_KEY
```

`example` and its URL are placeholders. Configuration stores only the environment variable name—never secret values; credentials are provided by the calling process environment. `create` uses the model settings configured via `metaharness setup`.

## Evaluate components

Configure the component inventory, model endpoint, and [evaluation environment](evaluate.md), then run scoring:

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

Output includes six-dimension quality scores, rationales, and evidence. This evaluates component quality; task-level agent improvement is covered in [Meta Harness](metaharness.md#from-execution-to-improvement).

## Help and deeper references

- `sagemed-cli --help`: common entry points; `sagemed-cli --help-all`: full help.
- `sagemed-cli install --help`: all install, list, status, and uninstall options.
- [Parameter reference (Chinese)](cli.zh.md): option ranges, material reading, and scripting conventions.
- [CLI operations reference (Chinese)](cli.zh.md): manual assembly, compatibility flows, and catalog maintenance.
- [Meta Harness setup & troubleshooting (Chinese)](metaharness.zh.md): runtime setup, model configuration, and diagnostics.
