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
sagemed-cli install repair status ["<entry-id>"] [--json]  # inspect two-layer system/user receipts and effective trust
sagemed-cli install repair run "<entry-id>" [--sandbox DIR]# local iterative repair (or shorthand: install "<entry-id>" --repair)
sagemed-cli install --list [--json]                        # installed components, path presence, install time
sagemed-cli install --status <installation-id> [--json]    # inspect one installation receipt
sagemed-cli uninstall "<installation-id>"                  # uninstall by installation-id from install output
```

Installation receipts record four verification stages: `installation` (files/package landed), `activation` (Skill directory / plugin profile / CLI command active), `startup` (startup check), and `business` (real tool call). Receipts only mark stages actually executed; unrun stages remain `unverified`. `install --list` and `--status` do not re-verify—they only report whether recorded paths still exist.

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
sagemed-cli create draft "function_name" --type cli --from "https://github.com/OWNER/REPO/blob/COMMIT/path/tools.py"
sagemed-cli create review --draft "$DRAFT"
sagemed-cli create build --draft "$DRAFT" --accept "$DIGEST"
sagemed-cli create review --draft "$DRAFT" --graph
```

Replace `COMMIT` with a full 40-character commit hash. A repository URL prioritizes declared commands. If none are declared, both `--type auto` and `--type cli` can select public synchronous functions or scripts with an `argparse` main guard. A pinned `.py` URL narrows the entry search to one file. Discovery reads source only. It follows static imports within the same commit, including common `src/` layouts, relative imports and package initializers.

Builds and `install verify` share the installation and startup checks. Review all files, dependencies and side effects first. Startup executes the entry and its imports. Pass named arguments as `--json '{"x":4}'` or use `--json -` for stdin. Scripts retain their own arguments. Each invocation checks the source hashes. Verify task outputs separately.

- Provide Python 3 and any external dependencies locally. Check dynamic imports, native extensions, models and services separately. If missing local dependencies kept the entry at `candidate`, supply them and run `sagemed-cli install verify "$ENTRY_ID"`.
- If `graph.nodes[].pythonProject.missing` lists repository files, read the complete source again and review a new draft. Each entry has its own source manifest so unrelated entries can proceed.

The [graph snapshot](schemas/paper-graph.schema.json) records the entry path, SHA-256 for each file, interfaces, individual installation status (`installationStatus`) and availability in this composition (`runStatus`). The CLI validates the schema and digest before returning a snapshot. `graph.readyForReview` indicates eligibility for review. Publication requires separate approval.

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

**Optional live Skill test.** For a self-contained Skill generated by `--type auto`, run `sagemed-cli create checks --draft ID --cases cases.json --out checks.mjs`. Use `--target ID` to select one Skill. For example, a missing-field counter could use this file.

```json
{
  "input": "For [1,null] and [1,2], return missingCount for each row in order.",
  "expected": [{"missingCount": 1}, {"missingCount": 0}]
}
```

DSH loads the draft instructions in a temporary named profile. The task model receives only the synthetic input. The CLI checks the expected fields locally, allowing extra object fields and absolute numeric error up to `1e-8`. Types, nulls, array lengths and order must match. A mismatch returns exit code 2 with `taskCheck.differences` and no new checks or build arguments. Follow the revision guidance in `nextActions` and rerun the same cases. The draft state stays unchanged. The regular Skill checks verify the reviewed body and tool invocation independently.

**Admission and retries.** All component types accept `create build --draft ID --accept DIGEST --repair`. Online builds check identity, installation and startup or loading. Reuse preserves the entry ID. Offline reuse records catalog evidence only. CLI and MCP retries keep the same upstream revision and stop on missing configuration. Supply `--checks TARGET=FILE` for generated Skills and Plugins. Plugins can repair their implementation against independent checks. Compatible host components are also checked together where applicable.

For one self-contained Skill, add `--target TARGET --repair` to the live test above. After a mismatch, inspect `repair.history[].review` for the failed assumption, source quotes, correction and a distinguishing counterexample. The loop stops when evidence is insufficient. A revision creates a child draft and runs the same frozen cases. Review the returned `draftId` and `review.digest` before building with its `buildArgs`. Each command allows an initial check plus up to ten rechecks per target. Use `--repair-rounds N` to lower the limit or pass the remaining budget after an interruption. Each implementation repair round allows up to six proposals and stops if none is usable.

A live Skill task retries only on an explicit `RATE_LIMIT` before any answer, with no tool calls or only successful read-only Skill loads. Up to five retries fit within the original deadline. Waits use 75–100% of 12, 24, 48, 96 and 120 seconds. `taskCheck.attempts` counts task attempts, including the initial one. Rate-limit retries do not use any of the ten repair rounds. After an interruption, resume automatically only if `repair.retryable` is true.

**Model limits.** To use a total context window of 1,000,000 tokens and reserve up to 131,072 tokens for output, include `--context-window 1000000 --max-tokens 131072` in `metaharness setup`. The window includes input, history, tool results and output. Provider limits still apply. Older settings without a window inherit the matching profile model's limits when available. Otherwise the window defaults to the greater of 131,072 and twice the output limit. Automatic planning selects at most 131,072 UTF-16 code units per source, subject to available space and source count. Inspect `routingPlan.materialWindows` and `routingPlan.evidenceSpans` for the original offsets.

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
