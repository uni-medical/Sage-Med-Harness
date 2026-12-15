<p align="center"><img src="assets/readme/logo.png" width="96" height="96" alt="Sage Med-Harness logo" /></p>

<h1 align="center">Sage Med-Harness</h1>

<p align="center"><strong>An open component ecosystem for medical AI agents</strong><br />Discover medical capabilities. Build agents. Improve through task feedback.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/sagemed-cli"><img src="https://img.shields.io/npm/v/sagemed-cli?style=flat-square&amp;logo=npm&amp;label=sagemed-cli&amp;color=2f6f5e" alt="sagemed-cli on npm" /></a>
  <a href="https://www.npmjs.com/package/sagemed-harness"><img src="https://img.shields.io/npm/v/sagemed-harness?style=flat-square&amp;logo=npm&amp;label=sagemed-harness&amp;color=2f6f5e" alt="sagemed-harness on npm" /></a>
  <a href="https://github.com/uni-medical/Sage-Med-Harness"><img src="https://img.shields.io/github/stars/uni-medical/Sage-Med-Harness?style=flat-square&amp;logo=github&amp;color=2f6f5e" alt="GitHub Stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/CLI_%26_catalog-CC0--1.0-426f9b?style=flat-square" alt="CLI and catalog license: CC0-1.0" /></a>
  <a href="docs/ecosystem-licenses.md"><img src="https://img.shields.io/badge/Workbench-MIT-426f9b?style=flat-square" alt="Workbench code license: MIT" /></a>
  <a href="docs/ecosystem-release.md#install-the-cli"><img src="https://img.shields.io/badge/Node.js-24.9%2B-43853d?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Getting started: Node.js 24.9+" /></a>
  <a href="https://uni-medical.github.io/sage-med-harness-homepage/"><img src="https://img.shields.io/badge/Website-Sage_Med--Harness-2f6f5e?style=flat-square" alt="Sage Med-Harness website" /></a>
</p>

<p align="center">
  <a href="https://arxiv.org/abs/2612.02356"><img src="https://img.shields.io/badge/arXiv-2612.02356-b31b1b?style=flat-square&amp;logo=arxiv&amp;logoColor=white" alt="Read paper 2612.02356 on arXiv" /></a>
  <a href="https://huggingface.co/papers/2612.02356"><img src="https://img.shields.io/badge/%F0%9F%A4%97_Hugging_Face-Papers-ffd21e?style=flat-square" alt="View the paper on Hugging Face Papers" /></a>
</p>

<p align="center">English · <a href="README.zh.md">中文</a></p>

<p align="center"><a href="#agent-workbench">Agent workbench</a> · <a href="#quick-start">Quick start</a> · <a href="https://uni-medical.github.io/sage-med-harness-homepage/">Explore the catalog</a> · <a href="#documentation">Documentation</a></p>

Sage Med-Harness unifies 10,000+ medical **Skills, MCP servers, CLI tools, and DSH plugins**, making these capabilities discoverable, inspectable, composable, and reusable. With the **DSH Agent Workbench** and **sagemed-cli**, agents assemble components on demand for real-world medical tasks and evolve through execution feedback.

<p align="center"><img src="assets/readme/ecosystem.en.svg" width="1040" alt="Give the agent a task: discover capabilities, assemble and install components, execute, and improve with feedback." /></p>

## Core capabilities

| Capability | Entry point | What you can do |
| :--- | :--- | :--- |
| **Discover** | `search` | Find capabilities for a task using metadata and component relationships. |
| **Understand** | `inspect` | Explore interfaces, configuration, sources, and quality information. |
| **Connect** | `neighbors` | Find dependencies, upstream/downstream components, alternatives, and complements. |
| **Install** | `install` / `uninstall` | Preview, install, inspect receipts, and uninstall catalog components in a DSH profile. |
| **Task-driven execution** | `metaharness` | Let an agent discover, assemble, install, and run capabilities, then iterate with feedback. |
| **Create components** | `create` | Turn a natural-language task, paper, PMCID, or public repository into a verifiable DSH plugin. |
| **Evaluate quality** | `evaluate` | Assess components across six dimensions and produce quality cards with reasons and evidence. |

## Agent workbench

Built on DeepSeek Harness. Open **Sage Med-Harness** in the DSH sidebar to **create, run, improve, and reuse medical agents through conversation**:

- **Create on demand:** Describe a task, discover and combine the components it needs, and run the agent in the same conversation.
- **Improve with feedback:** Refine prompts, skills, and tool workflows. When comparative optimization is enabled, test versions on the same tasks, retain valid improvements, and roll back unsuccessful changes.
- **Save and reuse:** Save agents you want to keep to **My Agents**, reuse them in future tasks, and build your own library of medical agents.

| Agent workbench |
| :---: |
| <a href="assets/readme/workbench.en.png"><img src="assets/readme/workbench.en.png" alt="Sage Med-Harness Agent Workbench: start from a medical research question, assemble components, run tasks, and save reusable agents." /></a> |
| Start from a medical question, assemble components, run tasks, and save reusable agents. |

| Component catalog | Capability atlas |
| :---: | :---: |
| <a href="assets/readme/catalog.en.png"><img src="assets/readme/catalog.en.png" alt="Component catalog: find capabilities, review quality information, and add them to a task." /></a> | <a href="assets/readme/atlas.en.png"><img src="assets/readme/atlas.en.png" alt="Capability atlas: explore dependencies, complements, alternatives, and co-occurrence." /></a> |
| Browse 10,000+ components, inspect quality cards, and add them to a task. | Explore dependencies, complements, alternatives, and co-occurrence in an interactive graph. |

## Quick start

### Prompts for AI Agents

**Install the CLI and run a task:**

```text
Install sagemed-cli globally (`npm install -g sagemed-cli`) and verify it works, then run `sagemed-cli metaharness "<describe your medical task>"` to discover and compose verified medical components for the task. If a required capability is missing, draft it with `sagemed-cli create "<requirement>" --from <local-pdf-or-PMCID-or-GitHub-URL>` and show me the review summary before running `create build` or `install`.
```

**Install the workbench plugin in DSH:**

```text
Install and enable `sagemed-harness` using the native plugin manager, check the installation receipt, and tell me whether a restart is required.
```

---

### Option 1: DSH Agent Workbench

Workbench 0.1.5 supports DSH Harness `0.2.2-alpha.2` through `0.2.3-alpha.4` and `0.3.0-alpha.1` through `0.3.0-rc.2`. For standalone DSH, use Node.js `^24.22.3 || >=26.13.1` from Harness 0.2.3-alpha.2 onward and Node.js 24.9+ for earlier supported versions. The standalone plugin bundles the CLI and catalog.

1. **Install `sagemed-harness`**
   - **DSH Desktop:** Open **Plugins → Add plugin**, enter `sagemed-harness`, install, and restart when prompted.
   - **DSH Web / CLI:**
     ```bash
     dsh plugin --profile web add --config.package-import-method=copy sagemed-harness
     ```
2. **Open and run**
   - Click **Sage Med-Harness** in the DSH sidebar, describe your medical task or select components from **Components** / **Capability Atlas**, try the agent in conversation, and save it to **My Agents**.

[Workbench installation, checksum and offline bundle guide](docs/ecosystem-release.md#install-the-agent-workbench)

---

### Option 2: Terminal CLI (`sagemed-cli`)

Requires **Node.js 24.9+**; the same command installs or upgrades:

```bash
npm install -g sagemed-cli
```

#### 1. Search, inspect, and install components

```bash
sagemed-cli search "PubMed literature search" --limit 5
sagemed-cli inspect "<entry-id>"
sagemed-cli neighbors "<entry-id>"

# Preview plan first, then install and manage by receipt
sagemed-cli install "<entry-id>" --dry-run
sagemed-cli install "<entry-id>"
sagemed-cli install --list
sagemed-cli uninstall "<installation-id>"
```

Installation receipts record only verification stages actually executed; see the [CLI guide](CLI.md#install-components) for details.

Installation prepares a GitHub Skill's `SKILL.md` from the pinned source. It normalizes the filename and manifest for DSH, preserves the body and invocation settings, and fills missing fields from reviewed catalog metadata. Ambiguous metadata requires review. Use `plan.details.skillRuntimeName` in the install receipt to find the Skill in DSH.

#### 2. Give an agent a task (`metaharness`)

After one-time [runtime & model setup](README.metaharness.md#getting-started), run a task directly in natural language:

```bash
sagemed-cli metaharness "Organize the lung-cancer papers in this directory into a sourced evidence table and brief"
```

The agent discovers suitable components, assembles and runs them, and refines the workflow with feedback while keeping version history. [Meta Harness guide](README.metaharness.md)

#### 3. Create new components

<a id="create-new-components"></a>

Turn a natural-language task, local PDF/note, PMCID, or public GitHub/HTTPS URL into a reviewable, verifiable component:

```bash
# Directly from a natural-language requirement (add --offline for local catalog only)
sagemed-cli create "Find a reusable context compression method"

# --from auto-detects local files, PMCIDs, GitHub repositories, and public HTTPS pages
sagemed-cli create "Extract executable methods from this paper" --from ./method.pdf
sagemed-cli create "Implement the open-paper workflow" --from PMC7094941
sagemed-cli create "Wrap this repository as a component" --from https://github.com/org/repo
```

<details>
<summary>End-to-end walkthrough: draft → review → independent check &amp; repair → install</summary>

This walkthrough uses the repository's synthetic evidence example with a [built CLI (Chinese)](docs/metaharness-reference.zh.md#2-安装-cli) and a [configured DSH runtime and model (Chinese)](docs/metaharness-reference.zh.md#4-配置模型与永久插件).

**1. Generate a draft:** `review-required` and exit code 2 mean the draft is ready for review; read `draft.draftId` from the output.

```bash
SAMPLE=examples/metaharness/context
OUT=runs/paper-evidence-demo
mkdir -p "$OUT"
sagemed-cli create 'Implement the evidence context in the method note. Preserve its exact section name and default text.' \
  --from "$SAMPLE/method-note.md" --role contextMemory --new-plugin > "$OUT/draft.json"
```

**2. Review, verify, and install:** replace `DRAFT_ID` and `DIGEST` with values from `review`; `--repair` retries failed admissions up to 5 rounds against the frozen checks; once `ready=true`, take `ENTRY_ID` from `plugins[0].entryId`.

```bash
sagemed-cli create review --draft DRAFT_ID > "$OUT/review.json"
sagemed-cli create build --draft DRAFT_ID --accept DIGEST \
  --checks "$SAMPLE/independent.mjs" --repair > "$OUT/build.json"
sagemed-cli install ENTRY_ID --profile my-profile
```

Need changes? Run `sagemed-cli create revise --draft DRAFT_ID --feedback "Describe the changes"` and repeat step 2.

[CLI reference (Chinese)](docs/cli-reference.zh.md#create-从需求论文或仓库创造组件) · [End-to-end Meta Harness](README.metaharness.md)

</details>

<details>
<summary>Evaluate component quality</summary>

Configure the [evaluation engine](docs/ecosystem-qc.md), component inventory, and model connection, then run:

```bash
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

Assesses risk disclosure, documentation completeness, interface consistency, maintainability, cost awareness, and medical relevance, producing quality cards with reasons and evidence. [Evaluation guide](docs/ecosystem-qc.md)

</details>

[Installation and paths](docs/ecosystem-release.md#install-the-cli) · [Offline ecosystem bundle](docs/ecosystem-release.md#offline-ecosystem-bundle) · [Full CLI guide](CLI.md)

## Documentation

| What you want to do | Guide |
| :--- | :--- |
| Install the CLI or workbench | [Installation](docs/ecosystem-release.md) |
| Find, install, and create components | [CLI guide](CLI.md) |
| Run tasks and improve agents | [Meta Harness](README.metaharness.md) |
| Score component quality | [Component evaluation](docs/ecosystem-qc.md) |
| Develop or integrate | [Architecture (Chinese)](docs/architecture.zh.md) |
| Check reuse terms | [Licenses and sources](docs/ecosystem-licenses.md) |

Contribute components, improve documentation, or report issues through [Issues](https://github.com/uni-medical/Sage-Med-Harness/issues) and [Pull Requests](https://github.com/uni-medical/Sage-Med-Harness/pulls).

## Acknowledgements

We thank the [DeepSeek Harness team](https://github.com/deepseek-ai/deepseek-harness), the [Model Context Protocol](https://modelcontextprotocol.io/) community, and the authors and maintainers of the upstream components represented in the catalog.

## License

Sage Med-Harness first-party CLI and catalog contributions: **[CC0-1.0](LICENSE)**. Workbench plugin first-party code: **MIT**. Third-party components, dependencies, and services retain their own licenses and terms. See [license scope](docs/ecosystem-licenses.md).
