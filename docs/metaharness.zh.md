# 用 Meta Harness 完成任务

[English](metaharness.md) · 中文

用 Meta Harness 查找并使用医学组件。你可以在工作台里描述任务，也可以从终端直接运行。

## 在工作台中使用

1. 安装工作台后，从 DSH 侧边栏打开 **Sage Med-Harness**。 [安装工作台](install.zh.md#安装智能体工作台)
2. 提供材料并说明想要的结果，例如「从上传的肺癌文献中提取研究设计、样本量和主要结论，整理成带来源的证据表。」
3. 在当前对话中试用智能体。满意后点「保存」，下次从「我的智能体」打开。

## 开始使用

独立执行任务时，DSH CLI 和 SDK 需固定为相同版本。可以使用 0.2.2-rc.2、0.2.3-alpha.4 或 0.3.0-rc.2。后两个版本需要 Node.js `^24.22.3 || >=26.13.1`。

启用 `review.mcpToolScope: "selected"` 时，系统会在创建和每步执行前检查完整工具列表，对已核实的 MCP 服务隐藏未选接口，并在回执 `hiddenMcpTools` 中记录。列表格式错误或工具名无效时中止。

安装 CLI 并配置模型后，进入存放材料的目录，直接输入任务。 [安装 CLI](install.zh.md#安装-cli) · [配置运行环境和模型](metaharness.zh.md#3-安装固定版本的-dsh)

```bash
sagemed-cli metaharness "把当前目录的肺癌文献整理成带来源的证据表"
```

任务较长时可写进 `task.md`，再运行 `sagemed-cli metaharness --prompt-file task.md`。

## 在青囊试用 CLI 创建的智能体

先准备 DSH 运行环境，确认终端能运行 `pnpm`。创建和试跑可以在没有模型密钥的情况下完成。 [安装运行环境](metaharness.zh.md#3-安装固定版本的-dsh)

1. **创建并试跑。** 如果你的 DSH 安装在其他目录，先改 `MED_RUNTIME`。

   ```bash
   MED_RUNTIME="$HOME/.local/share/dsh-med/runtime"
   sagemed-cli metaharness generate --id evidence-summary --preset med-evidence-summary \
     --query '按来源整理给定材料的证据。'
   sagemed-cli metaharness check --id evidence-summary --runtime "$MED_RUNTIME"
   ```

2. **通过后安装。** 看到 `trial-ready` 就复制输出中 `bundleDirectory` 的路径。命令以 `web` 为例，请换成青囊实际使用的 Profile 名称。

   ```bash
   dsh plugin --profile web add '<bundleDirectory 的绝对路径>'
   ```

3. **打开新对话。** 按安装提示重新加载，在新对话中选择 `med-evidence-summary`，发一条任务试用。 [导出与桌面端安装说明](metaharness.zh.md#导出-preset-到青囊工作台)

### 基础检查与五轮试跑

想先确认环境是否正常，可以单独跑一次基础检查，看到 `passed` 即通过。已用 `metaharness setup` 配置运行环境时，两条检查命令都可省略 `--runtime`。

```bash
sagemed-cli metaharness check --runtime "$HOME/.local/share/dsh-med/runtime"
```

智能体试跑失败时，按报告修正问题，再运行带 `--id` 的检查。首轮计入五轮上限，用完后停止试跑并保留失败报告。修改后的版本通过检查后再安装。 [试跑与排错](cli.zh.md#meta-harness-基础检查与试跑)

## 从执行到改进

试用后直接说明哪里需要改，例如「证据表请按研究分组，并给每条结论附上出处」。在工作台可以接着当前对话修改。 [CLI 运行与反馈](cli.zh.md#单声明-harness-的完整命令链)

## 创造组件

现有组件不够用时，可以从论文起草一个新组件。

```bash
sagemed-cli create "按论文实现方法组件" --from ./paper.pdf
```

草稿审阅并通过检查后，就可以把组件用到任务里。 [审阅与验收步骤](../README.zh.md#3-创造新组件)

## 进一步使用

- [检索组件、查看详情与关系](cli.zh.md)
- [评估组件质量](evaluate.zh.md)
- [模型配置、完整命令与排错](metaharness.zh.md)
