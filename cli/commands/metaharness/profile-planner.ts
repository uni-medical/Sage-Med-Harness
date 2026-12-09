// LOCKED: false

import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { searchComponents } from '../search/search.js'
import { findEntry, entryIndexResult } from '../../core/catalog/entry-index.js'
import {loadCliEntryIndex as loadEntryIndex} from '../../core/catalog/cli-inventory.js'
import type { ComponentType, SearchReport, SearchResult, VerificationStatus } from '../../core/catalog/marketplace-types.js'
import { snapshotDigest as interfaceDigest } from '../../core/shared/snapshot-digest.js'
import type { EvidenceFieldConstraint } from './task-contract.js'

function planTrajectoryContext(plan: { task: unknown; mode: string; components: Array<{ entryId: string; sourceRevision?: string }> }) {
  return {
    schemaVersion: 1 as const,
    taskDigest: interfaceDigest(plan.task),
    planDigest: interfaceDigest({
      task: plan.task,
      mode: plan.mode,
      components: plan.components.map(c => ({ entryId: c.entryId, revision: c.sourceRevision ?? null })).sort((a, b) => a.entryId.localeCompare(b.entryId)),
    }),
  }
}

export type ProfileMode = 'all' | 'native' | 'ecosystem' | 'hybrid' | 'tooluniverse'

export interface ScientificTask {
  question: string
  domain?: string
  requiredCapabilities?: string[]
  capabilityRequirements?: Array<{
    id: string
    required: boolean
    evidenceFields: string[]
    fieldConstraints?: Record<string, EvidenceFieldConstraint>
    acceptableSources: string[]
    minComponents?: number
    independentCrossCheck?: boolean
    candidateEntryIds?: string[]
  }>
  inputs?: string[]
  outputs?: string[]
  constraints?: string[]
}

export interface CandidateCapability {
  candidateEntryIds?: string[]
  id: string
  query: string
  reason: string
  required: boolean
  evidenceFields: string[]
  fieldConstraints?: Record<string, EvidenceFieldConstraint>
  acceptableSources: string[]
  minComponents: number
  independentCrossCheck: boolean
}

export interface ProfileComponent {
  entryId: string
  type: ComponentType
  name: string
  provider: string
  verification: VerificationStatus
  installability: SearchResult['installability']
  score: number
  sourceRevision?: string
  installTarget?: string
  sourceRef?: string
  trust?: string
  installSource?: string
}

export interface ProfileCandidate {
  trajectoryContext?: ReturnType<typeof planTrajectoryContext>
  schemaVersion: 2
  kind: 'dsh-profile-candidate'
  id: string
  createdAt: string
  task: ScientificTask
  mode: ProfileMode
  selectionPolicy: 'best-single' | 'independent-provider-cross-check' | 'tooluniverse-plus-independent-cross-check'
  baseline: string[]
  capabilities: CandidateCapability[]
  candidates: Array<{ capability: CandidateCapability; matches: ProfileComponent[]; warnings: string[] }>
  components: ProfileComponent[]
  coverage: { required: number; covered: number; fraction: number; unresolved: string[] }
  candidateCoverage: { requiredCapabilities: number; capabilitiesWithCandidates: number; fraction: number; unresolved: string[] }
  evidenceCoverage: { requiredFields: number; verifiedFields: number; fraction: number; missingFields: string[] }
  verificationPlan: string[]
  unresolved: string[]
  sideEffects: 'none'
  nextSteps: string[]
}

interface CapabilityRule {
  id: string
  query: string
  reason: string
  terms: string[]
  required: boolean
}

const RULES: CapabilityRule[] = [
  { id: 'clinical_statistics', query: 'clinical trial adverse event severity statistics', reason: '队列统计、严重程度分布和回归模型', terms: ['bcg', 'corona', 'adverse event', '不良事件', '不良反应', 'severity', '严重程度', 'clinical trial', '临床试验', '统计', '生存分析', '流行病', '公共卫生'], required: false },
  { id: 'target_association', query: 'OpenTargets target associated diseases target disease evidence', reason: '靶点、疾病关联和遗传证据', terms: ['target', '靶点', 'disease association', '疾病关联', 'opentargets', 'gwas', 'causal gene', '因果基因'], required: false },
  { id: 'target_tractability', query: 'target tractability druggability structural biology', reason: '靶点可成药性、结构口袋和干预方式', terms: ['tractability', 'druggability', '可成药', '靶点成药性'], required: false },
  { id: 'genetic_constraint', query: 'gnomAD genetic constraint loss of function', reason: 'LoF 约束和人类遗传学反证', terms: ['gnomad', 'genetic constraint', 'loss of function', 'lof', '遗传约束', '生殖系'], required: false },
  { id: 'dependency_screen', query: 'DepMap target essentiality gene dependency', reason: '细胞系依赖性和 pan-cancer 判断', terms: ['depmap', 'dependency', 'essentiality', '细胞系', '依赖性', 'pan-cancer', '泛癌'], required: false },
  { id: 'literature_search', query: 'PubMed biomedical literature full text', reason: '论文检索、全文和反证证据', terms: ['paper', 'literature', 'pubmed', 'full text', '论文', '文献', '全文', '临床证据'], required: true },
  { id: 'abstract_reading', query: 'PubMed abstract reader fetch paper summary', reason: '论文摘要读取与记录提取', terms: ['abstract', '摘要', '读取摘要'], required: false },
  { id: 'citation_tracking', query: 'citation management reference tracking paper exploration', reason: '引用追踪、参考文献与引文管理', terms: ['citation', 'reference', 'bibliometric', '引用', '引文', '参考文献', '追踪引用', '引用树'], required: false },
  { id: 'evidence_review', query: 'systematic review evidence synthesis clinical guideline', reason: '系统综述、循证证据与指南梳理', terms: ['systematic review', 'evidence review', '综述', '循证', '证据综述'], required: false },
  { id: 'protein_structure', query: 'protein structure PDB AlphaFold', reason: 'PDB、AlphaFold 和 active/inactive 结构比较', terms: ['structure', 'pdb', 'alphafold', '结构', '蛋白', 'active', 'inactive'], required: false },
  { id: 'chemical_properties', query: 'PubChem compound properties QED ADMET', reason: '化合物身份、结构性质和 ADMET', terms: ['drug', 'compound', 'pubchem', 'admet', 'qed', '药物', '化合物', '毒性', 'bbb', '血脑屏障'], required: false },
  { id: 'molecular_docking', query: 'molecular docking compound similarity binding pocket', reason: '化合物相似性检索与分子对接', terms: ['docking', 'binding pocket', 'similarity', '分子对接', '结合口袋', '相似性'], required: false },
  { id: 'bbb_pharmacokinetics', query: 'blood brain barrier pharmacokinetics human CNS exposure', reason: 'BBB、药代动力学与实测人体中枢暴露', terms: ['bbb evidence', 'blood brain barrier', 'pharmacokinetics', 'human cns exposure', '血脑屏障证据', '人体中枢暴露'], required: false },
  { id: 'toxicity_prediction', query: 'ADMET-AI drug DILI hepatotoxicity prediction', reason: '化合物特异的 DILI 等毒性预测，并区分预测与实测', terms: ['dili', '肝毒性', '毒性预测', 'toxicity prediction', 'ml216'], required: false },
  { id: 'bioactivity_affinity', query: 'ChEMBL compound target Ki IC50 bioactivity', reason: '化合物特异的 Ki/IC50/EC50 和受体亚型选择性', terms: ['ki', 'ic50', 'ec50', 'affinity', 'potency', 'selectivity', '亲和力', '效力', '选择性', 'nolasiban'], required: false },
  { id: 'pharmacology_direction', query: 'ChEMBL drug mechanism action type agonist antagonist', reason: '激动剂/拮抗剂方向和机制证据', terms: ['agonist', 'antagonist', 'mechanism', 'pharmacology', '激动剂', '拮抗剂', '药理', '机制'], required: false },
  { id: 'single_cell', query: 'Scanpy single cell quality control clustering marker', reason: '单细胞质控、聚类和 marker 分析', terms: ['single cell', 'scrna', 'scanpy', '单细胞', '质控', '聚类', 'marker'], required: false },
  { id: 'cell_type_annotation', query: 'single cell RNA-seq cell type annotation', reason: '单细胞细胞类型注释', terms: ['cell type', 'cell-type', '细胞类型', '细胞注释'], required: false },
  { id: 'differential_expression', query: 'differential expression RNA-seq DESeq2 enrichment pathway', reason: '差异表达、通路富集与转录组分析', terms: ['differential expression', 'deseq', 'enrichment', '差异表达', '富集分析', '基因集富集', '功能富集'], required: false },
  { id: 'spatial_transcriptomics', query: 'spatial transcriptomics imputation uncertainty', reason: '空间转录组缺失值估计和不确定性', terms: ['spatial', 'spatial transcriptomics', 'tissue', '空间', '转录组', '缺失值', '不确定性'], required: false },
  { id: 'medical_imaging', query: 'medical imaging DICOM NIfTI segmentation radiology', reason: '医学影像分割与放射影像分析', terms: ['medical imaging', 'dicom', 'nifti', 'segmentation', 'radiology', '医学影像', '影像分割', '放射'], required: false },
  { id: 'pathology_wsi', query: 'pathology whole slide image WSI histology analysis', reason: '病理全切片图像与组织学分析', terms: ['pathology', 'whole slide', 'wsi', 'histology', '病理', '全切片'], required: false },
  { id: 'ehr_fhir', query: 'electronic health record EHR FHIR clinical data', reason: '电子病历与 FHIR 临床数据读取', terms: ['ehr', 'fhir', 'electronic health record', '电子病历', '病历'], required: false },
  { id: 'variant_interpretation', query: 'genetic variant functional interpretation', reason: '变异功能解释和调控影响', terms: ['variant', 'mutation', 'alphagenome', '变异', '突变', '功能解释'], required: false },
  { id: 'clinical_variant_interpretation', query: 'ClinVar gnomAD ClinGen ACMG variant interpretation', reason: '临床变异分类、群体频率和 ACMG/ClinGen 证据整合', terms: ['clinvar', 'clingen', 'acmg', 'cftr', 'allele frequency', 'pathogenic variant', '临床变异', '致病变异', '致病性', '变异注释'], required: false },
  { id: 'pharmacogenomics', query: 'PharmGKB CPIC FDA pharmacogenomic drug recommendation', reason: '基因型到药物表型、指南和临床用药建议', terms: ['pharmgkb', 'cpic', 'pharmacogen', 'pharmacogenomics', 'genotype phenotype', 'clopidogrel', 'cyp2c19', '药物基因组', '基因型', '用药建议'], required: false },
  { id: 'pharmacogenomic_allele_mapping', query: 'PharmVar CYP2C19 rsID star allele variant function', reason: '变异位点到药物基因组 star allele 及功能的映射', terms: ['star allele', 'pharmvar', 'rs4244285', 'cyp2c19*2', 'diplotype', '星号等位基因'], required: false },
  { id: 'metabolizer_phenotype', query: 'CPIC CYP2C19 metabolizer phenotype allele function activity score', reason: '等位基因功能到代谢者表型的映射', terms: ['metabolizer phenotype', 'metabolizer', 'activity score', 'poor metabolizer', 'intermediate metabolizer', '代谢者表型'], required: false },
  { id: 'pharmacogenomic_guideline', query: 'CPIC CYP2C19 clopidogrel guideline recommendation PCI', reason: 'CPIC 药物基因组临床实践指南建议', terms: ['cpic', 'guideline recommendation', 'guideline', 'guidelines', '指南建议'], required: false },
  { id: 'pharmacogenomic_drug_label', query: 'FDA CYP2C19 clopidogrel pharmacogenomic drug label', reason: 'FDA 药品标签中的药物基因组证据', terms: ['fda label', 'drug label', 'pharmacogenomic biomarker', '药品标签'], required: false },
  { id: 'variant_population_frequency', query: 'gnomAD rsID variant population allele frequency', reason: '目标变异的群体等位基因频率与人群分层', terms: ['population allele frequency', 'allele frequency', 'population frequency', 'gnomad', '群体频率'], required: false },
  { id: 'clinical_outcome_evidence', query: 'clopidogrel PCI P2Y12 alternative therapy clinical outcomes randomized trial', reason: '替代 P2Y12 策略的临床结局与对照证据', terms: ['clinical outcome', 'outcome evidence', 'alternative p2y12', 'alternative therapy', 'pci', 'tailor-pci', '临床结局', '替代治疗'], required: false },
]

const VERIFICATION_RANK: Record<VerificationStatus, number> = {
  'provider-verified': 5,
  'runtime-tested': 4,
  'source-reviewed': 3,
  listed: 2,
  unverified: 1,
}

function normalize(value: string): string {
  return value.toLocaleLowerCase('en-US')
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16)
}

function inferCapabilities(task: ScientificTask, policy: 'task-only' | 'legacy-with-literature' = 'task-only'): CandidateCapability[] {
  if (task.capabilityRequirements !== undefined && task.capabilityRequirements.length > 0) {
    return task.capabilityRequirements.map(requirement => {
      const rule = RULES.find(item => item.id === requirement.id)
      return {
        id: requirement.id,
        query: rule?.query ?? requirement.id.replaceAll('_', ' '),
        reason: rule?.reason ?? '任务契约指定能力',
        required: requirement.required,
        evidenceFields: [...requirement.evidenceFields],
        acceptableSources: [...requirement.acceptableSources],
        minComponents: requirement.minComponents ?? 1,
        independentCrossCheck: requirement.independentCrossCheck ?? false,
        ...(requirement.candidateEntryIds === undefined ? {} : { candidateEntryIds: [...requirement.candidateEntryIds] }),
        ...(requirement.fieldConstraints === undefined ? {} : { fieldConstraints: structuredClone(requirement.fieldConstraints) }),
      }
    })
  }
  if (task.requiredCapabilities !== undefined && task.requiredCapabilities.length > 0) {
    return task.requiredCapabilities.map(id => {
      const rule = RULES.find(item => item.id === id)
      return rule === undefined
        ? { id, query: id.replaceAll('_', ' '), reason: '用户指定能力', required: true, evidenceFields: [], acceptableSources: [], minComponents: 1, independentCrossCheck: false }
        : { id: rule.id, query: rule.query, reason: rule.reason, required: true, evidenceFields: [], acceptableSources: [], minComponents: 1, independentCrossCheck: false }
    })
  }
  const text = normalize([task.question, ...(task.inputs ?? []), ...(task.outputs ?? []), ...(task.constraints ?? [])].join(' '))
  const pharmacogenomicContext = /cpic|pharmgkb|pharmacogen|clopidogrel|cyp2c19/.test(text)
  const explicitMendelianInterpretation = /acmg|pathogenic|clinvar|clingen|mendelian|致病|临床变异分类/.test(text)
  const selected = RULES.filter(rule => rule.terms.some(term => text.includes(normalize(term)))
    && !(rule.id === 'clinical_variant_interpretation' && pharmacogenomicContext && !explicitMendelianInterpretation))
  if (!selected.length && policy === 'task-only') return [{id:'unresolved-task',query:task.question,reason:'Task requires an explicit capability contract; no rule matched.',required:true,evidenceFields:[],acceptableSources:[],minComponents:1,independentCrossCheck:false}]
  const capabilities = selected.length > 0 ? selected : [RULES.find(rule => rule.id === 'literature_search')!]
  if (policy === 'legacy-with-literature' && !capabilities.some(rule => rule.id === 'literature_search')) capabilities.push(RULES.find(rule => rule.id === 'literature_search')!)
  return capabilities.map(rule => ({ id: rule.id, query: rule.query, reason: rule.reason, required: true, evidenceFields: [], acceptableSources: [], minComponents: 1, independentCrossCheck: false }))
}

function component(result: SearchResult): ProfileComponent {
  const metadata = result.metadata ?? {}
  return {
    entryId: result.id,
    type: result.type,
    name: result.name,
    provider: result.provider,
    verification: result.verification,
    installability: result.installability,
    score: result.score,
    ...(metadata.revision === undefined ? {} : { sourceRevision: metadata.revision }),
    ...(metadata.installTarget === undefined ? {} : { installTarget: metadata.installTarget }),
    ...(metadata.sourceRef === undefined ? {} : { sourceRef: metadata.sourceRef }),
    ...(metadata.entryTrust === undefined ? {} : { trust: metadata.entryTrust }),
    ...(result.installSource === undefined ? {} : { installSource: result.installSource }),
  }
}

function rankMatches(results: SearchResult[]): ProfileComponent[] {
  return results
    .map(component)
    // Relevance is the primary routing signal. Verification and installation
    // readiness break ties; a provider-wide badge must not outweigh a better
    // task match from another part of the ecosystem.
    .sort((a, b) => (b.score - a.score) || (VERIFICATION_RANK[b.verification] - VERIFICATION_RANK[a.verification]) || a.entryId.localeCompare(b.entryId))
}

function rankComponents(results: ProfileComponent[]): ProfileComponent[] {
  return [...results].sort((a, b) => (b.score - a.score) || (VERIFICATION_RANK[b.verification] - VERIFICATION_RANK[a.verification]) || a.entryId.localeCompare(b.entryId))
}

function isToolUniverseIdentity(provider: string, source = '', metadata: Record<string, string> = {}): boolean {
  const identity = `${provider} ${source} ${metadata.componentId ?? ''} ${metadata.entryProvider ?? ''}`.toLocaleLowerCase('en-US')
  return identity.includes('tooluniverse') || identity.includes('mims-harvard')
}

function isToolUniverse(result: SearchResult): boolean {
  return isToolUniverseIdentity(result.provider, result.source, result.metadata)
}

function supportsCapability(result: SearchResult, capabilityId: string): boolean {
  if (capabilityId === 'unresolved-task') return false
  if (capabilityId !== 'toxicity_prediction') return true
  const tasks = result.standardized?.capabilities.map(capability => capability.task.toLowerCase()) ?? []
  if (tasks.length > 0) return tasks.some(task => task.includes('prediction'))
  return /predict/i.test(`${result.name} ${result.description}`)
}

export interface PlanOptions {
  capabilityInference?: 'task-only' | 'legacy-with-literature'
  mode?: ProfileMode
  limit?: number
  search?: (query: string, options?: { types?: ComponentType[]; limit?: number }) => Promise<SearchReport>
  resolveEntry?: (entryId: string) => Promise<SearchResult | undefined>
}

export async function planProfile(task: ScientificTask, options: PlanOptions = {}): Promise<ProfileCandidate> {
  const question = task.question.trim()
  if (question.length < 2) throw new Error('task question must contain at least 2 characters')
  if (options.capabilityInference !== undefined && !['task-only','legacy-with-literature'].includes(options.capabilityInference)) throw Error('invalid capability inference policy')
  const capabilities = inferCapabilities(task, options.capabilityInference)
  const searcher = options.search ?? searchComponents
  const limit = options.limit ?? 5
  const mode = options.mode ?? 'all'
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('profile plan limit must be between 1 and 20')
  const candidates = []
  let pinnedIndex: ReturnType<typeof loadEntryIndex> | undefined
  const resolveEntry = options.resolveEntry ?? (async (id: string): Promise<SearchResult | undefined> => {
    pinnedIndex ??= loadEntryIndex()
    const entry = findEntry(await pinnedIndex, id)
    if (!entry) return undefined
    const {editedSearchResults, loadEntryEditPolicy} = await import('../../core/catalog/entry-edit-policy.js')
    return editedSearchResults([entryIndexResult(entry)], await loadEntryEditPolicy())[0]
  })
  for (const capability of capabilities) {
    // Search beyond the displayed limit because mode and capability filtering
    // can otherwise hide viable independent providers below ToolUniverse hits.
    const report: SearchReport = capability.candidateEntryIds === undefined
      ? await searcher(capability.query, { types: ['mcp', 'skill', 'cli', 'dsh-plugin'], limit: Math.max(limit * 4, 20) })
      : { query: capability.query, types: ['mcp', 'skill', 'cli', 'dsh-plugin'], warnings: [], results: (await Promise.all([...new Set(capability.candidateEntryIds)].map(resolveEntry))).filter((item): item is SearchResult => item !== undefined && capability.candidateEntryIds!.includes(item.id)) }
    const eligible = report.results.filter(result => supportsCapability(result, capability.id))
    const tooluniverseMatches = rankMatches(eligible.filter(isToolUniverse))
    const independentMatches = rankMatches(eligible.filter(result => !isToolUniverse(result)))
    const scoped = mode === 'tooluniverse' ? tooluniverseMatches : mode === 'native' ? independentMatches : rankMatches(eligible)
    const matches = mode === 'hybrid'
      ? [...tooluniverseMatches.slice(0, limit), ...independentMatches.slice(0, limit)].filter((item, index, all) => all.findIndex(other => other.entryId === item.entryId) === index)
      : scoped.slice(0, limit)
    candidates.push({ capability, matches, warnings: report.warnings.map(warning => `${warning.provider}: ${warning.message}`) })
  }
  const componentMap = new Map<string, ProfileComponent>()
  // The candidate list retains alternatives; task contracts can require several
  // complementary components for one capability. Hybrid additionally selects
  // one component from each provider side for independent cross-checking.
  for (const group of candidates) {
    const need = mode === 'hybrid' || (mode !== 'tooluniverse' && group.capability.independentCrossCheck)
      ? Math.max(2, group.capability.minComponents)
      : Math.max(1, group.capability.minComponents)
    const selected = mode === 'hybrid'
      ? [group.matches.find(match => isToolUniverseIdentity(match.provider)), group.matches.find(match => !isToolUniverseIdentity(match.provider))].filter((match): match is ProfileComponent => match !== undefined)
      : group.capability.independentCrossCheck && mode !== 'tooluniverse'
        ? group.matches.filter((match, index, matches) => matches.findIndex(other => other.provider === match.provider) === index).slice(0, need)
        : []
    for (const match of group.matches) {
      if (selected.length >= need) break
      if (!selected.some(item => item.entryId === match.entryId)) selected.push(match)
    }
    for (const match of selected) {
      const existing = componentMap.get(match.entryId)
      if (existing === undefined || VERIFICATION_RANK[match.verification] > VERIFICATION_RANK[existing.verification]) componentMap.set(match.entryId, match)
    }
  }
  const unresolved = candidates.filter(group => group.capability.required && !group.matches.some(match => match.installability !== 'unsupported')).map(group => group.capability.id)
  const required = capabilities.filter(capability => capability.required).length
  const covered = required - unresolved.length
  const withCandidates = candidates.filter(group => group.capability.required && group.matches.length > 0).length
  const noCandidates = candidates.filter(group => group.capability.required && group.matches.length === 0).map(group => group.capability.id)
  const requiredEvidenceFields = capabilities.filter(capability => capability.required).flatMap(capability => capability.evidenceFields.map(field => `${capability.id}.${field}`))
  const plan: ProfileCandidate = {
    schemaVersion: 2,
    kind: 'dsh-profile-candidate',
    id: `profile-${digest({ task, mode, capabilities })}`,
    createdAt: new Date().toISOString(),
    task: { ...task, question },
    mode,
    selectionPolicy: mode === 'hybrid' ? 'tooluniverse-plus-independent-cross-check' : mode === 'all' && capabilities.some(capability => capability.independentCrossCheck) ? 'independent-provider-cross-check' : 'best-single',
    baseline: mode === 'native' || mode === 'all' ? [] : ['tooluniverse:frozen-baseline'],
    capabilities,
    candidates,
    components: [...componentMap.values()].sort((a, b) => a.entryId.localeCompare(b.entryId)),
    coverage: { required, covered, fraction: required === 0 ? 1 : covered / required, unresolved },
    candidateCoverage: { requiredCapabilities: required, capabilitiesWithCandidates: withCandidates, fraction: required === 0 ? 1 : withCandidates / required, unresolved: noCandidates },
    evidenceCoverage: { requiredFields: requiredEvidenceFields.length, verifiedFields: 0, fraction: requiredEvidenceFields.length === 0 ? 0 : 0, missingFields: requiredEvidenceFields },
    verificationPlan: [
      'inspect candidate sources and immutable revisions',
      'dry-run every install target without changing the user Profile',
      'install each selected component into an isolated provider',
      'run initialize/tools-list or CLI smoke verification',
      'run a task fixture and deterministic scientific verifier',
      'write installation receipts, Profile lockfile, and claim-level provenance',
    ],
    unresolved,
    sideEffects: 'none',
    nextSteps: [
      'Review the candidate components and unresolved capabilities',
      'Run install qualification only after the candidate Profile is accepted',
      'Generate a qualified Profile with exact revisions and verification receipts',
    ],
  }
  if (mode === 'hybrid') plan.nextSteps.unshift('Preserve ToolUniverse or another frozen baseline and add independent cross-check providers')
  plan.trajectoryContext = planTrajectoryContext(plan)
  return plan
}

export async function writeProfilePlan(plan: ProfileCandidate, path: string): Promise<void> {
  await writeFile(path, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
}
