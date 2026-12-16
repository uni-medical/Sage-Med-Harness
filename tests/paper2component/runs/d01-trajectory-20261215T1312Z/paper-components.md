<!-- LOCKED: false -->

# D01 论文与新组件对照表

[主测报告](./README.md) · [逐篇统计](./paper-flow.csv) · [逐功能记录](./need-flow.csv) · [118 个新组件明细 CSV](./paper-components.csv)

本轮 100 篇中，**53 篇生成 118 个新组件，51 篇有新组件达到 formal，共 113 个**。这 53 篇中，48 篇只生成 Skill，2 篇只生成 CLI，3 篇同时生成 Skill 和 DSH 插件。6 篇还选择了已有 MCP。以下只统计主测，复测另列。

按新建数从多到少排列，同数按论文编号排列。点击编号查看本地实测原件，点击简称打开目录所列论文链接。表中 formal 只统计新建组件，复用列是选用次数。E02、E03、E04 分别表示整稿全部候选、部分交付、完整交付。组件达到 formal 只代表本次工程验收通过。

| 编号 | 简称与论文全名 | 新建 | formal | 复用 | 新建类型 | 终点 |
|---|---|---:|---:|---:|---|---|
| [2398](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2398_MAC-Diagnosis.pdf) | **[MAC-Diagnosis](https://doi.org/10.1038/s41746-025-01550-0)**<br>Enhancing diagnostic capability with multi-agents conversational large language models | 6 | 6 | 0 | Skill × 6 | E03 |
| [0399](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0399_EGIP.pdf) | **[EGIP](https://arxiv.org/abs/2610.24539)**<br>EGIP: An Evidence-Grounded Interaction Protocol for Clinical Agents | 5 | 5 | 0 | CLI × 5 | E03 |
| [2201](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2201_AgentBenchMedicine.pdf) | **[AgentBenchMedicine](https://doi.org/10.1038/s41746-026-02443-6)**<br>Benchmarking large language model-based agent systems for clinical decision tasks | 5 | 5 | 0 | Skill × 5 | E03 |
| [0220](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0220_Asclepius.pdf) | **[Asclepius](https://doi.org/10.18653/2026.findings-emnlp.2094)**<br>Asclepius: An Adaptive Harness for Long-Horizon Clinical Agents | 4 | 4 | 0 | Skill × 3、DSH 插件 × 1 | E03 |
| [0258](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0258_Aegle.pdf) | **[Aegle](https://arxiv.org/abs/2604.08927)**<br>Beyond the Individual: Virtualizing Multi-Disciplinary Reasoning for Clinical Intake via Collaborative Agents | 4 | 4 | 0 | Skill × 4 | E03 |
| [0390](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0390_ECG-Agent.pdf) | **[ECG-Agent](https://arxiv.org/abs/2601.20323)**<br>ECG-Agent: On-Device Tool-Calling Agent for ECG Multi-Turn Dialogue | 4 | 4 | 0 | Skill × 4 | E03 |
| [0569](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0569_MedClarify.pdf) | **[MedClarify](https://doi.org/10.21203/rs.3.rs-8917237/v1)**<br>MedClarify: An information-seeking AI agent for medical diagnosis with case-specific follow-up questions | 4 | 4 | 0 | Skill × 4 | E03 |
| [0912](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0912_PreA-ReferralChatbot.pdf) | **[PreA-ReferralChatbot](https://doi.org/10.1038/s41591-025-04176-7)**<br>An LLM chatbot to facilitate primary-to-specialist care transitions: a randomized controlled trial | 4 | 4 | 0 | Skill × 4 | E03 |
| [2257](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2257_RAARG.pdf) | **[RAARG](https://doi.org/10.18653/2026.findings-emnlp.1783)**<br>Retrieval-Augmented Agentic Rubric Generation for Reliable Medical Response Evaluation | 4 | 4 | 0 | Skill × 4 | E03 |
| [3001](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3001_MedSentry.pdf) | **[MedSentry](https://arxiv.org/abs/2505.20824)**<br>MedSentry: Understanding and Mitigating Safety Risks in Medical LLM Multi-Agent Systems | 4 | 4 | 0 | Skill × 2、DSH 插件 × 2 | E03 |
| [3018](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3018_AI-Hospital.pdf) | **[AI Hospital](https://arxiv.org/abs/2402.09742)**<br>AI Hospital: Benchmarking Large Language Models in a Multi-agent Medical Interaction Simulator | 4 | 4 | 0 | Skill × 4 | E03 |
| [0642](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0642_HeadacheRedFlag-MAS.xml) | **[HeadacheRedFlag-MAS](https://doi.org/10.1093/jamia/ocag111)**<br>Orchestrator multi-agent clinical decision support system for secondary headache diagnosis in primary care | 3 | 3 | 0 | Skill × 3 | E03 |
| [2379](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2379_CP-Env.pdf) | **[CP-Env](https://arxiv.org/abs/2512.10206)**<br>CP-Env: Evaluating Large Language Models on Clinical Pathways in a Controllable Hospital Environment | 3 | 3 | 0 | Skill × 3 | E03 |
| [2463](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2463_MAM.pdf) | **[MAM](https://doi.org/10.18653/v1/2025.findings-acl.1298)**<br>MAM: Modular Multi-Agent Framework for Multi-Modal Medical Diagnosis via Role-Specialized Collaboration | 3 | 3 | 0 | Skill × 3 | E03 |
| [3180](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3180_MedCalc-Bench.xml) | **[MedCalc-Bench](https://doi.org/10.52202/079017-2690)**<br>MedCalc-Bench: Evaluating Large Language Models for Medical Calculations | 3 | 3 | 0 | Skill × 3 | E04 |
| [0053](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0053_Stroke-CDSS.pdf) | **[Stroke-CDSS](https://doi.org/10.1038/s41746-026-03066-7)**<br>A Multi-Agent MLLM Framework for Imaging-Grounded Treatment Recommendation in Acute Ischemic Stroke | 2 | 2 | 0 | Skill × 2 | E03 |
| [0086](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0086_AMIE-Multimodal.pdf) | **[AMIE Multimodal](https://www.nature.com/articles/s41591-026-04371-0)**<br>Advancing conversational diagnostic AI with multimodal reasoning | 2 | 2 | 3 | Skill × 2 | E03 |
| [0285](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0285_CARE.pdf) | **[CARE](https://arxiv.org/abs/2604.01113)**<br>CARE: Privacy-Compliant Agentic Reasoning with Evidence Discordance | 2 | 2 | 0 | Skill × 2 | E03 |
| [0371](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0371_Dialogue2Questions.pdf) | **[Dialogue2Questions](https://arxiv.org/abs/2603.23937)**<br>Dialogue to Question Generation for Evidence-based Medical Guideline Agent Development | 2 | 2 | 0 | Skill × 2 | E03 |
| [0423](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0423_Agent-MedU.pdf) | **[Agent-MedU](https://arxiv.org/abs/2609.10939)**<br>Evaluating Scaffolding-Oriented Multi-Agent Large Language Model System for Clinical Interview Training | 2 | 2 | 0 | Skill × 2 | E03 |
| [0482](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0482_GLEAN.pdf) | **[GLEAN](https://arxiv.org/abs/2603.02798)**<br>Guideline-Grounded Evidence Accumulation for High-Stakes Agent Verification | 2 | 2 | 6 | Skill × 2 | E03 |
| [0493](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0493_HEM-Med.pdf) | **[HEM-Med](https://arxiv.org/abs/2610.20191)**<br>HEM-Med: A Hierarchical Agentic Memory Framework for Safe Multi-Center Medication Recommendation | 2 | 2 | 0 | Skill × 2 | E03 |
| [0591](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0591_MEDitor.pdf) | **[MEDitor](https://doi.org/10.18653/2026.findings-emnlp.2014)**<br>MEDitor: A Plug-and-Play Medical Multi-Agent Routing Protocol | 2 | 2 | 0 | Skill × 2 | E03 |
| [0796](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0796_FusionRare.pdf) | **[FusionRare](https://doi.org/10.48550/arxiv.2610.24024)**<br>Unified Multiparadigm Fusion Intelligence for Rare Disease Diagnosis | 2 | 2 | 0 | Skill × 2 | E03 |
| [1738](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-1738_PGxAI-Recommender.pdf) | **[PGxAI-Recommender](https://doi.org/10.1038/s41746-026-02590-w)**<br>An agentic AI system for automated pharmacogenomic recommendation generation | 2 | 1 | 2 | Skill × 2 | E03 |
| [2185](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2185_AgentClinic.pdf) | **[AgentClinic](https://doi.org/10.1038/s41746-026-02674-7)**<br>AgentClinic: a multimodal benchmark for tool-using clinical AI agents | 2 | 2 | 0 | Skill × 2 | E03 |
| [2233](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2233_MedBench-v5.pdf) | **[MedBench-v5](https://doi.org/10.48550/arxiv.2606.24155)**<br>MedBench v5: A Dynamic, Process-Oriented, and Hallucination-Aware Benchmark for Clinical Multimodal Models | 2 | 2 | 0 | Skill × 2 | E03 |
| [2236](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2236_MedCTA.pdf) | **[MedCTA](https://arxiv.org/abs/2606.11702)**<br>MedCTA: A Benchmark for Clinical Tool Agents | 2 | 2 | 0 | Skill × 2 | E03 |
| [2241](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2241_MedMASLab.pdf) | **[MedMASLab](https://arxiv.org/abs/2603.09909)**<br>MedMASLab: A Unified Orchestration Framework for Benchmarking Multimodal Medical Multi-Agent Systems | 2 | 2 | 0 | Skill × 2 | E03 |
| [2384](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2384_HAO-TumorBoard.pdf) | **[HAO-TumorBoard](https://arxiv.org/abs/2509.06602)**<br>Demo: Healthcare Agent Orchestrator (HAO) for Patient Summarization in Molecular Tumor Boards | 2 | 2 | 0 | Skill × 2 | E03 |
| [2462](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2462_MACD.pdf) | **[MACD](https://arxiv.org/abs/2509.20067)**<br>MACD: Multi-Agent Clinical Diagnosis with Self-Learned Knowledge for LLM | 2 | 2 | 0 | Skill × 2 | E03 |
| [2474](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2474_MEDDxAgent.pdf) | **[MEDDxAgent](https://doi.org/10.18653/v1/2025.acl-long.677)**<br>MEDDxAgent: A Unified Modular Agent Framework for Explainable Automatic Differential Diagnosis | 2 | 0 | 0 | Skill × 2 | E02 |
| [2477](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2477_MedLA.pdf) | **[MedLA](https://doi.org/10.48550/arxiv.2509.23725)**<br>MedLA: A Logic-Driven Multi-Agent Framework for Complex Medical Reasoning with Large Language Models | 2 | 2 | 0 | Skill × 2 | E03 |
| [2505](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2505_Patient-Zero.pdf) | **[Patient-Zero](https://arxiv.org/abs/2509.11078)**<br>Patient-Zero: Scaling Synthetic Patient Agents to Real-World Distributions without Real Patient Data | 2 | 1 | 1 | Skill × 1、DSH 插件 × 1 | E03 |
| [3076](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3076_RJUA-SPs-LCP-RAE.pdf) | **[RJUA-SPs / LCP-RAE](https://doi.org/10.1145/3637528.3671575)**<br>Towards Automatic Evaluation for LLMs' Clinical Capabilities: Metric, Data, and Algorithm | 2 | 2 | 0 | Skill × 2 | E03 |
| [0292](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0292_CausalOdyssey.pdf) | **[CausalOdyssey](https://arxiv.org/abs/2610.32995)**<br>CausalOdyssey: Multi-Agent Local LLM Reasoning with Per-Patient Causal Structure for Rare Disease Retrieval | 1 | 1 | 0 | Skill × 1 | E03 |
| [0306](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0306_ClinicalAgents.pdf) | **[ClinicalAgents](https://doi.org/10.1145/3770855.3818931)**<br>ClinicalAgents: Multi-Agent Orchestration for Clinical Decision Making with Dual-Memory | 1 | 1 | 0 | Skill × 1 | E03 |
| [0344](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0344_CoRPS-Dial.pdf) | **[CoRPS-Dial](https://arxiv.org/abs/2610.32443)**<br>Decoupling Patient Personas and Clinical Workflows: A Dual-Agent Approach to Realistic Medical Dialogue Generation | 1 | 1 | 0 | Skill × 1 | E03 |
| [0572](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0572_MedCPEnv.pdf) | **[MedCPEnv](https://doi.org/10.18653/2026.findings-emnlp.1601)**<br>MedCPEnv: A Reproducible Cost-Aware Simulated Hospital for Benchmarking and Training Medical LLM Agents | 1 | 1 | 0 | Skill × 1 | E03 |
| [0576](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0576_MedExAgent.pdf) | **[MedExAgent](https://arxiv.org/abs/2605.07058)**<br>MedExAgent: Training LLM Agents to Ask, Examine, and Diagnose in Noisy Clinical Environments | 1 | 1 | 0 | Skill × 1 | E03 |
| [0637](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0637_MedMAS-DDX.pdf) | **[MedMAS-DDX](https://arxiv.org/abs/2610.36325)**<br>Ontology-guided multi-agent reasoning for explainable differential diagnosis | 1 | 1 | 6 | Skill × 1 | E03 |
| [0691](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0691_Resp-Agent.pdf) | **[Resp-Agent](https://arxiv.org/abs/2602.15909)**<br>Resp-Agent: An Agent-Based System for Multimodal Respiratory Sound Generation and Disease Diagnosis | 1 | 1 | 0 | CLI × 1 | E03 |
| [0724](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0724_Onco-Agent.pdf) | **[Onco-Agent](https://doi.org/10.1038/s41698-026-01733-2)**<br>Skill-guided agentic reasoning enables longitudinal synthesis of myeloma records at expert-level concordance | 1 | 1 | 0 | Skill × 1 | E03 |
| [2048](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2048_DeepRoot.pdf) | **[DeepRoot](https://arxiv.org/abs/2606.15931)**<br>DeepRoot: A KG-Coordinated Multi-Agent System for Therapeutic Reasoning over Historical Medical Texts | 1 | 1 | 0 | Skill × 1 | E03 |
| [2251](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2251_PhysicianAIDivergence.pdf) | **[PhysicianAIDivergence](https://doi.org/10.1038/s41746-026-02942-6)**<br>Physicians and artificial intelligence diverge in evaluating large language models on real clinical cases | 1 | 1 | 0 | Skill × 1 | E03 |
| [2389](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2389_Doctor-R1.pdf) | **[Doctor-R1](https://arxiv.org/abs/2510.04284)**<br>Doctor-R1: Mastering Clinical Inquiry with Experiential Agentic Reinforcement Learning | 1 | 1 | 0 | Skill × 1 | E03 |
| [2390](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2390_DrAgent.pdf) | **[DrAgent](https://doi.org/10.18653/v1/2025.findings-emnlp.848)**<br>DrAgent: Empowering Large Language Models as Medical Agents for Multi-hop Medical Reasoning | 1 | 1 | 0 | Skill × 1 | E03 |
| [2451](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2451_SaferTherapy-MAS.pdf) | **[SaferTherapy-MAS](https://arxiv.org/abs/2507.10911)**<br>Lessons Learned from Evaluation of LLM based Multi-agents in Safer Therapy Recommendation | 1 | 1 | 0 | Skill × 1 | E03 |
| [2485](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2485_MTBBench.pdf) | **[MTBBench](https://doi.org/10.52202/085713-0368)**<br>MTBBench: A Multimodal Sequential Clinical Decision-Making Benchmark in Oncology | 1 | 0 | 5 | Skill × 1 | E03 |
| [2515](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2515_RareAgents.pdf) | **[RareAgents](https://arxiv.org/abs/2412.12475v3)**<br>RareAgents: Autonomous Multi-disciplinary Team for Rare Disease Diagnosis and Treatment | 1 | 1 | 0 | Skill × 1 | E03 |
| [2534](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2534_TACOS.pdf) | **[TACOS](https://doi.org/10.18653/v1/2025.emnlp-industry.124)**<br>Taxonomy of Comprehensive Safety for Clinical Agents | 1 | 1 | 0 | Skill × 1 | E03 |
| [2547](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2547_TriAgent.pdf) | **[TriAgent](https://arxiv.org/abs/2510.16080)**<br>TriAgent: Automated Biomarker Discovery with Deep Research Grounding for Triage in Acute Care by LLM-Based Multi-Agent Collaboration | 1 | 1 | 0 | Skill × 1 | E03 |
| [3057](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3057_EvoPatient.pdf) | **[EvoPatient](https://arxiv.org/abs/2412.11716)**<br>LLMs Can Simulate Standardized Patients via Agent Coevolution | 1 | 1 | 0 | Skill × 1 | E03 |


## 哪些新组件还没通过

| 来源论文 | 新建目标 | 状态 | 主测原因 |
|---|---|---|---|
| 1738 PGxAI-Recommender | `fda-label-extract-workflow` | candidate | 临时 Profile 缺必需工具 |
| 2474 MEDDxAgent | `ddx-evaluation-metrics` | candidate | 两份 Skill 同名，联合验收冲突 |
| 2474 MEDDxAgent | `ddx-evaluation-metrics-2` | candidate | 两份 Skill 同名，联合验收冲突 |
| 2485 MTBBench | `drugbank-timeline` | candidate | 临时 Profile 缺必需工具 |
| 2505 Patient-Zero | `patient-agent-memory-plugin` | candidate | 10 次重验后独立集成检查仍失败 |


## 参与了流程但主测没有新建的论文

- [3175](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-3175_Self-BioRAG.pdf) [Self-BioRAG](https://doi.org/10.1093/bioinformatics/btae238) 进入生成前的预检，唯一计划新建的目标缺外部执行入口，未产生新组件。
- [0561](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-0561_MED-COPILOT.pdf) [MED-COPILOT](https://doi.org/10.18653/v1/2026.acl-demo.49) 只选择了 1 个已有 MCP，因缺配置未通过。[其余 45 篇的逐篇原因](./paper-gaps.md)包括评估后无选项、有选项但全部跳过、提案校验失败。

[另行复测的 8 篇](./paired.csv)中，0561 MED-COPILOT 首次生成 1 个 Skill，[2542](../../../papers/new/papers/D01_临床诊疗与决策支持/MED-AG-2542_TAO.pdf) [TAO](https://arxiv.org/abs/2506.12482) 首次生成 2 个 Skill，均达到 formal。两批按论文 ID 取并集，共 55 篇曾生成新组件。复测不并入主测 118 个组件。

题名来自本地[论文目录](../../../papers/new/papers/manifest.json)，按原件 SHA-256 核对。2515 RareAgents 采用实测 PDF 首页的 arXiv v3 题名，目录题名为 *RareAgents: Advancing Rare Disease Care through LLM-Empowered Multi-disciplinary Team*。
