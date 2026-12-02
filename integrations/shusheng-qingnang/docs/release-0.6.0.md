# 医学创造 0.6.0-alpha2.1：接通 DSH-Med Skill 安装与 bundle 装配

目标运行时仍为 Harness **0.2.2-alpha.2**。本版在独立研究副本开发；未修改原青囊插件、DSH-Med CLI、用户旧实验或 Desktop Profile。发布包的生成不等于已安装到 Desktop。

## 源码诊断

DSH-Med 已有安装功能，不需要新造 Qingnang CLI：

| 接口/实现 | 源码 | 责任与边界 |
|---|---|---|
| `metaharness install/uninstall` | `D:/work/builds/DSH-Med/05/src/cli-routing.ts:161` | 路由到既有安装器，与 MetaHarness 独立 Agent 运行器分开 |
| `install()` | `05/src/dsh-med-main.ts:187` | 从 Entry 的结构化安装字段解析类型、来源、版本和配置；非交互 JSON 回执 |
| `installComponent()` | `05/src/install.ts:7043` | Skill、MCP、CLI、DSH 插件的规划、执行、分阶段证据和安装回执 |
| `installSkill()` | `05/src/install.ts:2985` | 固定上游提交、下载/审计、复制 Skill 文件、记录所有权；不运行其脚本或验证业务依赖 |
| `dshHome()` | `05/src/install.ts:399` | 使用 `DSH_HOME` 或用户 `.dsh`，因此不能直接继承 Desktop 的路径 |
| CLI 激活 | `05/src/dsh-med-main.ts:228` | 原 CLI 默认 `configureUserPath:true`；不能把所有类型无差别直通当前 Desktop |

旧医学创造虽然提供 `med_cli`，却只开放检索、Entry 编辑、paper2plugin，没有安装入口。目录引用和工具名称绑定均不负责下载或装配 Skill。旧目录系统提示词又把模型引向摘要查询，缺少从原始接口/材料到实际组合的要求。

## 本版行为

1. `med_cli` 复用 `metaharness install ENTRY_ID --dry-run --json` 检查全部四类组件。
2. 对 reviewed、固定 40 位 revision 的 Skill，去掉 `--dry-run` 后复用原安装器下载；独立 `DSH_HOME` 位于当前 Creator 的 `ecosystem-state/component-homes/<Entry-hash>/`。不继承 GitHub token 或交互 Git 凭据，不执行 Skill 代码。
3. 返回 `skillBinding={entryId,operationId}`。将它放进 `spec.skills`，同时把 Entry 记录进 `spec.entries`。生成器核对原生安装回执、所有权标记和逐文件哈希，复制实际文件。模型不能用一个目录 ID 或自行声明的 installed 状态代替安装回执。
4. 生成 `creator-skills/<installation-id>/SKILL.md` 及配套文件、`creator-skills.mjs`。包装模块调用 **当前 alpha.2 原生 `dsh-skill-filesystem.apply()`**，以 `import.meta.url` 定位 bundle 内目录；自动装配 `dsh-tool-skill`。不依赖安装临时目录的绝对路径。
5. 继续走原有 `medical_creator install → 原生 bundle/profile 激活 → run_task`。真实试用须确认目标 Skill 能按名称加载，并验证任务需要的实际依赖；装了方法文件不意味着已经接通外部工具。

示例：

```json
{"args":["metaharness","install","skill:maziyarpanahi/openmed/maziyarpanahi-openmed-skills-structuring-radiology-reports-50c697f5","--dry-run","--json"]}
```

检查后用同一调用去掉 `--dry-run`，再使用真实回执：

```json
{
  "name": "任务方法智能体",
  "instructions": "处理任务前通过 skill 加载所选方法；依赖未接通时明确报告。",
  "tools": ["@deepseek-ai/dsh-tool-fs"],
  "entries": [{"id": "<实际 Entry id>"}],
  "skills": [{"entryId": "<同一 Entry id>", "operationId": "<安装工具实际返回的 operationId>"}]
}
```

不强制为简单任务安装无关组件。需要复用时先检查能力、接口和方法材料；无需安装时说明现有哪项能力已覆盖。不能仅因 Entry 类型是 Skill 就说“需要 API 密钥，所以只能作参考”。

## 失败、冻结与证据

- `configure` 即使进程退出码为零，仍返回 `requires-configuration`，不生成可装配 binding。
- 重复 Skill 准备复用已完成回执并重新核对字节；超时保留 `outcome-unknown`，不盲重试；内容变化阻止继续打包。
- 打包复制原始内容，保留相对参考文件和脚本；脚本只是文件，不在准备时执行。单项/总量遵守 bundle 限额；不支持的二进制资产或文件类型明确报错，不偷偷丢弃。
- 已生成 bundle 有独立文件快照。安装源后来变化不影响它；`skills` 纳入 RSI 的 tools 修改族，提示词-only 迭代不能偷换 Skill。
- 诊断区分 `source-only`、`packaged-skill-loader-available`、`packaged-skill-loader-missing`。仅看见通用 `skill` 工具不能证明加载过某个具体 Skill；`skillLoadVerified` 保持 false，不能从泛化工具调用推断医学正确性。

## 当前仍未接通的部分

- MCP 和 CLI：提供真实安装计划，实际执行返回 `requires-native-adapter`。现有安装器的 MCP 配置写法和 CLI PATH 激活需要适配当前 Harness；没有伪报自动挂载成功。
- DSH 插件：计划检查可用；真正 bundle 安装仍走当前 Harness 管理器，不直接执行旧 `dsh plugin` 路径。
- Skill 业务依赖：例如实测条目要求 `openmed.analyze_text`，该依赖没有因安装 SKILL.md 而自动出现。MCP/CLI/外部 API 的调用路径与费用授权仍需逐项确认。
- 多个 Skill 重名、安装失败后的恢复、依赖完整性等仍需在真实会话验收；本版不宣称完整生态自动配置已完成。

## 验证

- Creator 回归：172 项通过，覆盖隔离目录、原生回执、重复准备、变更拒绝、可搬移 bundle、失败状态、冻结族与旧记录兼容；Host/模型回执测试含适配器，不代表真实医疗任务完成。
- 真实 DSH-Med CLI：安装 `structuring-radiology-reports`，提交 `edf416073589badd76d29b668c70428484152b8b`；得到一个 8,806 字节的 `SKILL.md`，SHA-256 为 `8d3f7ce6fd362e90887f09fd7f7f8b9865d5c2ae39e17ef59cb4ca1c41be970a`。
- 实际生成 bundle 并核对完整文件清单。用校验过哈希的 alpha.2 `dsh-skill-filesystem` 源码及测试 Host 适配层，成功发现并读取该 Skill，正文 7,738 字符、无警告。
- **未验证**：新版插件在 Desktop 的真实加载、生成 bundle 的实际安装、会话内 `skill` 调用、业务依赖、医学质量。未调用模型、付费业务 API 或执行 Skill 示例代码。

原始记录：研究工作区 `meta-harness/evidence/CREATOR-011/`。源码检查可复跑：

```powershell
node scripts/verify-creator-skill-source.mjs <bundle-result.json> <report.json>
```

后续完整接入应沿用同一职责分界：DSH-Med 提供发现、源身份、安装计划和材料准备；当前 Harness 提供插件与 MCP 生命周期、权限和 Agent 循环；医学创造连接两者并保存实际依赖/加载/调用证据。无需重做另一个 CLI 或 Agent 定义系统。
