<!-- LOCKED: false -->

# D01 主测中 45 篇论文为何没有进入组件生成

[53 篇新建来源](./paper-components.md) · [主测报告](./README.md) · [逐篇统计](./paper-flow.csv) · [逐功能记录](./need-flow.csv) · [另行复测](./paired.csv)

**E01 共 46 篇，其中 45 篇在生成前停下，另 1 篇停在预检。** 按主测的 100 篇计算，53 篇生成了新组件，0561 只选用已有 MCP，3175 的新建目标在预检时受阻。剩下的 45 篇分成以下三组。编号链接打开当时实际使用的原件。

| 发生位置 | 篇数 | 发生了什么 | 终点 |
|---|---:|---|---|
| 2-01 与 3-01 共用的评估 | 37 | 196 项功能都命中目录，所有复用与新建选项均为空 | [E01](../../logic/termination-analysis/E01.md#empty-plan) |
| 3-02 组合规划 | 5 | 42 项功能里 33 项无选项，其余 9 项有选项但全部跳过 | [E01](../../logic/termination-analysis/E01.md#empty-plan) |
| 3-02 提案校验 | 3 | 有局部冲突，主测没有保存有效计划 | [E01](../../logic/termination-analysis/E01.md#planning) |

## 建议先复查的证据

1. **核对论文身份。** 0407 的目录题名与 PDF 首页明显不符。输入文件与本次抽取文本一致，错误发生在论文与文件的对应关系上。保留原测记录，换对原件后重新提取。
2. **按引用补取附录。** 3079 需要的指标定义在附录 D，原 PDF 第 14–15 页包含公式，主测所用片段只有指向附录的引用。0434 的原 PDF 第 12、15 页也有筛选规则和提示摘录。补全后重评对应功能，外部执行条件仍须单独确认。
3. **区分原论文目标和依赖库文档。** 2387 的 13 项功能中有 8 项主引文指向依赖库文档。应逐项核实原文是否需要这些功能。3061 则要区分没有新建方案与没有复用候选。
4. **保留独立目标。** 三份无效计划用原回复回放后可保留 9 个独立目标，仍需生成和验收。另行重新调用模型的复测中，2542 生成 2 个 Skill 且均通过，3024 形成计划但仍无组件。2672 未参加该组复测。

## 37 篇评估后没有选项

按篇汇总共有 1,158 条目录候选，跨篇未去重。21 篇带有仓库链接，37 份计划的可用仓库命令列表均为空。检索命中、代码仓库链接、可调用入口分别核对。主测仍收到了 38 份组合提案响应，固定回复回放时已省去这类空提案。

以下按每篇的一项代表性阻碍归类，便于决定回查顺序。同一篇可能有多种原因。各条反映当时给模型的材料和候选范围，不能据此断言原论文无法实现。

### 专用模型、训练或推理 · 15 篇

| 论文 | 功能数 | 本轮主要缺口或材料问题 |
|---|---:|---|
| [0153](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0153_SepsisAgent.pdf) SepsisAgent | 9 | SepsisAgent 的训练需要可运行的世界模型及训练流程。现有预测工具未确认支持该状态转移模型。 |
| [0281](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0281_Cardiologent.pdf) Cardiologent | 5 | 训练和评测波形模型需要原始波形、训练程序与模型检查点。通用信号处理工具只覆盖预处理。 |
| [0387](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0387_SpAgents.pdf) SpAgents | 4 | 影像分割、分类权重和长期记忆检索都缺少经核实的调用入口。 |
| [0681](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0681_DoctorAgent-RL.pdf) DoctorAgent-RL | 8 | 指令微调、强化学习和多轮交互需要真实训练环境，单靠生成文本无法产出训练后的权重。 |
| [0822](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0822_HetMedAgent.pdf) HetMedAgent | 3 | 专科模型推理、逐词置信度和向量编码需要独立接口。 |
| [2022](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2022_ATHENA-R1.pdf) ATHENA-R1 | 6 | 训练需要多工具交互环境、轨迹采集和策略更新，现有入口不足以完成整套训练。 |
| [2239](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2239_MedicalRSI.pdf) MedicalRSI | 4 | 模型与技能协同训练需要任务环境、评分器、持久化记忆和训练程序。 |
| [2274](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2274_3MDBench.pdf) 3MDBench | 4 | 评测把对话评分与图像模型推理、统计检验放在一起，缺少所需图像模型和执行条件。 |
| [2289](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2289_HCC-Decision-Agent.xml) HCC-Decision-Agent | 4 | 影像特征提取、模型训练和权重验证没有已核实的命令入口。能看到脚本名仍需核实调用方式。 |
| [2368](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2368_CLARITY.pdf) CLARITY | 1 | 对话管理依赖多个训练好的分类器、阈值和历史对话索引。 |
| [2371](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2371_Chain-of-Diagnosis-CoD.pdf) Chain-of-Diagnosis (CoD) | 9 | 候选召回与置信度评估依赖专用检索器、疾病库和 DiagnosisGPT 权重。 |
| [2380](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2380_CureAgent.pdf) CureAgent | 6 | 完整流程依赖指定微调检查点、独立模型实例及工具执行环境。 |
| [2382](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2382_DDO.pdf) DDO | 4 | 评估需要读取原始模型分数并调用训练好的策略模型，普通文本输出不提供这些信息。 |
| [2530](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2530_SOLVE-Med.pdf) SOLVE-Med | 3 | 任务路由、专科小模型和融合步骤需要可执行的训练与推理入口。 |
| [3046](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3046_IMAS.pdf) IMAS | 2 | 缺少微调的翻译、推理模型及业务系统接口。 |

### 专用语料、索引或检索服务 · 12 篇

| 论文 | 功能数 | 本轮主要缺口或材料问题 |
|---|---:|---|
| [0478](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0478_GraphDx.pdf) GraphDx | 4 | 对话依赖实体向量对齐和持续更新的知识图谱状态。 |
| [0559](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0559_MDTeamGPT.pdf) MDTeamGPT | 7 | 角色协作可用文本实现，但需从两套专用知识库中按向量相似度取回记录。 |
| [0578](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0578_MedGraph.pdf) MedGraph | 3 | 缺少词法索引、向量检索与嵌入服务，若干抽取和实体标准化规则也未提供。 |
| [0624](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0624_MultiMed-RAG.pdf) MultiMed-RAG | 5 | 回答需要多路向量检索、图查询与证据抓取，已有候选只覆盖局部步骤。 |
| [0676](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0676_RE-MCDF.pdf) RE-MCDF | 7 | 缺少指定实体识别、向量编码和知识图谱路径查询接口。 |
| [0774](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0774_AMIE-Management.pdf) AMIE-Management | 4 | 多次随访需指南库、专门的检索索引和跨会话状态。 |
| [2217](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2217_SkeMex.pdf) SkeMex | 13 | 技能选择和更新依赖持久化技能库、向量检索和效用值，分类规则也有缺口。 |
| [2222](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2222_MA-RAG.pdf) MA-RAG | 3 | 多轮问答需特定语料库、词法检索和重排模型。 |
| [2396](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2396_Deep-DxSearch.pdf) Deep-DxSearch | 11 | 缺少可实际查询的指南、病例和文献检索环境及策略权重。另有部分评分任务可单独复核。 |
| [2546](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2546_Tree-of-Reasoning-TOR.pdf) Tree-of-Reasoning (TOR) | 2 | 检索候选覆盖的语料不完整，讨论和决策所需的规则也未在输入中找到。 |
| [2577](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2577_ArabicPEM-ARAG.xml) ArabicPEM-ARAG | 2 | 依赖特定语料、嵌入模型、向量检索与独立核验步骤。 |
| [3007](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3007_Discuss-RAG.pdf) Discuss-RAG | 1 | 讨论和摘要可用文本完成，最终取证需要检索指定语料库。 |

### 执行程序、交互环境或系统接口 · 8 篇

| 论文 | 功能数 | 本轮主要缺口或材料问题 |
|---|---:|---|
| [0232](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0232_AgentScore.pdf) AgentScore | 5 | 筛选规则和比较评分需要在数据上实际运行统计验证与基线程序。 |
| [0333](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0333_ATLAS.pdf) ATLAS | 7 | 缺少可逐步交互的环境、冻结策略和完整的结构定义。 |
| [0391](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0391_ECG-Scroll.pdf) ECG-Scroll | 8 | 需要流式信号处理、时间位置控制和实际测量工具，仓库材料未给出可直接绑定的命令。 |
| [0434](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0434_RecursiveECG.pdf) RecursiveECG | 6 | 测量函数需在验证集上实际执行。原 PDF 第 12、15 页有附录规则和提示摘录，应先补取再评估。 |
| [0465](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0465_HealthCUES.pdf) HealthCUES | 3 | 实时音频缓冲、时序对齐、多模态模型和回调接口都需要运行环境。 |
| [2370](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2370_ClinTutor-R1.pdf) ClinTutor-R1 | 10 | 教学仿真依赖角色库、独立过滤器和能够回放交互历史的环境。 |
| [2522](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2522_RiskAgent.pdf) RiskAgent | 7 | 候选中无可核实的目标计算器库调用接口。仓库的 Python 调用示例没有转成可绑定的命令。 |
| [3093](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3093_PIORS.pdf) PIORS | 7 | 流程需要医院信息系统的读写接口和持续保存的状态。 |

### 真人参与 · 1 篇

| 论文 | 功能数 | 本轮主要缺口或材料问题 |
|---|---:|---|
| [0329](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0329_AMIE-Primary-Care.pdf) AMIE Primary Care | 6 | 原研究包含真人实时监督、独立评审和调查。应区分这些要求与可单独验收的文本任务。 |

### 输入论文错配 · 1 篇

| 论文 | 功能数 | 本轮主要缺口或材料问题 |
|---|---:|---|
| [0407](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0407_EMSDialog.pdf) EMSDialog | 3 | 目录名为 EMSDialog，实际 PDF 与提供给模型的文本均为 Gen-Diaolou，主题是开平碉楼保护。此次结果不能代表 EMSDialog。 |

## 5 篇有选项但全部跳过

9 项有选项的功能中，6 项只有复用候选。另 3 项来自 3079，均在评估时获得新建 Skill 选项。候选可以完成部分操作时，应核对这个子任务是否有独立的输入、输出和验收标准。

| 论文 | 有选项的功能 / 全部功能 | 为什么没有采纳 |
|---|---:|---|
| [2387](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2387_KTAS-ED-CDSS.pdf) KTAS-ED-CDSS | 2 / 13 | 两项功能仅有术语映射和药物信息工具，覆盖不了完整工作流与系统集成。另有 8 项功能的主引文来自 CrewAI 仓库，其中包含试用、遥测和文档贡献等无关事项。 |
| [2986](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2986_AgentMD.pdf) AgentMD | 2 / 13 | 有计算器和文献查询工具，缺少完整的检索、执行和独立评审流程。需核实哪些步骤可以单独验收。 |
| [3061](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3061_MedChain.pdf) MedChain | 1 / 9 | 有评分 CLI 和可复用 Skill，但没有运行各被测框架的入口。跳过理由中的“choices 为空”与记录中已有复用选项不一致。 |
| [3071](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3071_Rx-Strategist.pdf) Rx Strategist | 1 / 4 | 两项术语转换工具只覆盖编码映射，未覆盖图片识别和专用知识库查询。 |
| [3079](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3079_TriageAgent.pdf) TriageAgent | 3 / 3 | 三个功能均有新建 Skill 选项。独立会话、划分规则和评估标准被判缺失。其中指标定义可在原 PDF 第 14–15 页找到，主测输入未包含该段。 |

## 3 篇提案校验失败

| 论文 | 主测校验错误 | 回放保留的目标 | 回放隔离的功能 |
|---|---|---:|---:|
| [2542](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2542_TAO.pdf) TAO | 一个目标把自身列为依赖 | 4 | 1 |
| [2672](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2672_Oncology-RAG-Agent.pdf) Oncology-RAG-Agent | 选择了评估没有允许的新建 Skill | 1 | 2 |
| [3024](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3024_CDR-Agent.pdf) CDR-Agent | 同一功能出现多个主项 | 4 | 2 |

**复核口径**　从 `paper-flow.csv` 选取 `no-option`、`skip-with-option`、`plan-invalid`，按论文 ID 对照主测草稿的 `typeAssessments`、`outcomes`、`error` 和 `need-flow.csv` 的 `batch=baseline`。三篇无效计划没有逐功能结果，不能将其功能数当作零。原件与方法文本均核对了主测 SHA-256。本次只复核已有轨迹和本地材料，未重新调用模型或安装组件。
