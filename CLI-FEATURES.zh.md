# sagemed-cli 参数参考

日常使用先读 [CLI 使用指南](CLI.zh.md)。本页按命令列出参数、材料读取方式与维护入口；手工装配和兼容流程见 [CLI 操作参考](docs/cli-reference.zh.md)。

自然语言任务入口及 npm 版本兼容见 [Meta Harness 指南](README.metaharness.zh.md#开始使用)。

## 完整参数

对应 `sagemed-cli --help-all`。包含日常工具的公开参数、维护开发入口，以及 run、check 两类高级功能。保留但隐藏的 metaharness 旧命令与参数不在本页展开。`catalog` 和 `forge` 是独立维护开发入口，只在完整帮助中列出，不放进 metaharness edit。

编号 1–5 与日常功能一一对应；6–7 为高级功能，8–9 为维护开发入口。

### 参数怎么读

- `QUERY`、`ID`、`NAME`、`FILE`、`DIR`、`STATE` 是需要替换的值；不是新命令。
- 表格分“位置参数”“带值参数”“开关”。开关不接值；其他选项后面必须跟值。
- “完整参数”不是“每次全填”。必填、互斥和成组要求见对应说明。
- `--json` **不是全局参数**。各子命令的结构化输出和选项见相应帮助。search 和 create 的脚本调用直接输出 JSON。
- 根 `--help`/`-h` 展示日常概览，根 `--help-all` 展示完整索引；子命令帮助按各入口实现处理。`create --help` 展示草稿、审阅、验收、修复和安装参数。

### search：类型、来源和匹配集合上限

Entry 部分只搜索本地已登记且 trust=formal 的条目，Candidate 不进入普通检索。通过测试、未隔离的论文插件作为独立结果返回。日常用法：

```bash
sagemed-cli search "需求"
```

| 参数 | 作用 | 取值与默认 |
|---|---|---|
| `--type TYPE` | 能力类型 | skill/cli/mcp/dsh-plugin，可逗号分隔；同时过滤论文插件 |
| `--source SOURCE` | Entry 来源 | native/added；指定时只检索对应 Entry，省略时也搜索论文插件 |
| `--limit N` | 每类结果的最高数量 | 1–50，默认50，分别作用于 Entry 和论文插件 |

native 是原有目录，added 是后续已登记的新增或补录。add 生成的候选经用户确认登记后进入 added，但须晋级 Formal 才参与 search；来源 added 与信任状态是两个独立维度。

例如 limit 10 表示只保留相关度最高的 10 个 Entry；不足 10 个时全部返回。输出、查询记录和后续装配使用同一个受限集合。

搜索从前 5 个直接命中项出发，复用 neighbors 的输入输出匹配与同任务替代匹配，只扩展一层。关联候选仍须满足 Formal、搜索可见性、type 和 source 筛选；按种子相关度及关联数量降权后，与直接结果合并排序，再统一应用 limit。仅有 string、file 等通用数据类型相同不足以补充候选；精确 Entry/能力 ID 查询保持精确匹配。

结果的 `match.neighbors` 说明来自哪个 Entry、关系类型和匹配依据。它表示目录能力上的关联，不表示接口已联调或业务已验证。关联项一并保存到当前 queryId，供 metaharness 使用；create 和 metaharness plan 共用这套搜索逻辑。

```bash
sagemed-cli search "PubMed 文献检索" --type mcp --limit 10
sagemed-cli search "周病例采集" --source added
```

终端显示可读结果。程序调用返回 `queryId`、`total`、`entries`，绑定同一候选集合，供 metaharness build 使用。

`sagemed-cli search export` 将全部已登记 Entry 导出到包内 `runs/search/all-entries/`，包含 Candidate 和搜索排除状态，不受普通检索的 Formal 范围或数量上限影响。

### neighbors：查看关系

```bash
sagemed-cli neighbors '<Entry ID>'
sagemed-cli neighbors '<Entry ID>' --mode producers --limit 10
sagemed-cli neighbors '<Entry ID>' --depth 2
```

| mode | 作用 |
|---|---|
| dependencies | 依赖与资源要求；默认模式 |
| producers | 能提供当前 Entry 输入的上游候选 |
| consumers | 能使用当前 Entry 输出的下游候选 |
| alternatives | 任务相同的替代候选 |
| complements | 上游与下游候选的合集 |
| relations | 已有关系、来源及配套概览 |

公开参数只保留三个：

| 参数 | 作用与范围 |
|---|---|
| `--mode MODE` | 关系类型；默认 dependencies |
| `--depth N` | 依赖展开层数；1–3，默认 1，仅 dependencies 可用 |
| `--limit N` | 本次结果数量上限；1–50，默认 50 |

limit 限制本次返回的结果总数，不是每页条数。程序自动处理内部分页和分片，每条返回记录保持完整。relations 返回固定概览，不接 depth/limit。

输入输出匹配和任务相同只提供候选关系，具体接口与运行资格须在装配时核对。普通帮助、完整帮助和本页均只展示以上三个参数。

### create 与 metaharness edit：添加、编辑与 API 配置

日常保留四个作用不同的命令：

| 命令 | 用途 | 参数 |
|---|---|---|
| `create draft "需求"` | 检索、组合或调研组件，也可由文档或开放全文起草 | `review` 审阅，`build --accept DIGEST` 采纳，`revise --feedback TEXT` 修改 |
| `metaharness edit update ID` | 查看或修改展示字段 | 无参数查看当前值；修改用 `--name TEXT`、`--description TEXT`、`--tags A,B` |
| `metaharness edit exclude ID` | 取消参与搜索 | 无 |
| `metaharness edit restore ID` | 恢复参与搜索 | 无 |

update 只带 ID 时只读显示与搜索一致的当前 name、description、tags，包括已生效的本地修改。指定字段的 update，以及 exclude/restore 直接生效，系统自动记录操作与变更字段。update 只影响名称、描述和标签；`--tags ""` 清空标签。修改保存在本地编辑策略中，来源和审核资格保持。

`create history [ID]` 只读查看会话：不带 ID 列表，带 ID 显示已保存的各轮概述、候选、反馈及当前状态，并给出继续命令。拒绝或失败后的重试与上一轮关联。

`create draft --draft ID` 续接会话，`--interactive` 开启终端交互。脚本按草稿的 `nextActions` 继续。 `completed` 表示登记或复用，`ready` 与验收记录反映是否通过。论文路线从检索、导入到五轮修复由同一个入口完成。 [create 参数](docs/cli-reference.zh.md#create-从需求或论文创造组件)

```bash
sagemed-cli create draft "需求"
sagemed-cli create history
sagemed-cli create history '<会话ID>'
sagemed-cli create review --draft '<会话ID>'
sagemed-cli metaharness edit update '<Entry ID>'
sagemed-cli metaharness edit update '<Entry ID>' --description '补充用途说明'
sagemed-cli metaharness edit exclude '<Entry ID>'
sagemed-cli metaharness edit restore '<Entry ID>'
```

API 配置属于独立子组，完整帮助中列出：

| 命令 | 参数 | 作用 |
|---|---|---|
| `metaharness edit api configure NAME` | `--base-url URL`；`--key-env ENV` 或 `--public` 二选一 | 保存地址和认证方式 |
| `metaharness edit api remove NAME` | 无 | 删除配置 |

base-url 是服务地址，key-env 是提供密钥的环境变量名；公开接口使用 public。配置文件不保存密钥。

```bash
sagemed-cli metaharness edit api configure entry-service --base-url http://127.0.0.1:8093 --public
```

终端显示操作结果，程序调用自动返回结构化编辑结果；API 配置操作返回确认文字。`metaharness edit --help` 展示日常操作，`metaharness edit --help-all` 包含会话恢复与 API 配置。

### metaharness：单声明参数

下表均接在 `sagemed-cli` 后。完整可执行示例见[从零指南](README.metaharness.zh.md)。

| 命令 | 参数 |
|---|---|
| `metaharness setup` | 必需 `--runtime DIR --home DIR --profile NAME --base-url URL --model ID --key-env ENV`。可选 `--max-tokens N`，默认 32768，及 `--timeout-ms N`，默认 2400000，0 表示关闭对应主动时限 |
| `metaharness guidance` | 无参数，返回操作与机制设计指引 |
| `metaharness generate` | 必需 `--id ID --query TEXT`。可重复 `--entry ID`、`--gap TEXT`。可选 `--instructions-file FILE`、`--base-profile sdk` 或 `sdk-minimal` |
| `metaharness list` | 可选 `--json` |
| `metaharness show` | 必需 `--id ID`。可选 `--section mechanisms\|review\|task\|environment`、`--json` |
| `metaharness edit --id ID` | 必需 `--revision N --reason TEXT`。`--patch FILE` 和 `--patch-json JSON` 二选一，可搭配重复的 `--add-entry ID`、`--remove-entry ID` |
| `metaharness assemble` | 必需 `--id ID` |
| `metaharness run` | 必需 `--id ID`。可选 `--prompt-file FILE --cwd DIR --after-run RUN_ID` |
| `metaharness agent` | 必需 `--prompt-file FILE`。可选 `--cwd DIR` |
| `metaharness feedback` | 必需 `--id ID --run-id RUN --outcome pass\|fail\|partial --evidence TEXT --improvement TEXT`。闭环需 `--decision-file FILE`，还支持重复的 `--gap TEXT`、`--failed-entry ID` |

`generate` 不自动选择组件或发起规划模型。新声明 review 为空，run 前必须补齐。任务、机制、组件及声明内的部署设置变更会使旧 review 失效，可在同一 edit 提交完整新评估。setup 修改外部模型配置后至少需要重新 assemble，并重新判断原评估是否仍适用。

决策文件的 `action` 是 revise 或 stop，`target` 是 harness、ecosystem 或 host。revise 需要 reason 和 expectedEffect。stop 需要 reason 和 stopReason，后者为 satisfied、budget-exhausted 或 blocked。还必须提供 mechanisms 数组。host 问题使用 stop/blocked，子 Harness 修订无法改变主会话。

### metaharness plan/build：兼容四文件参数

| 命令 | 位置参数 | 唯一公开的带值参数 |
|---|---|---|
| `metaharness build` | 一个或多个 SEARCH_ID | `--out DIR` |
| `metaharness plan` | 一个任务文本 | `--out DIR` |

省略 out 时使用 `./metaharnesses/<自动生成的ID>/`；out 指目录，产物仅为其中的 `profile.json`、`install.json`、`install.prompt.md` 与 `load.prompt.md`。plan 内部生成多个 query，缺少 Entry 时自动调用 metaharness edit 并由 AI 决定采纳，最多三轮，再用更新后的 search ID 复用 build 组装。两条命令均不承担安装与执行；三轮规则见第一部分，不增加 CLI 参数。

profile.json 保留构建快照；安装、加载和业务运行记录保存在宿主管理的位置。profile.task 是能力集合的构建背景，加载后可以继续处理不同任务。存在可安装集合即为 planned，可直接装载，无需额外开关；任务缺口保留在 gaps，装载回执保留 partial 和原缺口，不表示全部能力已满足。没有可交付安装集合才为 blocked。

旧命令、旧参数和安装能力保留兼容，但不在帮助或文档展开。终端显示结果概述和路径，程序调用自动返回同一份 Profile JSON，其中 entryIds 是直接可用的 ID 集合。退出码 0 表示已交付可安装集合，2 表示没有可交付安装集合；参数和目录冲突等错误返回 1。运行准备情况单列为 executionGaps，规划成功不表示任务已执行。

### inspect：详情、材料与证据

inspect 用于读取一个 Entry 的详细信息，帮助判断它能做什么、怎样接入、依据来自哪里。它不安装工具、不执行业务任务，也不修改 Entry。查看依赖和配套候选使用 neighbors；修改名称、描述和标签使用 metaharness edit update。

以下 `<Entry ID>` 使用 search 返回的真实 Entry ID，不能用 search 的 `queryId` 代替；后者用于 metaharness build。

#### 五种查看方式总览

inspect 没有独立子指令，通过参数提供以下五种查看方式。下表按用途分组，其中“编辑记录”使用的是 `--section edits`。

| 类别 | 指令 | 用途 |
|---|---|---|
| 1. 查看详情 | `sagemed-cli inspect ID [--section SECTION]` | 查看概览、能力、接口、接口来源、材料索引或安装与支持信息 |
| 2. 读取材料 | `sagemed-cli inspect ID --material MATERIAL_ID` | 读取已登记材料的原文片段 |
| 3. 查看编辑记录 | `sagemed-cli inspect [ID] --section edits` | 查看单项或全部本地编辑策略、搜索排除状态与操作记录 |
| 4. 查看 API 配置 | `sagemed-cli inspect --api [NAME]` | 查看本机保存的全部或指定 API 配置 |
| 5. 查看证据 | `sagemed-cli inspect --evidence EVIDENCE_ID` 或 `sagemed-cli inspect --evidence FROM_ID TO_ID` | 核对已有证据，或两个 Entry/能力之间的组合证据 |

`--section` 共七个取值：`overview`、`capabilities`、`interfaces`、`interface-sources`、`materials`、`configuration`、`edits`。其中 materials 列出材料索引，`--material` 才读取正文；configuration 查看 Entry 的安装与支持记录，`--api` 查看本机 API 配置。api、material、evidence 都不是 section。

不带参数运行 `sagemed-cli inspect` 查看帮助；带 Entry ID 且不指定 section 时默认查看 overview。以下按使用场景展开说明。

#### 4.1 查看概览、能力与接口

```bash
# 不带参数：列出所有支持的 section、用途和用法
sagemed-cli inspect

# 默认概览，与 --section overview 相同
sagemed-cli inspect '<Entry ID>'

# 分别查看能力、接口，以及接口依据的来源快照
sagemed-cli inspect '<Entry ID>' --section capabilities
sagemed-cli inspect '<Entry ID>' --section interfaces
sagemed-cli inspect '<Entry ID>' --section interface-sources
```

不带参数的 `sagemed-cli inspect` 与 `sagemed-cli inspect --help` 显示相同帮助，无需先提供 Entry ID。列表表示 CLI 支持的查看类型；某个 Entry 是否有对应资料，以实际查询结果为准。

`--section` 每次选择一种内容：

| section | 回答的问题 | 返回内容 |
|---|---|---|
| `overview`（默认） | 这个 Entry 是什么？ | 当前目录中的 Entry 记录，包括名称、描述、类型、来源和已登记的能力等 |
| `capabilities` | 它声明具备哪些能力？ | 与该 Entry 对应的标准化能力记录；不表示运行参数已经绑定 |
| `interfaces` | 输入、输出如何对接？ | 已收录的静态接口定义，包括输入、输出及相应证据引用 |
| `interface-sources` | 接口定义从哪里来？ | 上述接口引用的来源快照，便于核对原始依据 |
| `materials` | 有哪些原文可以读？ | 材料索引及材料 ID；读取正文需另用 `--material` |
| `configuration` | 目录记录了哪些安装与支持信息？ | `entryId`、`install`、`support` 和 `runtimeVerified`；未知信息可以为 null |
| `edits` | 本地对它做过哪些修改？ | 生效的本地编辑策略、搜索排除状态与操作历史 |

没有收录接口时，interfaces 或 interface-sources 可返回空集合及 `availability=unavailable`。这表示目录缺少该资料，不能据此断言工具没有接口。概览、能力和接口均是目录记录，不是现场调用结果。

#### 4.2 先列材料，再读取原文

```bash
# 第一步：获取该 Entry 可读的材料 ID
sagemed-cli inspect '<Entry ID>' --section materials

# 第二步：将上一步的材料 ID 填入，读取前 4000 个字符
sagemed-cli inspect '<Entry ID>' --material '<材料 ID>' --start 0 --length 4000
```

材料 ID 必须属于当前 Entry，不能填写任意文件路径或其他 Entry 的材料 ID。原文结果包含材料信息、起始位置、实际长度、正文 `content`、摘录摘要 `excerptSha256` 和截取状态 `truncated`。

| 参数 | 含义 | 默认与范围 |
|---|---|---|
| `--material MATERIAL_ID` | 选择要读的材料 | 使用 materials 返回的 ID |
| `--start N` | 从正文的第几个字符开始 | 默认 0；非负整数 |
| `--length N` | 本次请求读取的字符数 | 默认 4000；1–16000 |
| `--query TASK` | 提供查看材料时的任务上下文 | 可省略；与 task-spec 二选一 |

字符位置按 Unicode 码点计算，不是字节或行号。需要继续读正文时，使用上次结果的 `start + length` 作为下一次 start；到末尾时实际长度可能小于请求值。`truncated` 还可能来自已收录材料本身的截断，不保证继续读取就能获得完整原文。

`--material` 与 `--section` 不能同用；`--start`、`--length` 只能随 material 使用。若列材料时使用了 query 或 task-spec，读取时保留相同上下文。

#### 4.3 区分 Entry 配置要求与本机 API 配置

```bash
# 查看这个 Entry 在目录中的安装与支持信息
sagemed-cli inspect '<Entry ID>' --section configuration

# 查看本机保存的全部 API 配置，或指定配置
sagemed-cli inspect --api
sagemed-cli inspect --api '<配置名>'

# 需要结构化 API 配置状态时
sagemed-cli inspect --api '<配置名>' --json
```

configuration 读取 Entry 的 `install` 与 `support` 记录，不探测本机安装是否成功，也不向业务 API 发请求。没有记录不代表无需配置。

`--api` 读取本机 CLI 保存的配置；这里的配置名是 `metaharness edit api configure NAME` 中的 NAME，不是 Entry ID。JSON 返回地址 `baseUrl`、密钥环境变量名 `keyEnv` 和配置状态 `ready`，不返回密钥值。ready 只表示公开接口无需密钥，或当前进程能读到对应环境变量；不验证地址连通性、密钥有效性、额度或权限。

需要新增或修改 API 配置时使用 `metaharness edit api configure`。`inspect --api` 只负责查看。

#### 4.4 查看本地修改与搜索排除记录

```bash
# 查看单个 Entry 的编辑记录
sagemed-cli inspect '<Entry ID>' --section edits

# 不带 Entry ID，查看全部本地编辑策略
sagemed-cli inspect --section edits
```

单项结果包括 `entryId`、`searchExcluded`、当前生效的 `edit` 和该 Entry 的 `history`。它适合排查名称或标签为何变化、某项是否被本地策略排除；不是安装日志，也不是 add 的研究对话。查看 add 对话使用 `sagemed-cli create history '<会话 ID>'`。

edits 不接受普通详情的分页、任务上下文或材料参数。

#### 4.5 核对关系证据

```bash
# 使用已有的证据 ID
sagemed-cli inspect --evidence '<证据 ID>'

# 或检查两个 Entry/能力之间的组合证据
sagemed-cli inspect --evidence '<Entry 或能力 ID A>' '<Entry 或能力 ID B>'

# 将证据结果输出为 JSON
sagemed-cli inspect --evidence '<证据 ID>' --json
```

证据结果用于核对已有关系、依赖或绑定的来源引用、生成理由和本地完整性检查。一个参数时是证据 ID，两个参数时是两个对象 ID；应使用实际返回的 ID，不自行编造。完整性检查通过不等于两个工具已经成功联调，也不代表科学效果已验证；检查未通过时退出码为 2。

`--evidence` 后只接受上述 ID 和可选 `--json`，不能混入 section、material 或分页参数。

#### 4.6 输出格式、分页与少用参数

普通概览、能力、接口、材料、configuration 和 edits 当前直接输出 JSON，不需要添加 `--json`。api 与 evidence 默认显示文字，添加 `--json` 才返回结构化结果。

普通详情与材料读取的 JSON 使用分页包装：

| 字段 | 如何理解 |
|---|---|
| `items` | 本次返回的记录；`kind=record` 时内容在 `value` 中 |
| `total` | 当前查看范围的记录总数，不是全部目录 Entry 数量 |
| `next` | 为 null 表示本次查看已读完；否则是继续读取所需的完整游标 |
| `snapshotId` | 当前内容快照，用于检查续读时是否仍为同一份内容 |
| `context` | 本次 section、材料上下文及资料可用状态等 |
| `executable`、`runtimeVerified` | 本只读动作均为 false，不表示工具不可用，只表示没有在这里执行验证 |

configuration、edits、api 和 evidence 使用各自的结果结构，不使用上述普通分页包装。

多数日常查看可省略以下参数；资料较长或程序需要完整读取时再使用：

| 参数 | 作用 | 默认与限制 |
|---|---|---|
| `--limit N` | 每页最多返回多少条记录 | 1–100，默认 10；不同于 search 的匹配集合上限 |
| `--max-bytes N` | 每页 JSON 响应的字节预算 | 2048–32768，默认 8192 |
| `--next JSON` | 继续读取同一查看结果 | 原样传入上一页完整的 next 对象；同时保留 Entry ID、section 或 material、任务上下文等条件 |
| `--query TASK` | 提供任务文本上下文 | 不启动 plan 或执行任务；与 task-spec 互斥 |
| `--task-spec FILE` | 从 JSON 文件读取结构化任务上下文 | 使用现有 DirectoryTaskSpec 格式，包含 schemaVersion、question、goals、availableInputs 等字段；不是任意任务文件 |
| `--material-manifest FILE`、`--material-root DIR` | 使用自带的材料清单及根目录 | 成对使用，仍需通过材料绑定、路径和快照检查 |

若一条记录也超过字节预算，items 可能返回 `kind=json-fragment`：这是 JSON 记录的片段，不是完整记录。程序应按 next 继续读取并重组，不能把单个片段当作全部内容。提高 max-bytes 可以减少分片，但不保证所有记录都能一页装下。

材料的 `start/length` 选择“读正文的哪一段”；分页的 `next` 用于“取完这次响应”。两者不是同一种续读。快照变化导致游标失效时，应从不带 next 的请求重新开始。

configuration 不分页，edits、api、evidence 也不使用这组分页参数。详细帮助可运行 `sagemed-cli inspect --help`。

### 6. run：高级执行与运行记录

| 命令 | 位置参数 | 带值参数 | 开关 |
|---|---|---|---|
| `run api` | 一个配置 NAME | **`--path PATH`**；可选 `--method GET/POST`、`--query JSON`、`--input FILE` | `--json` |
| `run tool` | 无 | **`--installed-manifest FILE`、`--entry ID`、`--args FILE`、`--workdir DIR`、`--runtime-root DIR`**；可选 `--harness FILE`、`--dsh-node-modules DIR`、`--pass-env NAME,NAME`、`--timeout-ms N`、`--out FILE` | `--json` |
| `run` | 任务文本，或 `--contract FILE` | `--mode MODE`、`--limit N`、`--harness FILE`、`--dsh-profile NAME`、`--dsh-home DIR`、`--evidence-report FILE`、`--evidence-manifest FILE`、`--artifact-root DIR`、`--seed FILE`、`--trajectory-out FILE`、`--out FILE` | `--install`、`--execute`、`--json` |
| `run context` | 一个 STATE 文件 | `--out DIR`、`--artifact ID`、`--field KEY`、`--pointer JSON_POINTER`、`--assessment FILE`、`--sha256 HASH` | `--json` |
| `run result` | 一个 STATE 文件 | `--assessment FILE`、`--sha256 HASH`、`--delivery FILE`、`--delivery-sha256 HASH` | `--json` |
| `run assessment` | 一个 STATE 文件 | `--assessment FILE`、`--sha256 HASH`、`--input FILE`、`--out DIR` | `--template`、`--json` |
| `run trajectory analyze` | 无 | **`--trace FILE`、`--out DIR`**；可选 `--prior FILE`、`--model NAME` | `--json` |

关键约束：

- API path 相对已配置服务；method 默认 GET，query 是 JSON 对象。只有 POST 使用 input 请求正文；API 调用本来就输出 JSON。
- tool 的 args 是真实接口参数 JSON；workdir 使用新空目录。timeout-ms 默认 120000，范围 1–2147483647；pass-env 只传环境变量名。
- 普通 run 的 MODE 为 all/native/ecosystem/hybrid/tooluniverse，默认 all；limit 为 1–20，默认 5。任务文本与 contract 互斥。
- 真正执行必须有 execute、install、contract、dsh-profile、evidence-report、evidence-manifest、artifact-root；使用已装配 Harness 时明确复用其 home/profile。home、profile、seed 和证据输出只用于实际执行。缺实际环境和合同不能声称已执行。
- context 的 artifact 与 field 互斥；pointer 依赖其中一种；导出 out 与字段/制品查找分开。assessment/sha256 必须成对。
- result 的 assessment/sha256、delivery/delivery-sha256 分别成对。
- assessment 的 template、读取 assessment+sha256、写入 input+out 三种模式互斥。
- trajectory 的 trace 可重复，接受 1–20 份轨迹；out 必须是新目录。

### 7. check：高级程序与证据检查

| 命令 | 带值参数 | 开关 |
|---|---|---|
| `check` | `--scope workflow`（默认）；**`--contract FILE`、`--report FILE`、`--manifest FILE`、`--artifact-root DIR`** | `--json` |
| `check --scope evidence` | 同样必须提供 contract/report/manifest/artifact-root 四项 | `--json` |
| `check catalog validate` | 无 | `--json` |

check 是程序/证据检查；科学评价、真实业务结果和执行状态分别记录。目录 validate 的首选入口为独立 catalog。

### 8. catalog：独立目录维护入口

| 命令 | 必填参数 | 其他参数 |
|---|---|---|
| `catalog validate` | 无 | `--json` |
| `catalog rebind` | 无 | `--root DIR`、`--apply`、`--json` |
| `catalog recover` | **`--apply`** | `--root DIR`、`--json` |
| `catalog recover --scope intake` | **`--scope intake`、`--workspace FILE`、`--apply`** | `--intake-cli FILE`、`--json` |
| `catalog promote` | **`--api-url URL`、`--id ID`** | `--token-env ENV`、`--json` |

rebind 默认预览；只用于原身份和语义未变的派生绑定维护。recover 检查中断状态再恢复；scope intake 与派生目录恢复是两条维护路径，不混用 root 与 workspace。promote 沿用原审核条件，不由用户采纳自动晋级。

### 9. forge：独立构建与转换入口

| 命令 | 位置参数 | 必填的带值参数 | 可选参数/开关 |
|---|---|---|---|
| `forge github` | RECIPE.json | 无 | `--out DIR`、`--release FILE`、`--install` |
| `forge build` | SPEC.json | `--out DIR` | 无 |
| `forge verify` | BUNDLE_DIR | 无 | `--runtime`、`--install` |
| `forge ecosystem validate` | 无 | 无 | `--entries DIR`、`--taxonomy FILE`、`--json` |
| `forge ecosystem index` | 无 | `--out FILE` | `--entries DIR`、`--taxonomy FILE` |
| `forge ecosystem search` | 无 | `--query TEXT` | `--entries DIR`、`--taxonomy FILE`、`--json` |
| `forge ecosystem mcp-inventory` | 无 | `--source FILE`、`--provider ID`、`--out DIR` | 无 |
| `forge ecosystem skill-inventory` | 无 | `--source FILE`、`--provider ID`、`--out FILE` | 无 |
| `forge ecosystem enrich-inventory` | 无 | `--inventory FILE`、`--source DIR`、`--out FILE` | 无 |
| `forge ecosystem prompt` | 无 | `--inventory FILE`、`--out FILE` | `--taxonomy FILE` |
| `forge ecosystem extract` | 无 | `--inventory FILE`、`--response FILE`、`--out FILE` | `--taxonomy FILE` |

`sagemed-cli forge` 复用包内维护入口，旧 `biomed-forge` 命令保持兼容；构建、安装、运行检查分别记录。

### 旧入口与兼容协议参数

命令名别名不增加日常分类：meta_harness/meta-harness → metaharness，read → inspect 的材料读取，execute → run，runs → run 的记录读取。旧安装与静态组合入口保留实现，本页不再展示参数；其他 workflow、verify-evidence、workflow-context/result/assessment、trajectory 使用对应高级协议。旧名称不能恢复 add 已删除参数。

API 旧入口：`api configure/remove` 对应 metaharness edit api；`api status` 对应 inspect --api；`api request` 对应 run api，参数与上表相同。catalog/forge 使用独立入口。metaharness edit 不再提供 produce/promote/available/show/recover 日常子命令。

以下旧协议有自己的参数集，列出仅供现有调用方核对：

| 兼容入口 | 位置参数 | 带值参数 | 开关 |
|---|---|---|---|
| `capabilities` | 一个 QUERY | `--type TYPE`、`--limit N` | `--json` |
| `discover` | 一个 QUERY 或准确 ID | `--type TYPE`、`--limit N`、`--max-depth N`、`--max-entries N`、`--max-edges N`、`--ranking RANKING`、`--archive-mode MODE`、`--candidate-pool N`、`--selection-request FILE`、`--selection-response FILE` | `--timings`、`--json` |
| `relations`、`companions` | 一个 Entry/能力 ID | 无 | `--json` |
| `evidence` | 一个证据 ID 或两个对象 ID | 无 | `--json` |
| `plan` | 任务文本，或 `--contract FILE` | `--mode MODE`、`--limit N`、`--out FILE` | `--json` |
| `query` | 一个任务文本，或 `--task-spec FILE` | `--action JSON`、`--max-steps N`、`--max-read-characters N`、`--material-manifest FILE`、`--material-root DIR`、`--decisions FILE`、`--request-out FILE` | `--json` |
| `legacy` | 后接旧命令及其参数 | 按对应旧协议解析 | 无新增全局参数 |

兼容入口约束：

- discover、capabilities 和显式 legacy 协议各用自己的参数集。
- discover 的 RANKING 为 legacy/task-relevance/ontology-rrf；archive-mode 为 auto/full。candidate-pool 为 1–100；selection-request 与 selection-response 互斥，模型选择只用于任务 query，不用于准确 ID。
- `query --action` 是一次只读动作；不能再混用 max-steps、max-read-characters、decisions、request-out。任务文本与 task-spec 二选一；动作 JSON 的字段属于协议数据，不是 CLI 参数。
- 带值参数和开关只在各自命令范围生效。例如 run api 的 input 与 catalog rebind 的 apply 只作用于对应命令。

### 使用条件与核对来源

新增先登记为 Candidate，实际安装检查通过才成为 Formal；添加成功、安装成功、API 可用、程序检查通过与科学验证是不同状态。真实 Paper2Agent 宿主未部署时，论文路线报告缺项，不伪造转换结果；EpiGuard 的全量采集、模型回测与预测仍须独立验收。

参数实现与校验入口：

| 范围 | 实现 |
|---|---|
| 入口与路由 | [src/cli/cli-routing.ts](src/cli/cli-routing.ts) |
| 会话查看 | [src/authoring/entry-add-history.ts](src/authoring/entry-add-history.ts) |
| 添加与编辑 | [src/authoring/entry-edit-cli.ts](src/authoring/entry-edit-cli.ts) |
| API 配置及调用 | [src/cli/api-config-cli.ts](src/cli/api-config-cli.ts) |
| 搜索 | [src/search/search-cli.ts](src/search/search-cli.ts) |
| 目录读取 | [src/cli/organized-directory-cli.ts](src/cli/organized-directory-cli.ts) |
| 规划与装配 | [src/metaharness/meta-harness-cli.ts](src/metaharness/meta-harness-cli.ts) |
| 逐项安装清单 | [src/metaharness/meta-harness-install.ts](src/metaharness/meta-harness-install.ts) |
| 新增安装检查与回执 | [src/authoring/user-entry-install-check.ts](src/authoring/user-entry-install-check.ts) |
| 冻结 Skill 安装 | [src/authoring/generated-skill-install.ts](src/authoring/generated-skill-install.ts) |
| 旧安装与任务参数 | [src/cli/dsh-med-main.ts](src/cli/dsh-med-main.ts) |
| 单工具调用 | [src/cli/installed-tool-cli.ts](src/cli/installed-tool-cli.ts) |
| 运行记录 | [src/workflow/workflow-context-cli.ts](src/workflow/workflow-context-cli.ts) |
| 结果读取 | [src/workflow/workflow-result-cli.ts](src/workflow/workflow-result-cli.ts) |
| 外部评价 | [src/workflow/workflow-assessment-cli.ts](src/workflow/workflow-assessment-cli.ts) |
| 轨迹 | [src/workflow/trajectory-cli.ts](src/workflow/trajectory-cli.ts) |
| 目录维护 | [src/catalog/catalog-maintenance.ts](src/catalog/catalog-maintenance.ts) |
| 组件开发 | [src/cli.ts](src/cli.ts) |
| 组合协议 | [src/relations/capability-cli.ts](src/relations/capability-cli.ts) |
| 兼容发现 | [src/directory/directory-discovery-cli.ts](src/directory/directory-discovery-cli.ts) |
| 兼容只读动作 | [src/directory/directory-query-cli.ts](src/directory/directory-query-cli.ts) |

本文件保持 help / help-all 两层。search 保留 type/source/limit，limit 对两类结果分别限制，默认及最高为50，格式自动选择，保留各自资格检查。

组件评估统一为 `sagemed-cli evaluate init/check/run/package/convert-paper`，复用现有可选评分引擎；实现见 [evaluate-cli.ts](src/cli/evaluate-cli.ts)，环境与显式费用/下载开关见[评估指南](docs/ecosystem-qc.zh.md)。
