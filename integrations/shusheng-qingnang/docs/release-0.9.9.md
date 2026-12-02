# 0.9.9-alpha2.1

适配 DSH-Med integrate `41779e159b0ed5419565d73ef9ea9cae749dd745` 的 Entry 新增协议。

- 组件入口仍为 `med_cli`，使用 `search`、`inspect`、`neighbors`、`metaharness edit` 和 `metaharness install`。旧 `entryedit`、`metaharness paper2plugin` 返回迁移说明，不伪造替代搜索结果。
- 普通 add 支持已配置的联网调研，可联合论文、固定提交的仓库和文档来源。论文文件先经原生 FS 读取并冻结；当前 Agent 提供代码/测试时不额外调用模型。
- 新增 `--draft`、`--accept DIGEST`、`--feedback` 的薄适配；直接复用 DSH-Med 的草稿解析、摘要和设置解析器。不是另一个 Entry 状态机或 Agent 运行器。
- 根据实际草稿分类续接副作用：论文反馈即使源于导入代码，也会调用单独配置的模型；已登记草稿续接可能重试安装检查。只有 history 明确只读。联网、模型和执行代码的批准分别发生在实际需要时；未知结果不自动重放。
- 保留原生 `status`、`ready`、`review` 和 `nextActions`。登记完成但检查失败不会显示为可用。组件准入与当前 Host 的 preset 激活、任务效果、用户保存分别判断。
- 当前 Desktop 仍精确使用 Harness alpha.2。原生生成插件准入的 rc.2 运行时是额外条件，不提前阻止免费导入或只需模型设置的生成。
- 所选 DSH-Med dist 还未编译升级时返回 `requires-cli-update`。安装这个插件归档不会修改其他仓库或自动更新活动任务使用的 CLI。

验证：适配器确定性测试、真实新版 CLI 的离线导入/历史/摘要与配置缺项检查。完整结果、独立复核与包哈希保存在 `meta-harness/evidence/ADAPTER-024/`。未调用外部研究/模型服务，未执行导入插件的准入代码，未在 Desktop 执行安装或宣称医学效果。
