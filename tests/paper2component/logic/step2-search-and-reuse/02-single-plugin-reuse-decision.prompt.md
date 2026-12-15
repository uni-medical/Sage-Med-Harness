<!-- LOCKED: false -->

# 2.4 单角色 Plugin 路径（`--role ROLE`）的候选复用裁决提示词段

当用户未开启 `--type auto`，而是走单角色 Plugin 生成路径（如 `create draft QUERY --from FILE --role permissions`，且未指定 `--new-plugin` 或首次显式导入 `--module`）时，程序先用 `checkExistingEntries` 查出同 `role`、同 `replaces` 且服务可用的正式 `dsh-plugin` 候选，再把下述复用裁决指令附加在 `paperPluginPrompt(...)` 末尾，由同一模型决定直接复用还是生成新插件。

- **源码位置**：[entry-add-paper.ts#L284-L309](../../../../cli/commands/create/entry-add-paper.ts#L284-L309)

---

## 1. 现行代码附加到 `paperPluginPrompt` 末尾的原文指令

```text
先审阅当前真实 Entry 候选：${JSON.stringify(candidates)}
仅当单个 Entry 能覆盖任务、输入输出、角色与预期行为且版本适用时，返回 {"reuseEntryId":"准确候选ID","reason":"覆盖与局限"}，无需重新生成。否则按前述格式生成插件。
```

- 若模型返回 `{"reuseEntryId": "...", "reason": "..."}`，程序核对 `reuseEntryId` 确属本次 `candidates` 且搜索快照未过期（`check.assertCurrent()`），随即调用 `automaticCompositionReport()` 生成引用该正式 Entry 的组合草稿，跳过新源码生成。

---

## 2. 重构版前置触发条件与分点提示词段

### 2.1 代码侧注入前置守卫（修复现行 3 处漏洞）

1. **非空候选守卫**：仅当 `!input.generatePlugin && !prior && candidates.length > 0` 时才拼接本段提示词（`candidates` 为空 `[]` 或已存在上一版待修源码 `prior` 时一律不注入，防止空数组干扰或 `create revise` 时丢失已有插件源码）。
2. **补齐候选可核对事实**：每个 `candidate` 除 `{id, name, description}` 外，一并传入 `version`（`source.revision`）、`harness`（`role` 与 `replaces`）以及 `capabilities`（最多前 4 项 `{task, inputs, outputs}`），让模型能真正核对版本与状态/接口契约。

### 2.2 重构版附加提示词段

```text
<existing_plugin_candidates>
${JSON.stringify(candidates)}
</existing_plugin_candidates>

## 复用优先裁决（生成新代码前先执行本检查）
- 1.1 候选核对范围：仅在上方 <existing_plugin_candidates> 列出的已登记正式插件中核对，严禁编造列表之外的 ID。
- 1.2 允许直接复用的充要条件：存在单个候选同时满足以下 4 条（仅仅角色相同或名称相似不足以复用）：
  1) 机制一致：监听的宿主挂载点/事件、跨步维护的状态及干预动作与本次需求一致；
  2) 接口匹配：capabilities 中的任务、输入输出结构能直接满足本次要求；
  3) 版本适用：version 与用户指定的版本或上游约束无冲突；
  4) 替换边界一致：harness.replaces 与本次声明完全一致。
- 1.3 二选一返回格式：
  - 满足 1.2 时：直接返回 {"reuseEntryId":"<列表中准确的 id>","reason":"说明该候选如何覆盖本次挂载点、状态、输入输出及存在的局限"}，无需生成新插件代码；
  - 无候选完全满足 1.2 时：不要返回 reuseEntryId，直接按前文格式生成 {"description":"...","plugin":"...","tests":"...","limitations":[...]}。
```
