# Complete Tasks with Meta Harness

English · [中文](README.metaharness.zh.md)

**Describe a task and let the agent discover medical capabilities, assemble and install components, verify execution, and improve through feedback.**

## Use in the Agent Workbench

After [installing the agent workbench](docs/ecosystem-release.md#install-the-agent-workbench), open **Sage Med-Harness** in the DSH sidebar and describe your goal, materials, and deliverables directly in conversation. For example:

> Extract study design, sample size, and primary outcomes from the uploaded lung-cancer papers, and produce a sourced evidence table and brief. Reuse existing components first, and fill gaps only when needed.

Test the generated agent directly in the same conversation, iterate with feedback, and click **Save** when satisfied to add it to **My Agents** for reuse. Creation and trial runs do not require running comparative optimization first.

## Getting Started

For terminal CLI usage, [install sagemed-cli](docs/ecosystem-release.md#install-the-cli) and complete the one-time [DSH runtime and model setup (Chinese)](docs/metaharness-reference.zh.md#3-安装固定版本的-dsh).

Run a task directly in the current working directory:

```bash
sagemed-cli metaharness "Organize the lung-cancer papers in this directory into a sourced evidence table and brief"
```

For longer prompts, pass a file:

```bash
sagemed-cli metaharness --prompt-file task.md
```

**Legacy compatibility:** users on `0.1.0` can [upgrade](docs/ecosystem-release.md#install-the-cli) or continue running:

```bash
sagemed-cli metaharness agent --prompt-file task.md
```

The agent uses the unified `med_cli` tool to discover, assemble, and run components as needed. If a selected component requires an external API, configure it only when prompted.

## From Execution to Improvement

**Describe task → Assemble capabilities → Execute & verify → Improve with feedback → Save & reuse**

In the workbench, refine an agent directly from task feedback. When you enable comparative optimization, set the attempt limit to evaluate candidate revisions against the parent on the same fixed tasks—retaining verified gains and rolling back regressions. Changes target prompts, skills, and tool workflows while keeping model parameters fixed.

The CLI supports up to one linked revision round; the workbench supports multi-round comparative optimization. Component bindings, run receipts, and change rationales are preserved per version.

## Create Components

Turn a natural-language task, local paper, PMCID, or public repository into a reviewable component:

```bash
sagemed-cli create "Extract study design and primary outcomes from clinical papers"
sagemed-cli create "Implement the method from this paper" --from ./paper.pdf
```

Without an `entry-service`, `create` checks Formal catalog entries first and falls back to your configured local model with read-only public literature/repository search (use `--offline` for local-only). Review the draft, run `create build --accept DIGEST --checks independent.mjs --repair` for independent verification, and install or assemble the admitted Formal Entry ID in `metaharness`. [End-to-end walkthrough](README.md#create-new-components)

## Next Steps

- [Search, inspect, and create components](CLI.md)
- [Evaluate component quality](docs/ecosystem-qc.md)
- [Model setup, full commands, and troubleshooting (Chinese)](docs/metaharness-reference.zh.md)
