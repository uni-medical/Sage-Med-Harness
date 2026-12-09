// LOCKED: false
import assert from 'node:assert/strict';
import { hash, stableJson } from './data.js';

export interface Term { id: string; name: string; definition: string; keywords: string[] }
export type LabelDimension = 'task' | 'cap' | 'stage';
export const TAXONOMY_VERSIONS = Object.freeze({ task: 'medical-tasks-v0.2', cap: 'medical-capabilities-v0.1', stage: 'medical-stages-v0.1' });
export const PROMPT_VERSION = 'medical-labeling-v3';
export const TASKS: readonly Term[] = [
  { id: 'research.evidence', name: '研究证据', definition: '以检索、评议或综合已有研究证据为交付；过程内部一次检索不构成该任务。', keywords: ['literature', 'systematic review', 'evidence synthesis', '文献', '证据综合'] },
  { id: 'research.discovery', name: '机制与候选发现', definition: '交付可检验机制假设、靶点或干预候选；对象领域不是任务类。', keywords: ['hypothesis', 'target discovery', 'drug repurposing', '机制', '靶点'] },
  { id: 'research.experiment', name: '研究与实验', definition: '为指定研究设计、组织或迭代实验，交付方案、控制条件或实验反馈。', keywords: ['experiment', 'protocol', 'study design', '实验', '研究方案'] },
  { id: 'research.analysis', name: '研究数据分析', definition: '使用既有方法分析指定生物医学研究数据；组学、影像等是输入约束。', keywords: ['genomic', 'omics', 'analysis', 'single cell', '基因组', '组学', '数据分析'] },
  { id: 'research.methods', name: '方法与复现', definition: '以开发、比较、评价或复现方法本身为交付；区别于使用方法分析数据。', keywords: ['reproduce', 'benchmark', 'method development', '复现', '方法比较'] },
  { id: 'clinical.information', name: '健康信息', definition: '一般健康知识、疾病和服务说明；无具体病例的鼻炎治疗问答属于此范围。', keywords: ['health information', 'education', 'rhinitis', '鼻炎', '怎么治疗', '健康知识'] },
  { id: 'clinical.records', name: '诊疗记录', definition: '以记录整理、摘要、结构化病历或时间线为交付。', keywords: ['clinical notes', 'record summary', '病历', '时间线'] },
  { id: 'clinical.assessment', name: '个体评估', definition: '以个体诊断资料解释、风险或预后评估为交付；单纯分割操作不能证明此用途。', keywords: ['diagnosis', 'prognosis', 'patient risk', '诊断', '个体风险'] },
  { id: 'clinical.intervention', name: '个体干预方案', definition: '比较个体治疗、用药或照护方案；形成方案与执行操作分开。', keywords: ['care plan', 'treatment selection', '用药方案', '个体治疗'] },
  { id: 'clinical.followup', name: '个体随访', definition: '以持续监测、个体指标趋势、用药跟踪或随访管理为交付。', keywords: ['followup', 'monitor patient', '随访', '用药跟踪'] },
  { id: 'public.surveillance', name: '公共卫生监测', definition: '人群健康或风险监测、趋势、异常及预警；区别于个体随访。', keywords: ['surveillance', 'outbreak detection', '人群监测', '预警'] },
  { id: 'public.prevention', name: '预防与筛查', definition: '人群预防、筛查规则、健康促进或风险防护方案及比较。', keywords: ['screening', 'prevention', 'sensitivity', 'specificity', '筛查', '灵敏度', '特异度'] },
  { id: 'public.response', name: '公共卫生应急', definition: '公共卫生应急准备、响应计划、资源需求或演练反馈。', keywords: ['emergency response', 'preparedness', '应急', '演练'] },
  { id: 'public.policy', name: '卫生政策', definition: '以政策、卫生经济、治理或资源优先级备选比较为交付。', keywords: ['health economics', 'policy', 'cost effectiveness', '卫生政策', '成本效果'] },
  { id: 'public.evaluation', name: '人群效果评价', definition: '评价人群干预或卫生项目的效果，记录效应及混杂限制。', keywords: ['population outcome', 'program evaluation', '人群结局', '项目评价'] },
  { id: 'service.operations', name: '服务运行', definition: '管理服务资源、人员、物资、质量、公平性、财务或设施运行。', keywords: ['hospital operations', 'resource allocation', '医院运营', '物资'] },
  { id: 'service.workflow', name: '医疗服务流程', definition: '完成预约、登记、转诊、医嘱等服务流程并核对终态；并非所有 API 调用。', keywords: ['appointment', 'referral', 'schedule', '预约', '转诊', '医嘱'] },
  { id: 'service.education', name: '卫生人员培训', definition: '以医务人员教学、训练案例或能力评价为交付，区别于公众健康信息。', keywords: ['clinician training', 'medical education', '医务人员培训'] },
  { id: 'service.interoperability', name: '健康信息互操作', definition: '以健康信息的术语映射、跨系统交换、接口适配及一致性为交付。', keywords: ['interoperability', 'terminology mapping', '互操作', '术语映射'] },
];
export const CAPABILITIES: readonly Term[] = [
  { id: 'cap.retrieve', name: '检索', definition: '按查询从外部资料或数据库返回记录、文献或定位。', keywords: ['retrieve', 'search', '检索'] },
  { id: 'cap.extract', name: '提取', definition: '读取解析并提取可定位的文本或字段；定位不等于读取全文。', keywords: ['extract', 'parse', '提取'] },
  { id: 'cap.transform', name: '转换', definition: '清洗、转换、规范化、合并或关联数据。', keywords: ['transform', 'convert', 'merge', '转换'] },
  { id: 'cap.calculate', name: '计算', definition: '按明确公式、计数或基础统计得到数值及单位。', keywords: ['calculate', 'BMI', 'metric', '计算'] },
  { id: 'cap.analyze', name: '分析', definition: '执行领域或统计分析，交付分析产物。', keywords: ['analyze', 'analysis', '分析'] },
  { id: 'cap.predict', name: '预测', definition: '实际模型接口输出分类、概率、风险、性质或预测量。', keywords: ['predict', 'classify', '预测'] },
  { id: 'cap.localize', name: '定位', definition: '实际执行检测、定位、分割或配准并输出位置、掩膜或匹配。', keywords: ['segment', 'detect', 'register', '分割', '定位'] },
  { id: 'cap.simulate', name: '模拟', definition: '根据模型、参数和初始条件执行计算模拟或情景推演。', keywords: ['simulate', 'simulation', '模拟'] },
  { id: 'cap.design', name: '设计', definition: '形成实验、协议或行动候选；方案不等于已验证结论。', keywords: ['design', 'protocol', '设计'] },
  { id: 'cap.interact', name: '环境交互', definition: '改变授权环境状态或执行交互操作并返回回执；普通只读计算不归此类。', keywords: ['update', 'create appointment', '交互', '写入'] },
  { id: 'cap.verify', name: '核对', definition: '按预先明确的参考或约束核对产物；不自动推出科学或临床有效性。', keywords: ['validate', 'verify', '核对'] },
  { id: 'cap.report', name: '报告', definition: '从可追溯材料形成报告、可视化或来源关联。', keywords: ['report', 'visualize', '报告'] },
];
export const STAGES: readonly Term[] = [
  { id: 'stage.acquire', name: '获取', definition: '获取对象、状态、数据或资料。', keywords: ['retrieve', 'read', '获取'] },
  { id: 'stage.analyze', name: '分析', definition: '处理、解释、推断或模拟。', keywords: ['analyze', 'calculate', '分析'] },
  { id: 'stage.act', name: '行动', definition: '制定或执行行动与实验。', keywords: ['design', 'execute', '行动'] },
  { id: 'stage.evaluate', name: '评价', definition: '核对结果，依据反馈修订认识或状态。', keywords: ['verify', 'evaluate', '评价'] },
];
export const TAXONOMY = Object.freeze({ versions: TAXONOMY_VERSIONS, tasks: TASKS, capabilities: CAPABILITIES, stages: STAGES });
export const TAXONOMY_DIGEST = hash(stableJson(TAXONOMY));

/** 数据：标签维度；算法：只返回同一固定词表的合法术语。 */
export function terms(dimension: LabelDimension): readonly Term[] {
  return dimension === 'task' ? TASKS : dimension === 'cap' ? CAPABILITIES : STAGES;
}
/** 数据：标签 ID；算法：拒绝旧版已弃用 ID、伪造前缀和不在枚举中的标签。 */
export function validateLabelId(dimension: LabelDimension, id: string): void {
  assert(terms(dimension).some(term => term.id === id), `Unknown ${dimension} ID: ${id}`);
}
/** 数据：规范 ID；算法：按既有 tags 前缀输出，不增加 Inventory 字段。 */
export function tagFor(dimension: LabelDimension, id: string): string {
  validateLabelId(dimension, id);
  return dimension === 'task' ? 'task:' + id : dimension + ':' + id.slice(id.indexOf('.') + 1);
}
