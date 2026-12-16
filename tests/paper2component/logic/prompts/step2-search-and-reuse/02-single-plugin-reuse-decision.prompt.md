<!-- LOCKED: false -->

# 2-02　指定角色时判断插件复用

[步骤目录](./README.md) · [调用代码](../../../../../cli/commands/create/entry-add-paper.ts) · [终止点讨论](../../04-termination-points.md)

仅在单插件入口需要判断复用时追加到 [4-05](../step4-generate-and-precheck/05-dsh-plugin-generate-and-precheck.prompt.md)。命中则返回 reuseEntryId 和 reason，否则生成插件。

## 结构化提示词

### 结构化输入

```text
<existing_plugin_candidates>
${JSON.stringify(candidates)}
</existing_plugin_candidates>
```

### 任务、规则和输出

<!-- prompt -->
```text
## 复用优先裁决（生成新代码前先执行本检查）
这是 4-05 中的指定插件复用分支。逐项核对现有角色与请求。复用时将选中的标识交给 CLI 核验，缺少匹配项时继续执行 4-05 的新建规则。

- 1.1 候选核对范围：仅在上方 <existing_plugin_candidates> 列出的已登记正式插件中核对，严禁编造列表之外的 ID。
- 1.2 允许直接复用的充要条件：存在单个候选同时满足以下 4 条（仅仅角色相同或名称相似不足以复用）：
  1) 机制一致：监听的宿主挂载点/事件、跨步维护的状态及干预动作与本次需求一致；
  2) 接口匹配：capabilities 中的任务、输入输出结构能直接满足本次要求；
  3) 版本适用：候选所附来源能核实用户明确指定的版本或上游约束。sourceEntrySha256 只标识来源记录，不得把它当成版本号；
  4) 替换边界一致：harness.replaces 与本次声明完全一致。
- 1.3 二选一返回格式：
  - 满足 1.2 时：直接返回 {"reuseEntryId":"<列表中准确的 id>","reason":"说明该候选如何覆盖本次挂载点、状态、输入输出及存在的局限"}，无需生成新插件代码；
  - 无候选完全满足 1.2 时：不要返回 reuseEntryId，直接按前文格式生成 {"description":"...","plugin":"...","tests":"...","limitations":[...]}。
```
