# Agent 按需图检索与组合发现

外部 Agent 负责推理、上下文、组合、调用和停止。DSH-Med 提供小步、只读的目录工具：从问题检索种子，按缺口找邻居，读取相关详情和原文。search 与 neighbors 保持独立，后者支持多种子批量查询。每一步可独立调用，不要求固定流程，不启动另一个内部模型或反思循环。

## 入口

```powershell
dsh-med query '检索 PubMed 文献并读取详情' --action '{"kind":"search","limit":5}'
dsh-med query '检索 PubMed 文献并读取详情' --action '{"kind":"neighbors","entryId":"完整 Entry ID","mode":"consumers"}'
dsh-med query '检索 PubMed 文献并读取详情' --action '{"kind":"inspect-entry","entryId":"完整 Entry ID","section":"interfaces"}'
dsh-med query '读取两个工具的上下游线索' --action '{"kind":"neighbors","entryIds":["第一个完整 Entry ID","第二个完整 Entry ID"],"mode":"complements"}'
```

ID 必须来自当前目录，不以名字猜测产品或版本。以上 `完整 Entry ID` 是说明占位符。`--task-spec FILE` 可替代任务字符串，沿用现有 DirectoryTaskSpec 的目标、可用输入、本体过滤和排除集合；任务字符串本身不建立产出契约。

```typescript
import {createDirectoryAgentTools} from './dist/directory-agent-tools.js'

const directory = await createDirectoryAgentTools()
try {
  const seeds = await directory.act('PubMed literature search', {kind: 'search', limit: 5})
  // 调用 Agent 根据 seeds 决定下一步：查邻居、改检索词或停止。
} finally {
  await directory.close()
}
```

原 `query` 的确定性调度和逐步决策回放保持兼容。`--action` 直接返回一个 JSON 观察，不使用旧 controller；不能同时传 `--decisions`、`--request-out` 或 controller 预算。它不注册通用“执行目录工具”的代理。

## 动作

| 动作 | 输入 | 返回内容与边界 |
| --- | --- | --- |
| `search` | 可选 `query`，默认任务问题 | 保留本体、任务、标签等既有 RRF；简短卡片、匹配能力 ID、通道和分值。前100项供分页，更多匹配明确标记 truncated，可细化问题或扩图。100是单次候选窗口，不是 Agent 必须保留的工具数。 |
| `neighbors` | `entryId` 或 `entryIds`，以及 `mode` | 只读一跳邻居，五种模式见下表；由 Agent 决定是否继续扩图。单种子兼容旧响应；批量共享整个响应的分页预算。 |
| `inspect-entry` | `entryId`、`section` | overview 完整身份/描述；capabilities 标准化能力/输入输出；interfaces 静态来源字段契约；interface-sources 对应固定原文；materials 可读材料定位符。默认 overview。 |
| `read-material` | `entryId`、`materialId`、可选 start/length | 只读该 Entry 已注册的固定来源/inventory 窗口。默认4000、最多16000个 Unicode 码点，返回真实范围、摘要和截断状态；不接受任意文件路径或URL。 |

旧 `compose` 动作继续兼容，提供静态 AND/OR 草案和归档路线。它是可选诊断，不是默认 Agent 规划器，也不是可执行工作流：当前静态搜索不能充分判断任务意图、可选输入和全部 requires 前提，空草案也可能排在前面。不要将 CLI 成功或类型相连当作组合可靠。本版不新增 check-composition。

| 邻居模式 | 含义 | 证据强度 |
| --- | --- | --- |
| dependencies | 当前节点依赖的具体工具，以及资源/配置前提；另列完整性问题和未展开线索 | 只把 explicit 且来源/原模型档案完整性通过的活动关系列为来源支持关系。保留 uses/requires、optional/conditional、条件、引文与证据命令；历史 inferred 不被重标。来源核对不等于功能实验。 |
| producers | 谁的输出可填当前工具的输入 | 标准化 IO 假设，保留双方 Entry/能力/端口索引和方向。 |
| consumers | 谁能接当前工具的输出 | 同上；不自动生成参数映射或 requires。 |
| alternatives | 有相同标准化 task 的其他 Entry | 仅说明同任务线索，不保证接口可互换。 |
| complements | 合并生产者和消费者线索 | 每 Entry 一份代表匹配，附两方向计数；不把端口笛卡尔积塞进上下文。 |

IO 两端须有已知、相同的类型；已知类型/格式冲突排除，格式未明保留为 conditional。未知类型作为信息缺口，不匹配全目录。候选能力符合任务 domain/subdomain 过滤；计划中、排除集合或不存在的 Entry 不能作为种子。非 callable Skill 可作过程线索，不能据此执行。

## 上下文、分页与证据

批量 neighbors 的 entryIds 接受1至20个唯一、当前存在且未排除/计划中的 ID，与 entryId 互斥；所有种子在补读档案前校验。批量上限是单次读取边界，不是 Agent 选择数量配额。每个种子先返回 kind:seed-summary，包含 seedEntryId、记录数和适用的来源/分析/截断状态，再返回带 seedEntryId 的匹配、依赖、前提或诊断。空种子也有摘要；相同候选由两个种子发现时保留两份归属，避免丢失方向和证据。

maxBytes 和 limit 约束整个批量响应，而非给每个种子单独扩一份预算；种子摘要也计入分页。next 续读原批次；种子顺序、任务或档案变化会使旧游标失效。逐条匹配保留原证据，分页和来源校验成功后才把本动作观察到的明确边加入实例内图检索缓存；失败不会留下部分新边。

响应协议为 `dsh-med-directory-action-v1`：context、items、total、snapshotId、next，并明确 executable:false / runtimeVerified:false。

- limit：每页条数，默认10、允许1至100，由 Agent 决定读多少。
- maxBytes：完整紧凑 JSON 含换行的 UTF-8 字节预算，默认8192、允许2048至32768。用于传输/上下文，不是模型选择配额。
- next：下一页的 `{offset,itemOffset,snapshotId}`。保持相同任务和动作参数，合入该对象；可修改页面大小。快照不一致拒绝续读。

单条记录大于预算时返回 kind:json-fragment，附 index、start、length、totalCharacters、itemSha256 和 content。这是**一条 JSON 记录的文本片段**，不是完整对象或完整引文。按 Unicode 码点顺序拼接同一条记录，完整后才 JSON.parse；itemSha256 是恢复对象的规范化 snapshotDigest。普通条目为 kind:record。不会静默丢弃大节点；未读完分页不能推断“没有其他关系”。

原文窗口与 JSON 分片是两层范围：read-material 窗口自身含来源摘要、真实 start/length 和 truncated。若又被分页，先恢复完整窗口对象才能核验引文。材料定位符不是“已读证据”。材料由显式维护者 `--material-manifest FILE --material-root ROOT` 或已校验归档注册，action 不能访问任意本地文件或网络。

搜索、卡片和语义邻居只读能力索引；查来源关系、材料和组合时才打开归档服务。公开克隆可能没有 dependencies/evidence 大型原始档案；archiveAvailability 和 absenceEstablished:false 明确缺失，不把它当作没有依赖。损坏、版本漂移、伪造引文仍报错。图读取受原服务节点/边数界限约束，truncated、frontier 和未决保持可见。

`neighbors` 依据同一快照和实际读取位置续页，核对声明的结果数。大记录按 Unicode 码点分段。每条目录动作基于当前编辑策略，接口详情重新核对固定来源。超过上下文预算的动作保留停止原因，候选、引用和回执在同一步提交。

`--task-spec` 读取最多 1 MiB 的 UTF-8 JSON。`--next` 接受页面返回的完整游标。两者都拒绝重名字段。材料按组件 ID 查找，同一会话复用已分词的材料，读取窗口保留原字符偏移和摘要。

`search` 按精确组件 ID 只返回对应的合格组件。复用 queryId 时会核对候选是否仍符合原筛选条件。普通搜索只检索 Formal 组件。已登记的 Candidate 可用 `inspect ID` 查看，用 `metaharness edit update ID` 回读当前展示字段。

## RRF、原生 harness 与执行

初次搜索保留现有本体 RRF。**同一 TypeScript facade 实例**中，已检查且完整性通过的明确边可进入后续 RRF 图通道；已知边变化会使旧搜索分页失效。每次 CLI action 是独立进程，不保存边缓存，因此 CLI GraphRAG 通过 Agent 显式沿 neighbors 继续，不跨进程积累图排序。无需新数据库或会话存储。

字节分页控制 Agent 上下文。批量邻居在每个动作边界核对一次关系归档。发布关系按两端组件 ID 建索引，多次查询从对应边集合读取。独立 CLI 调用会重新校验归档和来源摘要。

原生 harness 管理消息压缩、工具 schema 暴露和 Agent 循环。interfaces 是静态源码字段合同，不冒充配置后 MCP tools/list 的真实 schema。查询不扩大 executionToolNames、DSH Profile、安装范围或 selectedTools 身份。执行仍使用原先已配置、已授权的原生工具；未配置工具产生安装/配置交接。

本轮验收覆盖工程场景和只读真实目录；没有新增模型API、上游执行或科学任务实验，不能据此声称自主工具选择的任务成功率已提升。

本接口尚未自动注册到 workflow 的执行 Agent，也没有把静态草案编译成执行程序。目录发现、原生执行与任务结果验证仍是不同边界。

分开/统一入口的离线对照不等于真实模型偏好实验。
