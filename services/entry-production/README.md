<!-- LOCKED: false -->

# 05 本地 Entry 生产服务

将 08 的 Entry 生产、池内检查及必要依赖部署在 05 内，供现有 `dsh-med entryedit add` 使用。来源为 `uni-medical/awesome-dsh-med-plugin` 的 `first-principles-architecture@c8760faedacd6f2af0c6072020838c4d4fa89dde`。保留原输入协议、15 字段 Entry、独立产物池、固定参考、实际运行检查和标签流程。

只迁入服务的依赖文件，不复制 08 的历史、数据集和运行产物。源码路径转换及部署适配均记录在 `provenance.json`。05 已安装的 Node.js、tsx 和目录实现由服务共用，不需要第二套依赖。

```mermaid
flowchart LR
    CLI[dsh-med 添加会话] --> API[本机 HTTP 服务]
    API --> M[真实材料读取与原文归档]
    M --> L[DeepSeek 官方 Flash1017 填充]
    L --> P[独立产物池]
    P --> Q[固定参考与部署运行器]
    Q --> A[检查和标签后可用清单]
```


## metaharness 规划接口

日常 metaharness plan/build 复用本服务的模型和认证配置。现有 `/entries/research` 接收 `{input:{operation:"metaharness",stage:"decompose"|"assess"|"review",context:{...}}}`，由本地 harness.ts 的固定提示完成任务分解、候选覆盖评估或采纳判断。真实请求和模型回执保存到产物池 research/harness-*/，原 add 研究协议保持兼容。

更新后需重启本服务，CLI 继续使用现有 entry-service 配置，不新增密钥或命令行参数。服务只负责模型判断；CLI 调用原 add 事务完成实际登记、保留摘要校验并控制三轮上限。两者均不启动 dsh-harness 或执行病例预测。

## 启动与连接

在 05 的 `dsh-med-catalog-cli/` 根目录执行。当前 Node.js 已安装 CLI，`npm run entry:serve` 使用源码及已安装的开发依赖，不依赖 08 工作目录。

```bash
source ~/.dsh/.env
export NODE_USE_ENV_PROXY=1
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"
npm run entry:serve -- --config services/entry-production/config.json
```

本机密钥保存在权限为 600 的 `~/.dsh/.env`，以 `export DEEPSEEK_API_KEY=...` 提供；该文件位于仓库之外，服务配置和日志不保存密钥。上面的 source 将它加载到当前终端，服务随之继承。关闭该终端中的服务可按 Ctrl-C。若服务已经启动，不要重复占用同一端口；当前 PID 位于 `runs/entry-production/service.pid`，本次切换日志位于 `runs/entry-production/official-deepseek-20261111.log`，重启机器后需要重新启动。

另开终端，从任意目录连接：

```bash
export DSH_MED_ENTRY_API_URL=http://127.0.0.1:8093
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"
curl --noproxy 127.0.0.1 --fail --silent --show-error "$DSH_MED_ENTRY_API_URL/entries/available"
```

此处使用原 API 查询服务产物；普通 search 仅检索已登记 Entry。首次返回 `{"entries":[]}` 是空产物池正常响应，不表示已经生产、验证或安装 EpiGuard 工具。

## 配置与边界

`config.json` 监听 `127.0.0.1:8093`，模型端点为 `https://api.deepseek.com`，请求模型为官方 `deepseek-flash`。调用前读取[官方版本映射](https://api-docs.deepseek.com/quick_start/pricing/)，核对当前 Flash1017、返回模型，关闭思考并记录实际用量；端点和请求模型参与检查绑定，变化后原可用回执需重新核对。模型名称和官方映射不证明内部权重摘要。

2026-11-11 已切换官方 API 并重启服务。官方模型列表、一次 JSON 模型调用、本机服务健康检查和实际检索词改写请求均通过；未触发 Entry 添加或业务执行。

`readRoots` 仅开放本包 `runs/epiguard/`；CLI 已冻结为正文的材料仍按原协议传入。产物存于本包 `runs/entry-production/pool/`，与标准 `data/` 以及 04 Inventory 分开，禁止覆盖或包含这些目录。部署数据已被 Git 忽略。

`programs` 默认为空，因此服务能读取材料并生产 Entry，但没有实际运行器的产物不能晋级为可用。服务不会把需求或指南自动变成采集器、预测源码、模型权重和运行证明。EpiGuard 仍需实现并验证这些载体，再登记可信运行器、独立业务参考和任务合同。当前已接入统一研究入口，实际读取来源并生成 API Skill；真实 Paper2Agent 转换宿主仍未配置，见下文。

## 验证与文件索引

```bash
node node_modules/typescript/bin/tsc -p services/entry-production/tsconfig.json
node --import tsx --test services/entry-production/transport.test.mjs \
  services/entry-production/upstream/packages/entry-intake/producers/tests/entry-service.test.ts \
  services/entry-production/upstream/packages/entry-intake/producers/tests/entry-write.test.ts
```

2026-11-09：类型检查与 15 项离线检查通过；新网关模型列表查询和一次小规模真实模型请求通过；本机 HTTP 清单、无效请求拒绝及 CLI 产物池连接通过。离线检查中的模型替身不代表线上生产质量；本轮未执行 EpiGuard 预测。

| 文件 | 用途 |
|---|---|
| `config.json` | 本机服务、材料范围、独立产物池与模型端点配置，不含密钥 |
| `provenance.json` | 固定上游版本、文件摘要及路径/部署适配记录 |
| `upstream/` | 原服务及必要依赖，按原目录保留源码关系 |
| `transport.test.mjs` | 网关路由、固定模型、凭据范围及拒绝检查 |
| `tsconfig.json` | 服务及其静态依赖的类型检查 |

## 统一研究、生成与最终采纳

当前部署入口为本目录 `main.ts`，沿用原生产服务、模型、密钥与独立池，新增 `POST /entries/research`，请求为 `{input:{query,feedback,existingEntries?}}`。有候选时先由同一 DeepSeek 判断完整覆盖，返回只引用已检索 ID 的组合计划；无候选或不足时，研究通过实际搜索、论文元数据与公开 HTTPS 读取工具取得来源，原文、摘要、模型回执和结果保存在 `runs/entry-production/pool/research/<id>/`。外部资料是数据，不能改变部署配置或执行任意 shell。

公开 API 路线验证小型真实 JSON 样本，生成固定映射到 `dsh-med run api` 的 SKILL.md；需要凭据的 API 明确标为待配置，不能宣称已验证调用。部分国家的数据缺口以限制展示，公开端点本身仍须实际可调用。候选只保存到草稿，用户最终采纳才写入用户集合；拒绝理由随原需求和结果进入下一次研究。

```mermaid
flowchart LR
  Q[query 与历轮拒绝理由] --> R[搜索论文与实际读取文章]
  R --> A[API 配置说明与固定调用]
  R --> P[真实 Paper2Agent 宿主]
  A --> S[Skill 与实际材料]
  P --> S
  S --> U[用户最终决定]
  U -->|采纳| I[用户集合]
  U -->|不采纳及理由| Q
```

默认地址可写入个人配置，用户后续仅输入 query：

```bash
dsh-med entryedit api configure entry-service --base-url http://127.0.0.1:8093 --public
dsh-med entryedit add '完整需求'
```

## 研究失败与续接

研究阶段共用 240 秒期限，为 CLI 返回明确结果留出时间。临时模型或公开 GET 网络故障、限流及服务错误最多重试一次；模型 HTTP 400 不盲目重试。原始重试原因脱敏后归档。已有能力覆盖结论与 gaps 矛盾、成员不合法或结构不符时也只纠正一次；实际硬缺口仍须保留，待验证事项作为 limitations 在最终概述中展示，不自动视为运行通过。工具参数错误先回给模型修正；最终研究 JSON 缺少 missing、路线或必要结构时只修复一次，不把缺字段默认解释为无缺口。

公开 API 仍要求已读取真实来源，并由程序直接验证小型 JSON 样本；无需模型先重复读取完全相同端点。读取失败、网页响应或空样本不能生成假成功。生产、登记及未知提交结果不适用这些重试规则。

研究失败原因保存在原草稿，可用 `dsh-med entryedit add history ID` 查看、`dsh-med entryedit add --draft ID` 继续。独立 add 最终仍由用户确认；这些改进不自动登记候选、不授予 Formal 或业务验证状态。更新服务源码后需要重启既有服务才能生效。

## Paper2Agent 宿主适配约定

[官方 Paper2Agent](https://github.com/jmiao24/Paper2Agent) 当前要求能执行 Skill、shell 和并行 specialist 的 coding-agent 宿主。官方仓库已安装到 `/shenjianghan/Paper2Agent`，Skill 已安装到 `/shenjianghan/.codex/skills/paper2agent`；Python 辅助环境在前者的 `.venv`。安装校验记录在 `deployment/installation.json`。目前尚无已部署的 `/convert` 转换宿主；研究选中论文路线时保留缺口，不把普通 LLM 包装代码描述成 Paper2Agent 结果。

本服务接受一个真实执行 Paper2Agent 的部署宿主，配置名为 `paper2agent`。以下 `/convert` 是本项目的宿主适配约定，并非宣称官方提供此 HTTP API：

- 请求：论文 URL、仓库、固定 40 位 revision、原 query、反馈和输出目录提示。宿主使用自己的隔离工作区，不接受提示路径作为任意本机文件写入授权。
- 返回：`{materials:[{filename,content}],tools:[{name,type:"mcp"|"cli",invocation}],receipt:{generator:"paper2agent",status:"generated",...}}`。必须包含实际工具产物、明确的 CLI/MCP 类型和固定调用映射。结果包含包装 Skill Entry，MCP 工具另生成 MCP Entry；CLI 产物作为 Skill 固定调用材料。统一等待用户采纳；转换与验证记录由宿主保留，不能伪造成功。
- 通过 `dsh-med entryedit api configure paper2agent --base-url https://HOST --key-env PAPER2AGENT_TOKEN` 连接。Token 必须存在于服务进程的环境中，个人配置只保存变量名；主服务每次研究时重新读取配置。输出仍作为 Candidate，转换回执不代表科学或临床验证。

本轮新增文件：`intake.ts` 为统一研究和 Skill 包装，`intake.test.ts` 为离线编排检查，`main.ts` 为现有服务的接入入口；`src/cli/api-config-cli.ts` 是发布包内的个人 API 配置与调用命令。

2026-11-09 最终统一流程联调：真实研究已生成 `us-cn-cdc-weekly-cases-fetch` 候选并停在最终采纳提示；未添加用户 Entry，未执行预测。首次发现研究不收敛、工具阶段普通文本终答和全国汇总别名错误，增加显式 JSON 汇总、格式恢复、非空样本及 NNDSS 居民/Total 范围检查。

当前验证共 44 项相关检查通过（API 代理补查 1 项），构建及服务类型检查通过。新 API CLI 已实测从当前机器读取 5 条近期美国居民百日咳记录，最新样本 2026-W43、m1=122；证据位于 `runs/entry-production/live-api-sample.json`。Skill 候选仍未添加。API CLI 自动读取 HTTP(S)_PROXY，并让回环服务直连，避免用户补 Node 专属代理开关。宿主适配目前是同步协议，真实 Paper2Agent 部署和长任务续接仍需验收；不声称已在线执行论文转换。


## 2026-11-11 Entry 复用、反馈检索与部分覆盖

同一 `/entries/research` 入口新增内部 `operation=entry-search`，仅根据原 query 和反馈返回新检索词与改进说明；CLI 随后实际执行本地搜索。研究请求带 `searchQuery`，原始 query 继续保留。现有能力评估允许 `sufficient=false,relevant=true`，明确 gaps；单个成员复用，多成员组合。外部研究用 `coverageGaps` 表达允许保留的覆盖缺口，`missing` 只记录工具生成阻塞。API 回执保留结构化 `apiOperation`，供登记时按真实调用去重。模型的相关性判断不替代安装或业务验证。


## 2026-11-11 metaharness 增量评估

assess 接收当前 selected 与 previousSteps，增量补充相关能力。每目标返回 gaps、continueSearch 和 nextQuery；replacements 需明确旧/新 ID 与原因。保留缺口可以结束补充；不得因局部可用而删除实际缺口。plan 的本轮检索词也通过现有 entry-search 操作生成，内部传给 add 复用，不增加 HTTP 服务或用户参数。
