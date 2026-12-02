<p align="center"><img src="assets/readme/logo.png" width="96" height="96" alt="SageMed Harness logo" /></p>

<h1 align="center">SageMed Harness</h1>

<p align="center"><strong>An open component ecosystem for medical AI agents</strong><br />Discover medical capabilities. Build agents. Improve through task feedback.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sagemed-cli"><img src="https://img.shields.io/npm/v/sagemed-cli?style=flat-square&amp;logo=npm&amp;label=npm&amp;color=2f6f5e" alt="sagemed-cli on npm" /></a>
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
| **Create components** | `create` | Turn requirements or papers into reusable components that extend the ecosystem. |
| **Evaluate quality** | `evaluate` | Assess components across six dimensions and produce quality cards with reasons and evidence. |

## Quick start

### Install the workbench (one command)

**DSH Desktop:** open **Plugins → Add plugin**, enter the package name, and install:

```text
sagemed-harness
```

**DSH Web / CLI:**

```bash
dsh plugin --profile web add sagemed-harness
```

The package bundles the CLI and the component catalog, so search works immediately after install with no extra configuration. Requires DSH 0.2.2 (`0.2.2-alpha.2` through `0.2.2`; tested on `0.2.2-rc.5`). DSH 0.2.3 changed the plugin tool APIs and is not supported yet.

[sagemed-harness 0.1.0](https://www.npmjs.com/package/sagemed-harness) is available on npm.

<details>
<summary>Install from a local package</summary>

For an offline machine, download the package with `npm pack sagemed-harness`, then open **Plugins → Add plugin** and enter the absolute path to the `.tgz`; it includes the CLI and catalog used by search. Upgrading from an older release that set `catalogDir`? The plugin detects a legacy directory and falls back to the bundled CLI automatically. If you have the older split ecosystem bundle instead, [connect its external catalog](docs/ecosystem-release.md#install-the-agent-workbench).

</details>

<p align="center"><img src="assets/readme/ecosystem.en.svg" width="1040" alt="Give the agent a task: discover capabilities, assemble and install components, execute, and improve with feedback." /></p>

### Install the CLI

[sagemed-cli 0.2.0](https://www.npmjs.com/package/sagemed-cli/v/0.2.0) is available on npm. Requires **Node.js 24.9+**; use the same command to install or upgrade:

```bash
npm install -g sagemed-cli@0.2.0
```

[Installation and paths](docs/ecosystem-release.md#install-the-cli) · [0.2.0 release checks](docs/cli-release-0.2.0.md) · [Offline ecosystem bundle](docs/ecosystem-release.md#offline-ecosystem-bundle)

### Give the agent a task

Complete [setup (中文)](README.metaharness.zh.md#开始使用), write your task in natural language in `task.md`, and run:

```bash
sagemed-cli metaharness agent --prompt-file task.md
```

The agent finds suitable components, assembles and runs them, then refines the workflow with feedback. Versions and reasons for changes are retained. [Usage guide (中文)](README.metaharness.zh.md)

<details>
<summary>Natural-language shortcut (0.2.0+)</summary>

The published `sagemed-cli@0.2.0` also accepts a task directly in the command:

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

Extend the ecosystem from requirements or methods in papers:

```bash
sagemed-cli create "Extract study design, sample size, and main findings from papers"
sagemed-cli create --paper paper.pdf
```

[Generation setup and usage (中文)](README.metaharness.zh.md#创造组件)

### Evaluate component quality

Component authors configure the [evaluation engine](docs/ecosystem-qc.md), component inventory, and model connection:

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

Assess risk disclosure, documentation completeness, interface consistency, maintainability, cost awareness, and medical relevance. Quality cards include reasons and evidence. [Evaluation guide](docs/ecosystem-qc.md)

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
