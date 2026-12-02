# 同仓库生态发行

本插件迁入 DSH-Med 的 `integrations/shusheng-qingnang`。迁移基线是固定发布物 `0.10.0-alpha2.1.shusheng.35`，SHA-256 `ea76ed7a7675d253cf8b15710668a6ad13e545c3a2259955ac405a684bafa8d7`。本次以固定 `.58` 包（SHA-256 `33dd5acd026a0e22ef57928cde729a59ff3d7ef31315b909d2f5e7594a223087`）为三方合并基线，合入已与权威源码逐字节核对的 `.70` 包（212 文件，SHA-256 `d8cbb3ccc083a1ffbbe580b3c6eb645c06c34673aca2ffcf648ffbd057d33e2b`）。新本地候选为 `.70.ecosystem.1`，保留原 package/preset/API/存储身份和本仓 CLI、库存作用域、许可、星图关系与双语展示改动。它没有替换当前实际 Profile 与 live generation 指向的 `.66`；源码、固定候选包、已安装版本和运行验收分别记录。

合入的行为包括：原生菜单仅呈现已显式保存的医学版本；历史版本实时资格检查与用户直接保存；迟到保存回执隔离；优化设置的可选质量底线和可修改范围；本地查询 Worker、超时回收及畸形响应的可重试错误。生成源码的 inject/taskContext/tool-register 静态检查、当前对话关联、同实验配对与显式保存边界继续保留。独立目录和原生工具域约束不构成 OS/文件权限级实验隔离。

发行包包含构建后的原生 DSH-Med CLI、运行依赖、目录数据和插件 tgz。用户解压一次，安装插件并将 `catalogDir`/`ecosystemDir` 指向发行包内 `dsh-med`，无需另行 clone。源码开发则直接构建同一仓库根目录。插件 tgz 自身不嵌入完整 CLI、第三方 MCP/Python 环境、模型权重或凭据。

公开命令为 `sagemed-cli`，例如 `sagemed-cli search "rare disease"`。插件中的模型工具仍叫 `med_cli`；内部 `dist/dsh-med.js`、已有协议字段和历史记录身份继续兼容，不再新增另一套插件 CLI。

## 库存作用域

插件的 Candidate `user-inventory`、正式 `formal-inventory` 和 `edits.json` 均由当前 Profile 插件工作区明确派生。子 CLI 使用专属 env 副本，清除继承的同名大小写环境键再设置这三个路径；不修改 Host 的 `process.env`。内存内目录加载使用原生 API 的显式 `formalRoot`，不借用机器的全局 Formal 库存。路径检查拒绝 symlink/junction 祖先，生态准备也检查受管目录中的链接。

受管库存读取要求 CLI 明确声明 `inventoryScopeVersion=1`。旧构建缺少该标记时显示升级指引，在任何库存读取前停止；不能仅因 JavaScript 接受第三个参数就假设旧版本会执行隔离。

源码审计分数、目录中可检索、正式准入、实际安装、真实工具调用和医学质量是独立状态。论文方法与元数据不自动取得可安装的 Formal 资格。

## 数据与来源

`.35` 的随包目录和元数据保留原始快照与摘要；`data/meta.json.generatedAt` 为 `2026-11-16T16:11:47.257Z`，市场来源另有各自观察日期。生态迁移的关系图从同仓库真实标准关系重建为2692条（原图2019条），入口目录10425项保持；重建输入与脚本由根发行清单绑定。这不是最新上游事实的声明。迁移不运行上游组件或云服务，不伪造新的评分、stars、许可或运行通过。

## 开发测试

在本目录通过锁文件安装开发依赖后运行 `npm test`；打包使用 `npm pack --ignore-scripts`，核验使用 `npm run verify:package -- <tgz-path>`。`package.files` 是安装包允许列表，测试/临时文件/会话/凭据不进入 tgz。

普通测试只使用临时合成数据和确定性替身。原生发布源合同测试需要维护者显式提供 `DSH_MED_ALPHA2_REFERENCE_ROOT`（含 `manifest.json` 的只读 `0.2.2-alpha.2` 源提取）。未提供则逐项报告 skip；提供后文件缺失、摘要漂移或接口不符即失败，不能把 skip/doubles 写成真实 Host 通过。`semver` 从声明的开发依赖解析，不依赖全局 npm 安装位置。

## 许可

本集成插件的自有代码与文档为 MIT，署名 `Copyright (c) 2026 DSH-Med contributors`。仓库根仍为 CC0-1.0；这两个范围分别保留。DeepSeek 技能、Acorn、市场元数据及上游组件许可见 `NOTICE` 及原通知文件。合并仓库不改写第三方许可。
