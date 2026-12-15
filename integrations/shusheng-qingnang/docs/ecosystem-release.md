# 同仓库生态发行

独立安装包在 `runtime/dsh-med/` 下附带构建后的 CLI、离线目录和所需运行依赖。使用分开发行的插件与 CLI 时，请按[安装说明](install.md)指定同版 CLI 根目录。公开命令为 `sagemed-cli`，模型工具名为 `med_cli`。

## 库存作用域

插件的 Candidate `user-inventory`、正式 `formal-inventory` 和 `edits.json` 均由当前 Profile 插件工作区明确派生。子 CLI 使用专属 env 副本，清除继承的同名大小写环境键再设置这三个路径；不修改 Host 的 `process.env`。内存内目录加载使用原生 API 的显式 `formalRoot`，不借用机器的全局 Formal 库存。路径检查拒绝 symlink/junction 祖先，生态准备也检查受管目录中的链接。

受管库存读取要求 CLI 明确声明 `inventoryScopeVersion=1`。旧构建缺少该标记时显示升级指引，在任何库存读取前停止；不能仅因 JavaScript 接受第三个参数就假设旧版本会执行隔离。

源码审计分数、目录中可检索、正式准入、实际安装、真实工具调用和医学质量是独立状态。论文方法与元数据不自动取得可安装的 Formal 资格。

## 数据与来源

目录和市场快照各自记录生成时间、观察日期和来源。独立包省略构建机路径和历史命令输出，保留组件来源、安装状态、任务结果和公开副本的校验信息。历史安装记录不代表当前设备已经安装。

## 许可

本集成插件的自有代码与文档为 MIT，署名 `Copyright (c) 2026 DSH-Med contributors`。仓库根仍为 CC0-1.0；这两个范围分别保留。DeepSeek 技能、Acorn、市场元数据及上游组件许可见 `NOTICE` 及原通知文件。合并仓库不改写第三方许可。
