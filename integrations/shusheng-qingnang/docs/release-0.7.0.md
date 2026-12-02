# 医学创造 0.7.0-alpha2.1

目标仍为 Harness **0.2.2-alpha.2**。本版根据实际创造会话 `session-7cd71391…` 的轨迹修复通用构建/装配机制，不改旧医学智能体的锁定版本、任务或评测记录。代码位于独立插件副本；DSH-Med 的源码与原青囊插件不修改。

## 已有源码直接导入

`medical_creator create/stage` 新增顶层 `sourceFiles`，使用父 Agent 原生文件系统读取既有模块，保留 UTF-8 原始字节和模块边界，保存路径、大小与 SHA-256。目的路径沿用 bundle 的路径/大小限制，每项最多 2 MiB、合计最多 16 MiB。读取失败、路径不合法、截断、编码错误或语法错误在分配新实验/版本前返回。

```json
{
  "action": "create",
  "sourceFiles": {
    "index.js": "agent/index.js",
    "helpers/parse.mjs": "agent/helpers/parse.mjs"
  },
  "spec": {
    "name": "医学任务助手",
    "instructions": "按用户材料完成任务，保留证据与失败原因。",
    "tools": ["@deepseek-ai/dsh-tool-fs"],
    "customPlugins": [{"name": "$bundle", "phase": "agent"}]
  }
}
```

`spec.files` 继续表示字面源码；将 `C:/.../index.js` 当作源码会明确拒绝。生成器使用 `node --check --input-type=module` 做 JS/MJS 语法解析，JSON 用原生解析器；不导入或执行源模块，不运行构建脚本。**语法检查不替代真实 Harness schema、工具输出或功能测试。** 不再要求模型为工具参数重新抄写、合并或压缩所有源文件。

版本记录增加 `sourceReceipts`、`sourceValidation`。源文件后来改变不影响已打包的快照；再次导入是一个显式新版本。

## 任务目录

Agent 自定义 bundle 自动获得 `creator-context.mjs`，由原生 `workingDirectory.ensure(exec.agent)` 和 `fs.resolve` 解析路径。调用示例：

```js
import {taskContext} from './creator-context.mjs'
export const inject = ['tools', 'fs', 'workingDirectory']
export function apply(ctx) {
  // 在实际注册的工具 execute(args, exec) 内：
  // const task = await taskContext(ctx, exec)
  // const target = await task.target('reports/result.txt', {output: true})
  // 使用 ctx.fs 和当前原生读写策略操作 target。
}
```

`task.cwd` 是当前执行 Agent 的目录。`target` 返回原生文件目标；`processPath` 为需要本地库的调用返回进程路径。`output:true` 拒绝逃出本任务目录的路径。辅助模块负责定位，**不授予 IO 权限，不构成代码沙箱**；实际读写继续使用原生策略。

新建/修改的 Agent 工具源码如果直接用 `process.cwd()` 取工作目录，会返回明确的构建诊断，提示改用上述接口。注释和引号内的说明被忽略。这是针对已观察到的目录错误的作者检查，不是完整 JavaScript 静态安全分析；间接别名、所有第三方库与任意 Node IO 不在其保证范围。

## MCP 依赖准备与 Agent 装配

仍调用 DSH-Med 的 `metaharness install`，不另写包管理器或 Agent 运行器。dry-run 回执新增 `adapter.supported/status/scope/reason`，让模型在执行前知道哪些路径真正实现。

当前支持范围为：**reviewed、固定版本和 wheel SHA-256、明确选中工具、无凭据/环境引用的 PyPI stdio MCP**。其他 MCP 启动配方、CLI 与 DSH 插件激活仍返回明确的适配缺口。带环境变量、密钥或必填参数的计划先返回配置缺项，不复制已有秘密，不通过 Shell 绕过。

调用流程：

1. `search → inspect interfaces/materials → neighbors dependencies`：按需查看所选组件的真实接口和依赖。只搜索过不能宣称不存在可复用组件。
2. `med_cli {args:["metaharness","install",ENTRY_ID,"--dry-run","--json"]}`：先检查计划及 `adapter`。
3. 对支持的 MCP 去掉 `--dry-run`：原安装器内部采用 `--install-only`，准备隔离 Python 环境和配置，保留原生安装回执。此阶段不执行 MCP 业务查询；依赖安装仍可能运行原安装器规定的构建步骤。
4. 将真实返回的 `mcpBinding={entryId,operationId}` 原样放入 `spec.mcps`，并在 `spec.entries` 记录 Entry。
5. 生成器校验回执、配置、启动器、选择文件和 provider 回执摘要，生成 `creator-mcps.mjs`，在 **preset 的 Agent scope** 中调用当前原生 `dsh-mcp-client.apply()`，不向 Host 插入全局 MCP 行。工具命名遵守 alpha.2 的公开名称规范，具体映射加入 preset 提示词。
6. 当前原生客户端在 Agent 加载时完成初始化与工具发现；启动失败或没有注册预期工具时明确失败。未选中的同命名空间工具通过原生限制/执行 guard 阻止调用；运行时工具集合变化仍由原有冻结检查发现。
7. `run_task` 验证具体任务需要的业务行为。准备、初始化、看见工具、调用完成和业务正确性分别记录，均不等于医学有效性。

```json
{
  "name": "带已准备 MCP 的任务助手",
  "instructions": "使用实际挂载的工具；失败时报告原因。",
  "entries": [{"id": "<实际 MCP Entry id>"}],
  "mcps": [{"entryId": "<同一 Entry id>", "operationId": "<真实准备回执返回值>"}]
}
```

Skill 保留原有 `ecosystem-state/component-homes/<Entry-hash>/` 布局。Windows 的 MCP 环境使用 `%USERPROFILE%/.dsh-med-creator/c/<Creator-root-hash>/<Entry-hash>/` 短路径，带完整 Creator root 与 Entry 的归属标记；拒绝接管已有的无归属目录。真实复现证实 270 字符的 Python 启动路径会返回 `ENOENT`，250 字符可启动。此调整不修改旧 Skill 路径，也不迁移旧智能体。非 Windows 保留原布局。旧式 patch 只用于隔离准备与配置检查，再转换为当前原生 MCP 绑定。

准备时需要当前 Harness JavaScript CLI 入口做隔离配置校验。Desktop 中优先从 Host `process.argv` 解析；自定义运行方式可设置插件 `ecosystemDshEntry`。没有入口时在下载依赖前返回 `requires-configuration`，不偷偷选用系统里的另一版 DSH。Electron Host 通过轻量进程适配入口调用原 CLI，仅对原安装器重启当前 Harness 精确入口的子进程恢复 `ELECTRON_RUN_AS_NODE=1`；否则上游的 provider 环境过滤会让它误入 Desktop 启动流程。Python/组件进程仍使用原安装器的环境规则，DSH-Med 源码不变。

这些 Python 环境是**本机依赖**，不塞进 bundle；换机器需要重新准备。安装和任务启动前核对上述文件摘要，缺失或改变时停止。摘要覆盖启动/配置/选择/provider 回执，并未独立冻结所有 Python 传递依赖；回执明确记录这一边界。`mcps` 属于 RSI 的 tools 修改族，提示词-only 候选不能替换它。

## 更准确的执行观察

- 原生 `skill` 回执记录请求名称、返回名称和资源目录；只有名称匹配、资源位于本 bundle 安装目录的已准备 Skill 下，才标记 `skill-loaded` / `skillLoadVerified:true`。通用 `skill` 工具出现或任意一次调用成功不够。
- `web_fetch` 的 HTTP 200 验证码页面会标为 `challenge-page-suspected`。这是启发式观察，可能误报；其他页面仍为 `unassessed`，不会自动晋级为有效证据。
- MCP 诊断记录精确工具名、可见与调用状态，保持 `businessVerified:false`。业务正确性仍需独立验收。
- `med_cli ["--help"]`、`-h`、`--help-all` 可读取原生 CLI 帮助，不被前缀白名单误拒。

原安装已完成但绑定校验失败时，记录 `binding-failed`、原生回执和失败阶段，不伪造 binding，也不把它留成无法解释的 started 状态。Windows 回执原子替换遇到实际观察到的临时文件锁时有短暂有界重试，仅重试落盘，不重跑安装或付费业务。

费用声明、原生审批、保存确认、同批任务比较、模型参数冻结和未知结果不盲重试的原有约束继续生效。安装回执不授权收费业务调用。

## 验证及交付状态

- 全部 Creator 回归 **182 项通过**：新增源码字节导入、安装前语法拒绝、未分配空实验、独立任务路径、具体 Skill 证据、验证码观察、顶层帮助、MCP 回执/配置/选择/摘要、Agent 装配、冻结族、缺项与漂移拒绝等。
- 使用 **实际 alpha.2 `dsh-mcp-client`** 和真实本地 Node stdio 服务，完成初始化、工具发现、一次 fixture 工具调用及连接关闭，无警告。Host registry/lifecycle 使用测试适配层，服务不含医学业务，无模型或网络调用。
- 对真实历史 v2 事件做纯回放，新诊断正确识别 `tooluniverse-rare-disease-diagnosis` 的返回资源和两次验证码页面；未重跑病例、模型或外部查询。
- **真实目录组件准备通过**：复用未修改的 DSH-Med CLI，在短缓存中安装 `pypi:tooluniverse@1.5.1?entrypoint=tooluniverse`，保留固定 wheel 摘要及原生安装回执，生成并校验含 MCP 绑定的 bundle。最初的长路径启动错误、Electron 启动方式错误、合法多行 Python argv 被误拒均已实测定位和修复，失败记录保留。
- **真实已准备组件的协议验证通过**：使用最终生成的 `creator-mcps.mjs` 和实际 alpha.2 MCP 客户端，完成 ToolUniverse 初始化和工具发现，精确注册一个 `Orphanet_get_phenotypes` 工具。Host registry/lifecycle 仍为测试适配层；没有模型调用或 `tools/call`。ToolUniverse 自身输出高级工具搜索器不可用的回退提示，本次选中工具的发现正常。
- **尚未验证**：0.7.0 在 Desktop 的安装/原生 Agent scope 激活、实际 Orphanet 查询、跨机器重新准备、医学质量。上述协议测试不能替代这些检查。

证据位于研究工作区 `meta-harness/evidence/CREATOR-012/`。本次只更新独立源码并生成交付包；当前 Desktop 仍运行此前安装的版本，旧智能体不会自动迁移。
