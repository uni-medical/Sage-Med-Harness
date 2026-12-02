# 医学创造 0.8.1-alpha2.1

0.8.1 对同一安装操作的恢复、重试和取消实行互斥，防止界面与模型同时修改回执。

组件准备通过原 DSH-Med CLI 在后台执行。工作台显示阶段、实际已用时间、日志、取消与恢复操作。当前对话可以继续，安装结果用 operationId 查询。

```json
{"args":["metaharness","install","mcp:mims-harvard/tooluniverse/get_hpo_id_by_phenotype","--json"]}
```

```json
{"job":{"action":"status","id":"返回的 operationId"}}
```

同一 med_cli 工具支持 job 的 list、status、recover、retry、cancel。args 与 job 分开发送。真实安装默认时限为 30 分钟，可用插件 config.ecosystemInstallTimeoutMs 配置到 60 分钟。检索、预检和 dry-run 默认 5 分钟。工具外层时限覆盖预检、安装及回执写入。

## 中断与恢复

recover 读取隔离 home 中的原生锁、进程和安装回执。存在运行进程或进程检查失败时暂停重试。已完成的安装经过原生 identity、来源、目标路径及文件校验后恢复 skillBinding/mcpBinding。未完成且进程已退出时返回 retryAllowed。retry 保留旧回执到 attempts，再由原安装器继续处理其环境与死锁。下载缓存由 pip 管理，各 Entry 的环境和工具选择保持独立。

取消使用当前 Host 持有的子进程对象，Windows 结束其进程树。Host 重启后的 pid 只用于诊断；后续通过 recover 核对进程和回执。取消或超时均保留未知结果，不能宣称已回滚。后台任务的生命周期独立于发起它的那次工具调用；Host 卸载时请求取消活动任务。

## 绑定与预检

准备完成后，卡片的“接入当前智能体”把已核验绑定填入当前创造对话。调度者以完整 spec 生成新版本并安装。安装 applied 后启动一个原生子 Agent 装配预设，在模型请求发出前停止，记录工具列表、声明的工具缺失与 schema 检查。该过程会启动配置中的 MCP 进程及工具发现。

medical_creator 的 preflight 动作还接受 samples[{name,args,output?}]，用当前 Harness 的 schema 实现检查代表性输入与可选对象输出，额外指出未声明的嵌套输入字段。样例检查不执行工具函数。实际路径、输出和业务服务仍通过 run_task 的真实回执核验。

## 当前对话

已安装版本显示“试用”“反馈与重试”“保存”。反馈关联原 runId，新版本用 sourceRunId 复用相同输入材料快照。新任务、任务复跑和正式同批对照均可在当前可见对话中进行。任务调用完成、Skill 按名加载、工具可用但尚未调用分别显示。保存继续由用户确认。

## 验证边界

测试记录位于研究工作区 evidence/CREATOR-013。回归覆盖后台任务、取消、原生回执恢复、重试、参数检查和模型 dispatch 前停止。协议测试使用当前 Desktop 的原生 MCP 客户端，模型、临床病例和业务查询需要独立的运行回执。
