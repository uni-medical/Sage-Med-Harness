<!-- LOCKED: false -->

# 步骤 4：生成组件并逐项预检（`generation` & `outcomes`）

对应总流程文档 [README.md](../README.md#4-生成组件并逐项预检) 第 **④ 生成和预检** 步。

## 1. 本步代码执行链与提示词对照

在 `--type auto` 下，`researchAuto`（[entry-add-auto.ts](../../../../cli/commands/create/entry-add-auto.ts#L134-L172)）按 `dependencyOrder(routingPlan.items)` 拓扑顺序逐项处理：跳过 `skip`、保留 `reuse`、若必需依赖缺失则标 `blocked`，并对每个 `decision === "generate"` 的新建目标注入同批其他组件的职责边界说明（避免重复实现其他目标的工作），再按类型分派：

| 组件类型 / 阶段 | 执行性质 | 源码位置 | 对应提示词文件 |
|---|---|---|---|
| 4.1 **CLI**（自动路由 `item.binRef` 或显式 `--type cli`） | **程序确定性生成（无 LLM 调用）**：核对固定 40 位 commit 的打包清单命令声明与已读取的非空入口源码，构造结构化定位符 `github:<owner>/<repo>?[path=...&]bin=<bin>#<40位SHA>` 及 Candidate Entry 清单 | [entry-add-auto.ts](../../../../cli/commands/create/entry-add-auto.ts#L92-L104) · [entry-add-paper.ts](../../../../cli/commands/create/entry-add-paper.ts#L173-L211) | —（确定性构造，严禁拼任意 shell 命令） |
| 4.2 **MCP** | **仅复用（无新建提示词）**：提案阶段已限定 `type === "mcp"` 仅允许 `decision === "reuse"` | [routing.ts](../../../../cli/commands/create/paper2plugin/routing.ts#L358-L376) | — |
| 4.3 **Skill（自动路由 `--type auto`）阶段 A**：执行入口前置核查（`missingExecution`）与正/边界合成用例设计 | **LLM 提示词**（`structuredReply`，目标方案扩充为**最多 5 次请求**；不展示待生成步骤，若缺必需外部入口且 `bindings` 未覆盖，返回 `missingExecution` 并将本目标记为 `blocked`） | [route-skill.ts](../../../../cli/commands/create/paper2plugin/route-skill.ts#L82-L143) | [01-route-skill-preflight-and-probes.prompt.md](./01-route-skill-preflight-and-probes.prompt.md) |
| 4.4 **Skill（自动路由 `--type auto`）阶段 B**：按计划步骤与固定绑定生成结构化步骤，并由程序渲染 `SKILL.md` | **LLM 提示词**（`structuredReply`，目标方案外层扩充为**最多 5 次请求**，现行代码 3 次） + `renderSkill()` 确定性 frontmatter/工具表渲染 | [route-skill.ts](../../../../cli/commands/create/paper2plugin/route-skill.ts#L15-L52) · [route-skill.ts](../../../../cli/commands/create/paper2plugin/route-skill.ts#L161-L174) | [02-route-skill-generate.prompt.md](./02-route-skill-generate.prompt.md) |
| 4.5 **Skill（自动路由 `--type auto`）阶段 C**：双用例静态推演复核（`skillReview`） | **LLM 提示词**（`structuredReply`；只有能引用 `query` 或 `passages` 中 6~400 字连续原文的实质矛盾才可报 `defects` 触发阶段 B 重写，其余记入 `notes`） | [route-skill.ts](../../../../cli/commands/create/paper2plugin/route-skill.ts#L145-L159) · [route-skill.ts](../../../../cli/commands/create/paper2plugin/route-skill.ts#L175-L185) | [03-route-skill-static-review.prompt.md](./03-route-skill-static-review.prompt.md) |
| 4.6 **Skill（显式 `--type skill` 单组件路径）** | **LLM 提示词**（`maxTokens >= 32768`，目标方案扩充为**最多 5 次请求**，补齐修订继承 `priorSkillMd` 与多仓库固定版本注入，现行代码 3 次） | [entry-add-paper.ts](../../../../cli/commands/create/entry-add-paper.ts#L213-L264) | [04-explicit-skill-generate.prompt.md](./04-explicit-skill-generate.prompt.md) |
| 4.7 **DSH Plugin**（自动路由复合稿、单角色 `--role`、默认四角色机制）生成与本地单测预检 | **LLM 提示词**（`maxTokens >= 65536`，剥离无关 CLI 引导噪声；`fatal` 致命契约错误目标方案扩充为**最多 5 次请求**，非致命自测告警维持 1 次重试后允许带 `precheckWarning` 留待 `create build --repair`） + `precheckGeneratedPlugin()` 静态导入/宿主契约检查与隔离临时目录 `node --test tests.mjs` 执行（复合稿强制校验顶层 `positive` / `negative` 两个用例通过，且被下游 Skill 引用工具的插件在临时 Profile 实测观察真实工具名 `observeDraftTool`） | [index.ts](../../../../cli/commands/create/paper2plugin/index.ts#L209-L244) · [index.ts](../../../../cli/commands/create/paper2plugin/index.ts#L302-L328) · [entry-add-auto.ts](../../../../cli/commands/create/entry-add-auto.ts#L105-L116) · [entry-add-paper.ts](../../../../cli/commands/create/entry-add-paper.ts#L276-L336) · [entry-add-mechanisms.ts](../../../../cli/commands/create/entry-add-mechanisms.ts#L212-L256) | [05-dsh-plugin-generate-and-precheck.prompt.md](./05-dsh-plugin-generate-and-precheck.prompt.md) |
