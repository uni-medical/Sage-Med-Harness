# sagemed-cli User Guide

English · [中文](CLI.zh.md)

After [installing the CLI](docs/ecosystem-release.md#install-the-cli), choose an entry point by task:

| What you want to do | Command |
| --- | --- |
| Find components | `sagemed-cli search "task or keywords"` |
| Inspect interfaces, sources, and config | `sagemed-cli inspect "<entry-id>"` |
| Explore dependencies, upstream/downstream, and alternatives | `sagemed-cli neighbors "<entry-id>"` |
| Let an agent execute a task | `sagemed-cli metaharness "task"` |
| Create components from a task, paper, or repository | `sagemed-cli create "task"` / `create "task" --from FILE\|PMC_ID\|URL` |
| Evaluate component quality | `sagemed-cli evaluate run --config run.yaml --live --fetch-sources` |

The natural-language task entry point is included in `sagemed-cli` (`0.2.0+`). Upgrade via the [installation guide](docs/ecosystem-release.md#install-the-cli), or continue using `sagemed-cli metaharness agent --prompt-file task.md`. Complete [runtime & model setup (Chinese)](docs/metaharness-reference.zh.md#3-安装固定版本的-dsh) before running agent tasks, and prepare the [evaluation engine](docs/ecosystem-qc.md#environment-and-setup) before scoring components.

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

See the [Meta Harness guide](README.metaharness.md), or use the [Agent workbench](docs/ecosystem-release.md#install-the-agent-workbench) to run tasks directly through conversation.

Run `sagemed-cli check --scope metaharness` for the baseline loop, or add `--id ID` to check the current Preset revision. Use `--runtime DIR` to select the installed DSH runtime. [Check reference](docs/cli-reference.zh.md#meta-harness-基础检查与试跑)

## Create components

```bash
sagemed-cli create "Extract study design, sample size, and primary outcomes from papers"
sagemed-cli create "Implement the method from this paper" --from ./paper.pdf
sagemed-cli create "Extract an executable workflow from this open paper" --from PMC7094941
sagemed-cli create "Wrap this open-source repository as a component" --from https://github.com/org/repo
sagemed-cli create "Find a reusable context compression mechanism" --search-papers
```

Enter a natural-language requirement directly (`draft` can be omitted). `create` checks Formal catalog entries first; when capabilities are missing, it automatically falls back to your configured local model with read-only public literature/repository search (pass `--offline` for local catalog only). `--from` auto-detects local PDF/text files, PMCIDs, GitHub repository URLs, or public HTTPS pages (`--paper` and `--pmcid` remain supported). Add `--interactive` to review in the terminal (`y` to accept, `n` to revise, `q` to quit).

Paper and repository inputs use your configured model and preserve source citations; generated components pass review and isolated installation checks before admission. [Paper input configuration (Chinese)](docs/metaharness-reference.zh.md#8-从论文或其他-pdf-扩充生态)

<details>
<summary>Inspect drafts, revise, and admit</summary>

```bash
sagemed-cli create history
sagemed-cli create review --draft "<draft-id>"
sagemed-cli create build --draft "<draft-id>" --accept "<review-digest>"
sagemed-cli create revise --draft "<draft-id>" --feedback "Include source page numbers and missing-field checks"
```

Continue using the current draft ID and review digest. For paper plugins, pass `--checks independent.mjs --repair` to `build`, then install the admitted Formal Entry ID into your DSH profile via `sagemed-cli install`. [Full CLI reference (Chinese)](docs/cli-reference.zh.md#create-从需求论文或仓库创造组件)

</details>

### Configure APIs required by Skills

Optionally [deploy an Entry service (Chinese)](services/entry-production/README.md) for enhanced requirement research (without it, `create` uses local model + public research fallback):

```bash
sagemed-cli metaharness edit api configure entry-service --base-url http://127.0.0.1:8093 --public
```

If a generated component requires an external API, register its real base URL and environment variable name:

```bash
sagemed-cli metaharness edit api configure example --base-url https://api.example.org/v1 --key-env EXAMPLE_API_KEY
```

`example` and its URL are placeholders. Configuration stores only the environment variable name—never secret values; credentials are provided by the calling process environment. `create --from` / `--paper` uses Meta Harness model settings and does not require an Entry service.

## Evaluate components

Configure the component inventory, model endpoint, and [evaluation environment](docs/ecosystem-qc.md), then run scoring:

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

Output includes six-dimension quality scores, rationales, and evidence. This evaluates component quality; task-level agent improvement is covered in [Meta Harness](README.metaharness.md#from-execution-to-improvement).

## Help and deeper references

- `sagemed-cli --help`: common entry points; `sagemed-cli --help-all`: full help.
- `sagemed-cli install --help`: all install, list, status, and uninstall options.
- [Parameter reference (Chinese)](CLI-FEATURES.zh.md): option ranges, material reading, and scripting conventions.
- [CLI operations reference (Chinese)](docs/cli-reference.zh.md): manual assembly, compatibility flows, and catalog maintenance.
- [Meta Harness setup & troubleshooting (Chinese)](docs/metaharness-reference.zh.md): runtime setup, model configuration, and diagnostics.
