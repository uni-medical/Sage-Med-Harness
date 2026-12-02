# 0.9.4-alpha2.1 — MCP 作用域与预检分类修复

修复已准备的 MCP 在 Agent Preset 内被误判为未提供工具的问题。旧生成器以 `tools.definitions()` 的全局视图检查局部注册，且试图用 `restrict()` 屏蔽本层注册；两者均不符合当前 alpha.2 的作用域语义。

- 新生成的 MCP 适配器在原生注册入口只接入明确选择的工具，并检查本次成功注册的集合。工具列表变更、重连仍由 DSH 原生 MCP client 管理，每次注册继续应用同一选择；原生作用域负责清理。没有新增 MCP 协议客户端或 CLI。
- 样例输入含当前校验器不支持的合法约束时，返回 `valid:null / not-validated`，总体 `sampleValidation:partial`。启动组合仍可通过，未完整校验的样例不宣称通过，不删除输入约束。缺失工具、错误 schema 和已验证的样例错误仍失败；输出样例在输入未完整校验时继续独立检查。
- 诊断提示要求检查连接、注册、配置及校验器限制的具体错误。不能从单个 MCP 启动失败推断整个 Host 不支持 MCP，也不能将未做对照的直连实现称为等价替代。
- 预检证据版本升至 3。原有 bundle 保持原始文件与回执；本次修复只进入新生成的 bundle。旧失败 MCP bundle 需要沿用原绑定 stage 新版本再安装，重新安装旧包不会更新其内嵌适配器。

验证：Creator 全套测试；实际安装的 alpha.2 Cordis/ToolsService/createScope/MCP client 配合本地 stdio fixture，验证选中工具、作用域隔离、列表更新、调用及退出清理；同一失败实验已准备的 ToolUniverse HPO 组件在实际原生作用域中完成初始化和工具列表注册。后者未执行业务查询，也没有模型或医学质量验证。实际 Desktop 新对话的端到端验证独立于这些测试。
