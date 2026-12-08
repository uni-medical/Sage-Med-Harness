# Complete Tasks with Meta Harness

English · [中文](README.metaharness.zh.md)

Use Meta Harness to find and use medical components. Describe a task in the workbench or run it from your terminal.

## Use in the Agent Workbench

1. Install the workbench and open **Sage Med-Harness** from the DSH sidebar. [Install the workbench](docs/ecosystem-release.md#install-the-agent-workbench)
2. Provide your materials and describe what you want back. For example, “Extract study design, sample size, and main findings from these lung-cancer papers and put them in a table with sources.”
3. Try the agent in the same conversation. When it works for your task, click **Save** and reopen it later from **My Agents**.

## Getting Started

Install the CLI and configure your model. Then open a terminal in the folder that contains your materials and run a task. [Install the CLI](docs/ecosystem-release.md#install-the-cli) · [Runtime and model setup (Chinese)](docs/metaharness-reference.zh.md#3-安装固定版本的-dsh)

```bash
sagemed-cli metaharness "Turn the lung-cancer papers in this folder into an evidence table with sources"
```

For a longer task, write it in `task.md` and run `sagemed-cli metaharness --prompt-file task.md`.

## Try a CLI-created Agent in the Workbench

Install the DSH runtime and make sure `pnpm` is available. You can create the agent and run the trial without a model key. [Install the runtime (Chinese)](docs/metaharness-reference.zh.md#3-安装固定版本的-dsh)

1. **Create and check the agent.** If you installed DSH elsewhere, change `MED_RUNTIME` to that directory.

   ```bash
   MED_RUNTIME="$HOME/.local/share/dsh-med/runtime"
   sagemed-cli metaharness generate --id evidence-summary --preset med-evidence-summary \
     --query 'Organize the evidence from the supplied materials by source.'
   sagemed-cli check --scope metaharness --id evidence-summary --runtime "$MED_RUNTIME"
   ```

2. **Install after the check passes.** When you see `trial-ready`, copy the path under `bundleDirectory`. Replace `web` with the Profile name used by your workbench.

   ```bash
   dsh plugin --profile web add '<absolute path from bundleDirectory>'
   ```

3. **Open a new conversation.** Reload if prompted, select `med-evidence-summary` in the new conversation, and send it a task. [Export and desktop installation steps (Chinese)](docs/metaharness-reference.zh.md#导出-preset-到青囊工作台)

### Baseline Check and Five-Round Trial

To check your installation first, run the baseline check and look for `passed`. If you ran `metaharness setup`, you can omit `--runtime` from either check command.

```bash
sagemed-cli check --scope metaharness --runtime "$HOME/.local/share/dsh-med/runtime"
```

If the agent's trial fails, use the report to fix the issue and rerun the check with `--id`. Trials stop after five rounds, including the first, and the failure report remains available. Check a revised version before installing it. [Trial checks and troubleshooting (Chinese)](docs/cli-reference.zh.md#meta-harness-基础检查与试跑)

## From Execution to Improvement

After trying the agent, say what to change. For example, “Group the table by study and cite a source for each finding.” In the workbench, continue in the same conversation. [CLI runs and feedback (Chinese)](docs/cli-reference.zh.md#单声明-harness-的完整命令链)

## Create Components

If existing components fall short, start a draft from a paper.

```bash
sagemed-cli create "Implement the method from this paper" --from ./paper.pdf
```

Once you review the draft and it passes the required checks, you can use the component in a task. [Review and verification steps](README.md#3-create-new-components)

## Next Steps

- [Search, inspect, and explore component relationships](CLI.md)
- [Evaluate component quality](docs/ecosystem-qc.md)
- [Model setup, full commands, and troubleshooting (Chinese)](docs/metaharness-reference.zh.md)
