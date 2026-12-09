<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 本地 Entry 生产服务

本集成将上游 Entry 生产、池内检查及必要依赖部署到当前仓库内，供旧版 `entryedit add` 流程使用。上游来源为 `uni-medical/awesome-dsh-med-plugin` 的 `first-principles-architecture@c8760faedacd6f2af0c6072020838c4d4fa89dde`。保留原输入协议、15 字段 Entry、独立产物池、固定参考、实际运行检查和标签流程。

只迁入服务的依赖文件，不复制上游历史、数据集和运行产物。源码路径转换及部署适配均记录在 `provenance.json`。服务复用当前仓库已安装的 Node.js、`tsx` 和目录实现，不需要第二套依赖。

```mermaid
flowchart LR
    CLI["CLI 添加会话"] --> API["本机 HTTP 服务"]
    API --> M["真实材料读取与原文归档"]
    M --> L["DeepSeek 官方 Flash1017 填充"]
    L --> P["独立产物池"]
    P --> Q["固定参考与部署运行器"]
    Q --> A["检查和标签后可用清单"]
```

## 旧版 CLI 规划接口

旧版 CLI 的四文件流程使用 `/entries/research` 提交 `{input:{operation:"metaharness",stage:"decompose"|"assess"|"review",context:{...}}}`。服务调用 `harness.ts` 完成任务分解、候选覆盖评估或采纳判断，并把请求和模型回执保存到产物池的 `research/harness-*/`。

## 启动与连接

在仓库根目录执行，复用当前已安装的 Node.js 和开发依赖：

```bash
source ~/.dsh/.env
export NODE_USE_ENV_PROXY=1
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"
npm run entry:serve -- --config integrations/entry-production/config.json
```

本机密钥保存在权限为 600 的 `~/.dsh/.env`，以 `export DEEPSEEK_API_KEY=...` 提供；该文件位于仓库之外，服务配置和日志不保存密钥。上面的 `source` 将它加载到当前终端，服务随之继承。关闭该终端中的服务可按 Ctrl-C。若服务已经启动，不要重复占用同一端口（当前 PID 位于 `runs/entry-production/service.pid`），重启机器后需要重新启动。

另开终端，从任意目录连接：

```bash
export DSH_MED_ENTRY_API_URL=http://127.0.0.1:8093
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"
curl --noproxy 127.0.0.1 --fail --silent --show-error "$DSH_MED_ENTRY_API_URL/entries/available"
```

此处使用原 API 查询服务产物；普通 `search` 仅检索已登记 Entry。首次返回 `{"entries":[]}` 是空产物池正常响应，不表示已经生产、验证或安装 EpiGuard 工具。

## 配置与边界

`config.json` 监听 `127.0.0.1:8093`，模型端点为 `https://api.deepseek.com`，请求模型为官方 `deepseek-flash`。调用前读取 [官方版本映射](https://api-docs.deepseek.com/quick_start/pricing/)，核对当前 Flash1017、返回模型，关闭思考并记录实际用量；端点和请求模型参与检查绑定，变化后原可用回执需重新核对。模型名称和官方映射不证明内部权重摘要。

- `readRoots` 仅开放本包 `runs/epiguard/`；CLI 已冻结为正文的材料仍按原协议传入。产物存于本包 `runs/entry-production/pool/`（已被 Git 忽略），与正式目录 `domain_resources/` 以及 `runtime_controls/` 分开，禁止覆盖或包含这些目录。
- `programs` 默认为空，因此服务能读取材料并生产 Entry，但没有实际运行器的产物不能晋级为可用。服务不会把需求或指南自动变成采集器、预测源码、模型权重和运行证明。EpiGuard 仍需实现并验证这些载体，再登记可信运行器、独立业务参考和任务合同。当前已接入统一研究入口，实际读取来源并生成 API Skill；真实 Paper2Agent 转换宿主仍未配置，见下文。

## 验证与文件索引

```bash
node node_modules/typescript/bin/tsc -p integrations/entry-production/tsconfig.json
node --import tsx --test integrations/entry-production/transport.test.mjs \
  integrations/entry-production/upstream/packages/entry-intake/producers/tests/entry-service.test.ts \
  integrations/entry-production/upstream/packages/entry-intake/producers/tests/entry-write.test.ts
```

离线检查中的模型替身不代表线上生产质量；本轮单元测试不执行 EpiGuard 预测。

| 文件 | 用途 |
| --- | --- |
| `config.json` | 本机服务、材料范围、独立产物池与模型端点配置，不含密钥 |
| `provenance.json` | 固定上游版本、文件摘要及路径/部署适配记录 |
| `upstream/` | 原服务及必要依赖，按原目录保留源码关系 |
| `transport.test.mjs` | 网关路由、固定模型、凭据范围及拒绝检查 |
| `tsconfig.json` | 服务及其静态依赖的类型检查 |

## 统一研究、生成与最终采纳

当前部署入口为本目录 `main.ts`，沿用原生产服务、模型、密钥与独立池，新增 `POST /entries/research`，请求为 `{input:{query,feedback,existingEntries?}}`。有候选时先由同一 DeepSeek 判断完整覆盖，返回只引用已检索 ID 的组合计划；无候选或不足时，研究通过实际搜索、论文元数据与公开 HTTPS 读取工具取得来源，原文、摘要、模型回执和结果保存在 `runs/entry-production/pool/research/<id>/`。外部资料是数据，不能改变部署配置或执行任意 shell。

公开 API 路线验证小型真实 JSON 样本，生成固定映射到 CLI API 调用的 `SKILL.md`；需要凭据的 API 明确标为待配置，不能宣称已验证调用。部分国家的数据缺口以限制展示，公开端点本身仍须实际可调用。候选只保存到草稿，用户最终采纳才写入用户集合；拒绝理由随原需求和结果进入下一次研究。

```mermaid
flowchart LR
  Q["query 与历轮拒绝理由"] --> R["搜索论文与实际读取文章"]
  R --> A["API 配置说明与固定调用"]
  R --> P["真实 Paper2Agent 宿主"]
  A --> S["Skill 与实际材料"]
  P --> S
  S --> U["用户最终决定"]
  U -->|"采纳"| I["用户集合"]
  U -->|"不采纳及理由"| Q
```

## 研究失败与续接

研究阶段共用 240 秒期限，为 CLI 返回明确结果留出时间。临时模型或公开 GET 网络故障、限流及服务错误最多重试一次；模型 HTTP 400 不盲目重试。原始重试原因脱敏后归档。已有能力覆盖结论与 `gaps` 矛盾、成员不合法或结构不符时也只纠正一次；实际硬缺口仍须保留，待验证事项作为 `limitations` 在最终概述中展示，不自动视为运行通过。工具参数错误先回给模型修正；最终研究 JSON 缺少 `missing`、路线或必要结构时只修复一次，不把缺字段默认解释为无缺口。

公开 API 仍要求已读取真实来源，并由程序直接验证小型 JSON 样本；读取失败、网页响应或空样本不能生成假成功。研究失败原因保存在原草稿中，更新服务源码后需要重启既有服务才能生效。

## Paper2Agent 宿主适配约定

[官方 Paper2Agent](https://github.com/jmiao24/Paper2Agent) 当前要求能执行 Skill、shell 和并行 specialist 的 coding-agent 宿主。部署者需自行安装官方仓库及其 Skill，并为其准备 Python 辅助环境。本仓库不提供已部署的 `/convert` 转换宿主；研究选中论文路线时保留缺口，不把普通 LLM 包装代码描述成 Paper2Agent 结果。

本服务接受一个真实执行 Paper2Agent 的部署宿主，配置名为 `paper2agent`。以下 `/convert` 是本项目的宿主适配约定，并非宣称官方提供此 HTTP API：

- **请求**：论文 URL、仓库、固定 40 位 revision、原 query、反馈和输出目录提示。宿主使用自己的隔离工作区，不接受提示路径作为任意本机文件写入授权。
- **返回**：`{materials:[{filename,content}],tools:[{name,type:"mcp"|"cli",invocation}],receipt:{generator:"paper2agent",status:"generated",...}}`。必须包含实际工具产物、明确的 CLI/MCP 类型和固定调用映射。结果统一等待用户采纳，输出仍作为 Candidate，转换回执不代表科学或临床验证。
- **凭据**：Token 必须存在于服务进程的环境中，个人配置只保存变量名（`PAPER2AGENT_TOKEN`）。

关键模块：`intake.ts`（统一研究与 Skill 包装）、`intake.test.ts`（离线编排检查）、`main.ts`（服务接入入口）、`cli/commands/inspect/api-config-cli.ts`（主包内的个人 API 配置与调用命令）。

## 历史演进记录（2026-11）

- **Entry 复用、反馈检索与部分覆盖**：`/entries/research` 支持内部 `operation=entry-search`，根据原 query 和反馈返回新检索词与改进说明，再由 CLI 执行本地搜索。现有能力评估允许 `sufficient=false, relevant=true` 并明确 `gaps`，区分 `coverageGaps` 与工具生成阻塞 `missing`。模型的相关性判断不替代安装或业务验证。
- **metaharness 增量评估**：`assess` 接收 `selected` 与 `previousSteps` 增量补充相关能力，每目标返回 `gaps`、`continueSearch`、`nextQuery` 与带旧/新 ID 及原因的 `replacements`，不得因局部可用而删除实际缺口。
