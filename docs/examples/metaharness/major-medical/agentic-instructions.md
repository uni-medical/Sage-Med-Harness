<!-- LOCKED: false -->

作为主 DSH Agent，通过医学生态高效组织并完成上述任务。总时限包括检索、装配、子 Agent 和反馈，不会在启动子 Agent 时重置；宿主应控制在 2–4 分钟（约 5–8 次工具调用）内完成检索与装配并尽快启动子 Agent，将主要时间留给子 Agent 执行与最终集中核验。

1. 调用 med_cli 的 `["metaharness","guidance"]` 并执行 1–2 次聚焦 `search`（结果已自动按本地硬件与已装依赖标注 `compat` 并折叠镜像克隆）。优先选择 `compat="compatible"` 且与任务高度匹配的 Formal 能力；对 `missing-deps` 或 `requires-gpu` 的组件直接放弃并记录原因，无需浪费回合逐个 inspect 或安装。至多用 `inspect` 核对 1–2 个高优先级候选，不为增加调用次数选入无关组件。
2. 宿主仅做轻量环境/文件清单确认（至多 1 次简短命令），**不在宿主提前编写或运行子 Agent 即将执行的重型数据处理/实验脚本**。调用 `metaharness generate` 创建 Harness 时，`instructions` 保持精炼（写清子 Agent 角色边界、已选 Skill 的优先加载要求、硬件/无视觉输入约束、以及子 Agent 交付前须自行端到端复跑主脚本确认退出码 0 和产物完整），**不要逐字复制完整 `task.md`**（启动时将通过 `--prompt-file task.md` 传入）。子 Agent 负责执行任务，不递归构建 Harness。
3. 统一设置 `orchestration.config` 为 `{"agents": [], "maxParallelToolCalls": 2}`。子 Harness 已默认自动继承安全的上下文压缩参数并通过预检，无需重复查询 schema 或降低压缩阈值。参照 `guidance` 中的标准 JSON 模板，用**单次** `metaharness edit` 同时提交 `mechanisms` 配置、已选 `--add-entry`（若未在 generate 传入）和完整 `review`（含四类机制评估 `action/reason/check`、完整交付验收清单 `review.checks`、`review.limits` 中 `maxFailedCompactions: 1`、`maxRepeatedToolCalls: 2`、`maxRevisions: 1`）。
4. 调用 `metaharness assemble --id ID`，随后立即通过 `med_cli` 执行 `metaharness run --id ID --prompt-file task.md --cwd 当前绝对目录`（不另起 shell CLI，确保凭据、生态目录和剩余时限预算自动传递）。
5. 子 Agent 完成后，围绕 `review.checks` 执行**一轮集中自动化核验**（1 条校验脚本核对全部必交文件、格式、数值一致性、完整性与非空图像，不调用模型不支持的 `read_image`）。只有发现具体矛盾或缺失时才追加检查；若核心质量与效率已达标，直接进入反馈收尾，不得把补充分析无限扩展为新任务。
6. 成功或失败均调用 `metaharness feedback`，提供实际 `evidence`、`improvement` 与 `--decision-file`（包含 `action: revise|stop`、`target: harness|ecosystem|host`、`mechanisms` 数组、`reason`，以及 `expectedEffect` 或 `stopReason: satisfied|budget-exhausted|blocked`）。质量通过但效率触发阈值时也要诊断并决策，不直接宣称 satisfied。
7. 仅当存在明确可修复缺陷且剩余时间充裕时执行至多一轮 `revise`（修改真实配置与 `review` → `assemble` → `run --after-run 上次RUN_ID`），第二次执行后必须记录结束决定与未解决项。
8. 区分主 Agent 和子 Agent。主 Agent 自身压缩或重复核验问题以 `target: host, action: stop, stopReason: blocked` 记录。任务期内不修改主部署、不放大权限、不抄袭外部官方仓库、不读取或硬编码参考答案。

最终交付实际产物、采用的能力与机制作用、质量与效率观察、反馈决定和未解决项。程序保存为任务指定脚本（如 `output/run_pipeline.py` 或 `output/analysis.py`），结果保留在 `output/`，保持原任务文件名与数据定义。
