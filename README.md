<p align="center"><img src="assets/readme/logo.png" width="96" height="96" alt="SageMed Harness logo" /></p>

<h1 align="center">SageMed Harness</h1>

<p align="center"><strong>An open component ecosystem for medical AI agents</strong><br />Discover medical capabilities. Build agents. Improve through task feedback.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sagemed-cli"><img src="https://img.shields.io/npm/v/sagemed-cli?style=flat-square&amp;logo=npm&amp;label=sagemed-cli&amp;color=2f6f5e" alt="sagemed-cli on npm" /></a>
  <a href="https://www.npmjs.com/package/sagemed-harness"><img src="https://img.shields.io/npm/v/sagemed-harness?style=flat-square&amp;logo=npm&amp;label=sagemed-harness&amp;color=2f6f5e" alt="sagemed-harness on npm" /></a>
  <a href="https://github.com/uni-medical/Sage-Med-Harness"><img src="https://img.shields.io/github/stars/uni-medical/Sage-Med-Harness?style=flat-square&amp;logo=github&amp;color=2f6f5e" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/CLI_%26_catalog-CC0--1.0-426f9b?style=flat-square" alt="CLI and catalog license: CC0-1.0" /></a>
  <a href="docs/ecosystem-licenses.md"><img src="https://img.shields.io/badge/Workbench-MIT-426f9b?style=flat-square" alt="Workbench code license: MIT" /></a>
  <a href="docs/ecosystem-release.md#install-the-cli"><img src="https://img.shields.io/badge/Node.js-24.9%2B-43853d?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Getting started: Node.js 24.9+" /></a>
  <a href="https://uni-medical.github.io/sage-med-harness-homepage/"><img src="https://img.shields.io/badge/Website-SageMed_Harness-2f6f5e?style=flat-square" alt="SageMed Harness website" /></a>
</p>

<p align="center">
  <a href="https://arxiv.org/abs/2612.02356"><img src="https://img.shields.io/badge/arXiv-2612.02356-b31b1b?style=flat-square&amp;logo=arxiv&amp;logoColor=white" alt="Read paper 2612.02356 on arXiv" /></a>
  <a href="https://huggingface.co/papers/2612.02356"><img src="https://img.shields.io/badge/%F0%9F%A4%97_Hugging_Face-Papers-ffd21e?style=flat-square" alt="View the paper on Hugging Face Papers" /></a>
</p>

<p align="center">English · <a href="README.zh.md">中文</a></p>

<p align="center"><a href="#quick-start">Quick start</a> · <a href="https://uni-medical.github.io/sage-med-harness-homepage/">Explore the catalog</a> · <a href="#documentation">Documentation</a> · <a href="#agent-workbench">Agent workbench</a></p>

SageMed Harness brings together **Skills, MCP servers, CLI tools, and DSH plugins** so medical capabilities can be discovered, understood, combined, and reused. Use **sagemed-cli** to find components, build workflows, create new capabilities, and evaluate quality. Use the **agent workbench** to create and improve medical agents through conversation.

## Core capabilities

| Capability | Entry point | What you can do |
| :--- | :--- | :--- |
| **Discover** | `search` | Find capabilities for a task using metadata and component relationships. |
| **Understand** | `inspect` | Explore interfaces, configuration, sources, and quality information. |
| **Connect** | `neighbors` | Find dependencies, upstream/downstream components, alternatives, and complements. |
| **Task-driven execution** | `metaharness` | Let an agent discover, assemble, install, and run capabilities, then iterate with feedback. |
| **Create components** | `create` | Turn requirements into reusable components, or generate and verify DSH plugins from literature and local papers. |
| **Evaluate quality** | `evaluate` | Assess components across six dimensions and produce quality cards with reasons and evidence. |

## Quick start

### Install the CLI

Requires **Node.js 24.9+**; the same command installs or upgrades:

```bash
npm install -g sagemed-cli
```

[Installation and paths](docs/ecosystem-release.md#install-the-cli) · [Offline ecosystem bundle](docs/ecosystem-release.md#offline-ecosystem-bundle)

<p align="center"><img src="assets/readme/ecosystem.en.svg" width="1040" alt="Give the agent a task: discover capabilities, assemble and install components, execute, and improve with feedback." /></p>

### Give the agent a task

Complete [setup (中文)](README.metaharness.zh.md#开始使用), write your task in natural language in `task.md`, and run:

```bash
sagemed-cli metaharness agent --prompt-file task.md
```

The agent finds suitable components, assembles and runs them, then refines the workflow with feedback. Versions and reasons for changes are retained. [Usage guide (中文)](README.metaharness.zh.md)

<details>
<summary>Natural-language shortcut</summary>

`sagemed-cli` also accepts a task directly in the command:

```bash
sagemed-cli metaharness "Organize the lung-cancer papers in this directory into a sourced evidence table and brief"
```

</details>

### Explore components

Search the ecosystem directly and inspect capabilities and relationships:

```bash
sagemed-cli search "PubMed literature search" --limit 5
sagemed-cli inspect "<entry-id>"
sagemed-cli neighbors "<entry-id>"
```

### Install a component

Install an Entry directly into your DSH profile. Preview the plan first, then install, list what is installed, and uninstall by installation id:

```bash
sagemed-cli install "<entry-id>" --dry-run        # plan only: source, destination, verification level
sagemed-cli install "<entry-id>"                  # install (adds --install-only to skip the startup check)
sagemed-cli install --list                       # installed components, their paths and install time
sagemed-cli install --status <installation-id>   # one receipt
sagemed-cli uninstall "<installation-id>"
```

`install --list` / `--status` read the receipts under `DSH_HOME/dsh-med/receipts` and report whether each recorded install path still exists; it does not re-run startup or business checks. Install reports say which verification stages actually passed (`installation`, `activation`, `startup`, `business`) — stages not run are reported as unverified, never as passed.

### Create new components

Paper2Plugin uses `create` to turn a method in a paper into a DSH plugin you can review, verify, and run. This walkthrough uses the repository's synthetic evidence example. Run it from the repository root with a [CLI built from this checkout (Chinese)](docs/metaharness-reference.zh.md#2-安装-cli) and a [configured DSH runtime and model (Chinese)](docs/metaharness-reference.zh.md#4-配置模型与永久插件).

**1. Generate a draft.** Start with the local method note below. To retrieve open literature before drafting, use `create draft "Find a reusable context compression method" --search-papers`.

```bash
SAMPLE=examples/metaharness/context
OUT=runs/paper-evidence-demo
mkdir -p "$OUT"
sagemed-cli create draft 'Implement the evidence context in the method note. Preserve its exact section name and default text.' \
  --paper "$SAMPLE/method-note.md" --role contextMemory --new-plugin > "$OUT/draft.json"
```

`review-required` and exit code 2 mean the draft is ready for review. Read `draft.draftId` from the output.

**2. Review and verify.** Replace `DRAFT_ID` with the draft ID and `DIGEST` with the digest from the review. Read `review.entries` and `materialFiles` before accepting. DSH calls `apply(ctx, config)` from `index.mjs` when it loads the plugin and registers the mechanism.

```bash
sagemed-cli create review --draft DRAFT_ID > "$OUT/review.json"
sagemed-cli create build --draft DRAFT_ID --accept DIGEST \
  --checks "$SAMPLE/independent.mjs" --repair > "$OUT/build.json"
```

Admission runs native installation and self-tests, independent host checks, and a real DSH test agent turn. This example verifies that the new instructions reach the model request. With `ready=true`, take the Formal ID from `plugins[0].entryId`.

Failed versions stay Candidate. `--repair` changes the implementation against the same frozen checks and self-tests for up to five repair rounds by default. If the self-tests or design need changes, run `sagemed-cli create revise --draft DRAFT_ID --feedback "Describe the test or design changes"`, then repeat step 2 with the new draft ID and digest.

**3. Assemble and run.** Replace `ENTRY_ID` with the Formal ID. Use a fresh Harness ID on subsequent runs.

```bash
sagemed-cli search ENTRY_ID
sagemed-cli metaharness generate --id paper-evidence-demo \
  --query 'Summarize the synthetic evidence record.' --entry ENTRY_ID
sagemed-cli metaharness edit --id paper-evidence-demo --revision 1 \
  --patch "$SAMPLE/review.patch.json" --reason 'Review the synthetic evidence task'
sagemed-cli metaharness assemble --id paper-evidence-demo > "$OUT/assembly.json"
sagemed-cli metaharness run --id paper-evidence-demo \
  --prompt-file "$SAMPLE/task.md" --cwd "$OUT" > "$OUT/run.json"
```

`assembly.json` records the installed plugin and named Profile. When the turn finishes, `run.json` records `status=completed`, `finalResponse`, and `usage`. Verify that the response preserves source E-01, the date 2026-01-15, and the pending denominator review. To install directly into a named Profile, use `sagemed-cli create install --id ENTRY_ID --profile NAME`.

[CLI reference (Chinese)](docs/cli-reference.zh.md#create-从需求或论文创造组件) · [Repair demo (Chinese)](examples/metaharness/README.md#create-自动修复-demo)

### Evaluate component quality

Component authors configure the [evaluation engine](docs/ecosystem-qc.md), component inventory, and model connection:

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

Assess risk disclosure, documentation completeness, interface consistency, maintainability, cost awareness, and medical relevance. Quality cards include reasons and evidence. [Evaluation guide](docs/ecosystem-qc.md)

### Install the agent workbench (DSH plugin)

The following command is for a DSH Web profile you run yourself. DSH Desktop manages its own desktop profile; install the workbench from the app's Plugins page.

Install the npm package into the default Web profile (see the npm badge at the top for the published version):

```bash
dsh plugin --profile web add sagemed-harness
```

For another self-run profile, replace `web` with its name. The plugin bundles the CLI and the component catalog, so search works right after installation.

## Agent workbench

Built on DeepSeek Harness. Start with a task and **create, run, improve, and reuse medical agents through conversation**.

- **Create on demand:** Describe a task, discover and combine the components it needs, and run the agent in the same conversation.
- **Improve with feedback:** Refine prompts, skills, and tool workflows. When you enable comparative optimization, test versions on the same tasks, retain valid improvements, and roll back unsuccessful changes.
- **Save and reuse:** Save agents you want to keep to My Agents. Use them in future tasks and keep refining them to build your own library of medical agents.

[Install the agent workbench](docs/ecosystem-release.md#install-the-agent-workbench)

| Component catalog | Ability graph |
| :---: | :---: |
| <a href="assets/readme/catalog.en.png"><img src="assets/readme/catalog.en.png" alt="Component catalog: find capabilities, review quality information, and add them to a task." /></a> | <a href="assets/readme/atlas.en.png"><img src="assets/readme/atlas.en.png" alt="Ability graph: explore dependencies, complements, alternatives, and co-occurrence." /></a> |
| Find capabilities, review quality information, and add them to a task. | Explore dependencies, complements, alternatives, and co-occurrence. |

## Documentation

| What you want to do | Guide |
| :--- | :--- |
| Install the CLI or workbench | [Installation](docs/ecosystem-release.md) |
| Find and create components | [CLI guide (中文)](CLI.zh.md) |
| Run tasks and improve agents | [Meta Harness (中文)](README.metaharness.zh.md) |
| Score component quality | [Component evaluation](docs/ecosystem-qc.md) |
| Develop or integrate | [Architecture (中文)](docs/architecture.zh.md) |
| Check reuse terms | [Licenses and sources](docs/ecosystem-licenses.md) |

Contribute components, improve documentation, or report issues through [Issues](https://github.com/uni-medical/Sage-Med-Harness/issues) and [Pull Requests](https://github.com/uni-medical/Sage-Med-Harness/pulls).

## Acknowledgements

We thank the [DeepSeek Harness team](https://github.com/deepseek-ai/deepseek-harness), the [Model Context Protocol](https://modelcontextprotocol.io/) community, and the authors and maintainers of the upstream components represented in the catalog.

## License

SageMed Harness first-party code and catalog contributions: **[CC0-1.0](LICENSE)**. Shusheng Qingnang first-party plugin code: **MIT**. Third-party components, dependencies, and services retain their own licenses and terms. See [license scope](docs/ecosystem-licenses.md).
