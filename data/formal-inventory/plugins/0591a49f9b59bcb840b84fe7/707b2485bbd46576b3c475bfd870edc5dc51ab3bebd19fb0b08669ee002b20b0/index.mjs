// LOCKED: false
// LOCKED: false
import { randomUUID } from 'node:crypto';

export const name = 'acmg-rule-orchestrator';
export const inject = ['systemPrompt'];

const PREFIX = 'acmgRuleOrchestrator';

// 文献依赖规则（原文 7 条）
export const LITERATURE_RULES = Object.freeze([
  'PVS1_RNA',
  'PS2_PM6',
  'PS3',
  'PS4',
  'PM3',
  'PP1',
  'PP4',
]);

// 文献非依赖规则（原文 13 条自动化规则中可确定性判定的部分）
export const LITERATURE_INDEPENDENT_RULES = Object.freeze([
  'BA1',
  'BS1',
  'PM2_Supporting',
  'PP2',
  'BP4',
  'PP3',
  'PM4',
  'BP7',
]);

export const STRENGTHS = Object.freeze([
  'VeryStrong',
  'Strong',
  'Moderate',
  'Supporting',
]);

const CLASSIFICATIONS = Object.freeze([
  'Pathogenic',
  'Likely pathogenic',
  'Uncertain significance',
  'Likely benign',
  'Benign',
]);

// 原文采用的 REVEL 校准区间（Pejaver 2022 / ClinGen PP3-BP4）。
// 左闭右开，除最后一段外；返回 null 表示落入不确定区间，不应用规则。
// 说明（对应评审 F7）：论文正文给出的 PP3 支持段下界为 0.644、中段为 0.773，
// 而同页正文另一处写作 [0.644, 0.73)。本实现采用 Pejaver 2022 原始校准值与
// ClinGen SVI 建议的 [0.644, 0.773)，并把论文中的 0.73 视为预印本笔误；
// 差异只影响 0.73 <= REVEL < 0.773 的样本（本实现为 PP3_Supporting，笔误版为 PP3_Moderate），
// 该差异在 limitations 中记录，未擅自放宽或收紧其他边界。
export const REVEL_BANDS = Object.freeze([
  { upper: 0.003, upperInclusive: true, rule: 'BP4', strength: 'VeryStrong' },
  { upper: 0.016, upperInclusive: true, rule: 'BP4', strength: 'Strong' },
  { upper: 0.183, upperInclusive: true, rule: 'BP4', strength: 'Moderate' },
  { upper: 0.290, upperInclusive: true, rule: 'BP4', strength: 'Supporting' },
  { lower: 0.644, lowerInclusive: true, upper: 0.773, upperInclusive: false, rule: 'PP3', strength: 'Supporting' },
  { lower: 0.773, lowerInclusive: true, upper: 0.932, upperInclusive: false, rule: 'PP3', strength: 'Moderate' },
  { lower: 0.932, lowerInclusive: true, upper: Infinity, upperInclusive: true, rule: 'PP3', strength: 'Strong' },
]);

// 原文 PS4 阈值：敏感优先与特异优先两套
export const PS4_THRESHOLDS = Object.freeze({
  sensitive: Object.freeze({ Supporting: 1, Moderate: 2, Strong: 4 }),
  specific: Object.freeze({ Supporting: 2, Moderate: 4, Strong: 16 }),
});

// 每个单规则单元的提示侧证据要点（通用证据处理指引，不含单篇文献解读方向）。
const RULE_FOCUS = Object.freeze({
  PVS1_RNA: '结合 SpliceAI 与文献 RNA 证据，判断是否应用 PVS1(RNA)。',
  PS2_PM6: '仅在明确已执行基因检测并确认新发/父母来源时判定 PS2 或 PM6；不得由表型推断基因型。',
  PS3: '仅在功能实验有文字结果且方向为 damaging 时判定 PS3；仅有图内结果不得应用。',
  PS4: '按敏感优先（1/2/4）或特异优先（2/4/16）的病例计数阈值判定 PS4。',
  PM3: '仅在反式相位已确认时判定 PM3；相位未确认时只记录计数。',
  PP1: '按受累与未受累亲属的共分离计数判定 PP1；存在未受累携带者时不支持共分离。',
  PP4: '仅在表型高度特异且与基因-疾病关联一致时判定 PP4。',
});

function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} must be a finite number`);
  }
}

function assertNonNegativeInteger(value, label) {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

/**
 * 文献非依赖分支：等位基因频率判定。
 * 原文：MAF > 5% 应用 BA1；MAF > 1% 应用 BS1；MAF <= 0.5% 应用 PM2_Supporting。
 * 输入为小数频率（0.05 表示 5%）。边界按原文严格不等号处理：
 * 5% 不满足 > 5%（不判 BA1），但满足 > 1%，因此判 BS1。
 */
export function classifyAlleleFrequency(maf) {
  assertFiniteNumber(maf, 'maf');
  if (maf < 0 || maf > 1) {
    throw new RangeError('maf must be within [0, 1]');
  }
  if (maf > 0.05) {
    return { rule: 'BA1', strength: 'StandAlone' };
  }
  if (maf > 0.01) {
    return { rule: 'BS1', strength: 'Strong' };
  }
  if (maf <= 0.005) {
    return { rule: 'PM2_Supporting', strength: 'Supporting' };
  }
  return null;
}

/**
 * 文献非依赖分支：REVEL 校准区间判定。
 * 返回 { rule, strength } 或 null（不确定区间）。
 */
export function classifyRevel(revel) {
  assertFiniteNumber(revel, 'revel');
  if (revel < 0 || revel > 1) {
    throw new RangeError('revel must be within [0, 1]');
  }
  for (const band of REVEL_BANDS) {
    const lowerOk = band.lower === undefined
      ? true
      : band.lowerInclusive === false
        ? revel > band.lower
        : revel >= band.lower;
    const upperOk = band.upper === Infinity
      ? true
      : band.upperInclusive === true
        ? revel <= band.upper
        : revel < band.upper;
    if (lowerOk && upperOk) {
      return { rule: band.rule, strength: band.strength };
    }
  }
  return null;
}

/**
 * 文献非依赖分支：SpliceAI 判定。
 * 原文：内含子与外显子变异均以 >= 0.2 应用 PP3；外显子同义变异 SpliceAI < 0.2 应用 BP7。
 */
export function classifySpliceAi({ score, isExonicSynonymous = false } = {}) {
  assertFiniteNumber(score, 'score');
  if (score < 0 || score > 1) {
    throw new RangeError('score must be within [0, 1]');
  }
  if (typeof isExonicSynonymous !== 'boolean') {
    throw new TypeError('isExonicSynonymous must be a boolean');
  }
  if (score >= 0.2) {
    return { rule: 'PP3', strength: 'Supporting' };
  }
  if (isExonicSynonymous) {
    return { rule: 'BP7', strength: 'Supporting' };
  }
  return null;
}

/**
 * 文献非依赖分支：基因错义约束判定（gnomAD v2 约束 Z 分数 >= 3.09 应用 PP2）。
 */
export function classifyMissenseConstraint({ missenseZ, isMissense } = {}) {
  assertFiniteNumber(missenseZ, 'missenseZ');
  if (typeof isMissense !== 'boolean') {
    throw new TypeError('isMissense must be a boolean');
  }
  if (isMissense && missenseZ >= 3.09) {
    return { rule: 'PP2', strength: 'Supporting' };
  }
  return null;
}

/**
 * 文献非依赖分支：框内长度改变判定（PM4）。
 */
export function classifyInFrameChange({ isInFrameLengthChange } = {}) {
  if (typeof isInFrameLengthChange !== 'boolean') {
    throw new TypeError('isInFrameLengthChange must be a boolean');
  }
  if (isInFrameLengthChange) {
    return { rule: 'PM4', strength: 'Moderate' };
  }
  return null;
}

/**
 * 文献依赖分支：PS4 阈值判定。
 * 原文：敏感优先 Supporting>=1, Moderate>=2, Strong>=4；
 * 特异优先 Supporting>=2, Moderate>=4, Strong>=16。
 */
export function classifyPs4ProbandCount(probandCount, { profile = 'sensitive' } = {}) {
  assertNonNegativeInteger(probandCount, 'probandCount');
  const table = PS4_THRESHOLDS[profile];
  if (!table) {
    throw new RangeError(`unknown PS4 profile: ${profile}`);
  }
  if (probandCount >= table.Strong) {
    return { rule: 'PS4', strength: 'Strong' };
  }
  if (probandCount >= table.Moderate) {
    return { rule: 'PS4', strength: 'Moderate' };
  }
  if (probandCount >= table.Supporting) {
    return { rule: 'PS4', strength: 'Supporting' };
  }
  return null;
}

/**
 * 文献依赖分支：共分离计数判定（PP1）。
 * 原文未给出通用阈值，仅说明需按 ClinGen PP1/BS4 建议计数受影响与未受影响亲属。
 * 这里只做计数与一致性校验，不臆造强度阈值；strength 由调用方按知识库给出。
 */
export function summarizeCosegregation({ affectedCarriers, unaffectedCarriers } = {}) {
  assertNonNegativeInteger(affectedCarriers, 'affectedCarriers');
  assertNonNegativeInteger(unaffectedCarriers, 'unaffectedCarriers');
  const total = affectedCarriers + unaffectedCarriers;
  return {
    affectedCarriers,
    unaffectedCarriers,
    totalInformativeMeioses: total,
    hasInformativeData: total > 0,
    contradictsCosegregation: unaffectedCarriers > 0,
  };
}

/**
 * 文献依赖分支：PM3 计数判定。
 * 原文指出模型主要错误是数错携带目标变异的患者数，因此这里只做计数校验；
 * 相位未确认时不得判 PM3（反幻觉约束）。
 */
export function summarizeInTrans({ probandCount, phaseConfirmed } = {}) {
  assertNonNegativeInteger(probandCount, 'probandCount');
  if (typeof phaseConfirmed !== 'boolean') {
    throw new TypeError('phaseConfirmed must be a boolean');
  }
  return {
    probandCount,
    phaseConfirmed,
    eligibleForPM3: phaseConfirmed && probandCount > 0,
  };
}

/**
 * 文献依赖分支：PVS1(RNA) 判定。
 * 原文以 SpliceAI 与文献 RNA 证据结合；这里只做输入完整性校验与证据合并。
 */
export function summarizeRnaEvidence({ spliceAiScore, literatureSupportsAberrantSplicing } = {}) {
  assertFiniteNumber(spliceAiScore, 'spliceAiScore');
  if (spliceAiScore < 0 || spliceAiScore > 1) {
    throw new RangeError('spliceAiScore must be within [0, 1]');
  }
  if (typeof literatureSupportsAberrantSplicing !== 'boolean') {
    throw new TypeError('literatureSupportsAberrantSplicing must be a boolean');
  }
  return {
    spliceAiScore,
    literatureSupportsAberrantSplicing,
    predictionConcordant: (spliceAiScore >= 0.2) === literatureSupportsAberrantSplicing,
  };
}

/**
 * 文献依赖分支：PS2/PM6 判定。
 * 原文强调必须明确基因检测已执行，禁止由表型推断基因型。
 */
export function summarizeDeNovo({ genotypeTested, isDeNovo, confirmedParentage } = {}) {
  if (typeof genotypeTested !== 'boolean') {
    throw new TypeError('genotypeTested must be a boolean');
  }
  if (typeof isDeNovo !== 'boolean') {
    throw new TypeError('isDeNovo must be a boolean');
  }
  if (typeof confirmedParentage !== 'boolean') {
    throw new TypeError('confirmedParentage must be a boolean');
  }
  if (!genotypeTested) {
    return { eligible: false, reason: 'genotype-not-tested' };
  }
  if (!isDeNovo) {
    return { eligible: false, reason: 'not-de-novo' };
  }
  return {
    eligible: true,
    rule: confirmedParentage ? 'PS2' : 'PM6',
    strength: confirmedParentage ? 'Strong' : 'Moderate',
  };
}

/**
 * 文献依赖分支：PP4 判定。
 * 原文要求表型特异性与基因-疾病关联一致；这里只做一致性校验。
 */
export function summarizePhenotypeSpecificity({ phenotypeMatchesGeneDisease, phenotypeIsSpecific } = {}) {
  if (typeof phenotypeMatchesGeneDisease !== 'boolean') {
    throw new TypeError('phenotypeMatchesGeneDisease must be a boolean');
  }
  if (typeof phenotypeIsSpecific !== 'boolean') {
    throw new TypeError('phenotypeIsSpecific must be a boolean');
  }
  return {
    eligible: phenotypeMatchesGeneDisease && phenotypeIsSpecific,
    rule: 'PP4',
    strength: 'Supporting',
  };
}

/**
 * 文献依赖分支：PS3 判定。
 * 原文指出功能实验结果若仅以图形式呈现则模型无法解读；这里只做证据形态校验。
 */
export function summarizeFunctionalEvidence({ hasTextualResult, hasFigureOnlyResult, direction } = {}) {
  if (typeof hasTextualResult !== 'boolean') {
    throw new TypeError('hasTextualResult must be a boolean');
  }
  if (typeof hasFigureOnlyResult !== 'boolean') {
    throw new TypeError('hasFigureOnlyResult must be a boolean');
  }
  if (direction !== 'damaging' && direction !== 'neutral' && direction !== 'unknown') {
    throw new RangeError('direction must be damaging, neutral or unknown');
  }
  return {
    eligible: hasTextualResult && direction === 'damaging',
    rule: 'PS3',
    strength: 'Supporting',
    unreadableFigureOnly: hasFigureOnlyResult && !hasTextualResult,
  };
}

const PATHOGENIC_RULES = new Set([
  'PVS1_RNA',
  'PVS1',
  'PS2_PM6',
  'PS2',
  'PM6',
  'PS3',
  'PS4',
  'PM3',
  'PP1',
  'PP4',
  'PM4',
  'PP2',
  'PP3',
  'PM2_Supporting',
  'PM2',
]);

const BENIGN_RULES = new Set([
  'BA1',
  'BS1',
  'BS2',
  'BS3',
  'BS4',
  'BP1',
  'BP2',
  'BP3',
  'BP4',
  'BP5',
  'BP6',
  'BP7',
]);

function assertSingleApplication(application) {
  if (!application || typeof application !== 'object') {
    throw new TypeError('each rule application must be an object');
  }
  if (typeof application.rule !== 'string' || application.rule.length === 0) {
    throw new TypeError(`invalid rule application: ${JSON.stringify(application)}`);
  }
  if (!PATHOGENIC_RULES.has(application.rule) && !BENIGN_RULES.has(application.rule)) {
    throw new RangeError(`unsupported rule in aggregation: ${application.rule}`);
  }
  if (!STRENGTHS.includes(application.strength) && application.strength !== 'StandAlone') {
    throw new TypeError(`invalid strength in rule application: ${JSON.stringify(application)}`);
  }
}

/**
 * 两臂结果聚合：按 ACMG/AMP 2015 Table 5 组合规则给出分类。
 *
 * 与旧实现的差别：旧实现把强度当权重求和（VeryStrong=8/Strong=4/Moderate=2/Supporting=1），
 * 导致 BS1(Strong) + BP4(Supporting) 被算成 VUS。按 Table 5，1 条 Strong 良性证据
 * 加 1 条 Supporting 良性证据应聚合为 Likely benign，因此这里改为计数式组合规则。
 *
 * 良性侧强度归并（原文临床分类只区分 Stand-alone/Strong/Supporting）：
 * BP4_VeryStrong 归并为 Strong，BP4_Moderate 归并为 Supporting（保守，不夸大良性证据）。
 * 致病与良性两侧同时成立时视为证据冲突，输出 Uncertain significance 并在 conflicting 标记。
 */
export function aggregateClassification(ruleApplications) {
  if (!Array.isArray(ruleApplications)) {
    throw new TypeError('ruleApplications must be an array');
  }
  const pathogenic = { veryStrong: 0, strong: 0, moderate: 0, supporting: 0 };
  const benign = { standAlone: false, strong: 0, supporting: 0 };
  const applied = [];
  for (const application of ruleApplications) {
    assertSingleApplication(application);
    const { rule, strength } = application;
    applied.push({ rule, strength });
    if (rule === 'BA1' || strength === 'StandAlone') {
      benign.standAlone = true;
      continue;
    }
    if (PATHOGENIC_RULES.has(rule)) {
      if (strength === 'VeryStrong') pathogenic.veryStrong += 1;
      else if (strength === 'Strong') pathogenic.strong += 1;
      else if (strength === 'Moderate') pathogenic.moderate += 1;
      else pathogenic.supporting += 1;
      continue;
    }
    if (strength === 'Strong' || strength === 'VeryStrong') benign.strong += 1;
    else benign.supporting += 1;
  }

  const { veryStrong, strong, moderate, supporting } = pathogenic;
  let pathogenicVerdict = 'Uncertain significance';
  if (strong >= 2) {
    pathogenicVerdict = 'Pathogenic';
  } else if (veryStrong >= 1) {
    if (
      strong >= 1
      || moderate >= 2
      || (moderate >= 1 && supporting >= 1)
      || supporting >= 2
    ) {
      pathogenicVerdict = 'Pathogenic';
    } else if (moderate >= 1) {
      pathogenicVerdict = 'Likely pathogenic';
    }
  } else if (strong >= 1) {
    if (moderate >= 3) {
      pathogenicVerdict = 'Pathogenic';
    } else if (moderate >= 2) {
      pathogenicVerdict = supporting >= 2 ? 'Pathogenic' : 'Likely pathogenic';
    } else if (moderate >= 1) {
      pathogenicVerdict = supporting >= 4 ? 'Pathogenic' : 'Likely pathogenic';
    } else if (supporting >= 2) {
      pathogenicVerdict = 'Likely pathogenic';
    }
  } else if (moderate >= 3) {
    pathogenicVerdict = 'Likely pathogenic';
  } else if (moderate >= 2 && supporting >= 2) {
    pathogenicVerdict = 'Likely pathogenic';
  } else if (moderate >= 1 && supporting >= 4) {
    pathogenicVerdict = 'Likely pathogenic';
  }

  let benignVerdict = 'Uncertain significance';
  if (benign.standAlone || benign.strong >= 2) {
    benignVerdict = 'Benign';
  } else if (benign.strong >= 1 && benign.supporting >= 1) {
    benignVerdict = 'Likely benign';
  } else if (benign.supporting >= 2) {
    benignVerdict = 'Likely benign';
  }

  let classification = 'Uncertain significance';
  let conflicting = false;
  if (pathogenicVerdict !== 'Uncertain significance' && benignVerdict !== 'Uncertain significance') {
    conflicting = true;
  } else {
    classification = pathogenicVerdict !== 'Uncertain significance' ? pathogenicVerdict : benignVerdict;
  }
  if (!CLASSIFICATIONS.includes(classification)) {
    throw new Error('internal classification error');
  }
  return { classification, pathogenic, benign, conflicting, applied };
}

function decisionSignature(unit) {
  const output = unit && unit.output;
  if (!output || typeof output !== 'object') return null;
  if (typeof output.applied === 'boolean') return `applied:${output.applied}`;
  if (typeof output.classification === 'string') return `classification:${output.classification}`;
  if (typeof output.decision === 'string') return `decision:${output.decision}`;
  const keys = Object.keys(output).sort();
  return `output:${JSON.stringify(output, keys)}`;
}

// 只允许通用证据处理指引；出现单篇文献定位、图注或具体变异结论时拒绝修订。
const PUBLICATION_SPECIFIC_PATTERNS = Object.freeze([
  { pattern: /PMID|PMC\d|doi|https?:\/\//i, label: 'publication-identifier' },
  { pattern: /(?:figure|fig\.?|table)\s*\d/i, label: 'figure-or-table-reference' },
  { pattern: /et\s+al\.?/i, label: 'citation' },
  { pattern: /(?:本|该|原)\s*(?:文|研究|文献|论文)/, label: 'paper-reference' },
  { pattern: /结果\s*(?:显示|表明|提示)/, label: 'paper-result' },
  { pattern: /c\.\d+[ACGT]>[ACGT]|p\.[A-Z][a-z]{2}\d+[A-Z][a-z]{2}/, label: 'variant-specific-conclusion' },
  { pattern: /\d+(?:\.\d+)?\s*%/, label: 'study-specific-number' },
]);

function assertGeneralGuidance(generalGuidance) {
  if (typeof generalGuidance !== 'string' || generalGuidance.trim().length === 0) {
    throw new TypeError('generalGuidance must be a non-empty string');
  }
  const hits = PUBLICATION_SPECIFIC_PATTERNS
    .filter((entry) => entry.pattern.test(generalGuidance))
    .map((entry) => entry.label);
  if (hits.length > 0) {
    throw new Error(
      'publication-specific revision guidance is not allowed; only general evidence-handling guidance may be '
        + `applied to the same unit set (rejected markers: ${hits.join(', ')}).`
        + ' 单篇文献解读方向不得进入通用修订：' + generalGuidance.slice(0, 120),
    );
  }
}

/**
 * 编排器：把变异解读任务拆成单规则工作单元，支持两轮提示迭代与前后一致率比较。
 */
export function createOrchestrator(config = {}) {
  const ps4Profile = config.ps4Profile === 'specific' ? 'specific' : 'sensitive';
  const units = new Map();
  const batches = [];
  const revisions = [];
  let round = 1;

  function plan({ variantId, rules, roundNumber }) {
    if (typeof variantId !== 'string' || variantId.length === 0) {
      throw new TypeError('variantId must be a non-empty string');
    }
    if (!Array.isArray(rules) || rules.length === 0) {
      throw new TypeError('rules must be a non-empty array');
    }
    const seen = new Set();
    for (const rule of rules) {
      if (!LITERATURE_RULES.includes(rule)) {
        throw new RangeError(`unsupported literature-dependent rule: ${rule}`);
      }
      if (seen.has(rule)) {
        throw new RangeError(`duplicate literature-dependent rule in one batch: ${rule}`);
      }
      seen.add(rule);
    }
    const batch = {
      id: `${PREFIX}:batch:${batches.length + 1}`,
      variantId,
      round: roundNumber,
      rules: [...rules],
      unitIds: [],
      driveStarted: false,
    };
    const created = [];
    for (const rule of rules) {
      const id = `${PREFIX}:${variantId}:${rule}:r${roundNumber}`;
      if (units.has(id)) {
        throw new RangeError(`unit already planned: ${id}`);
      }
      const unit = {
        id,
        variantId,
        batchId: batch.id,
        rule,
        round: roundNumber,
        status: 'planned',
        reasoningTrace: null,
        output: null,
      };
      units.set(id, unit);
      batch.unitIds.push(id);
      created.push({ ...unit });
    }
    batches.push(batch);
    return created;
  }

  function planUnits({ variantId, rules = LITERATURE_RULES } = {}) {
    return plan({ variantId, rules, roundNumber: round });
  }

  function recordResult({ unitId, reasoningTrace, output } = {}) {
    const unit = units.get(unitId);
    if (!unit) {
      throw new RangeError(`unknown unit: ${unitId}`);
    }
    if (unit.status === 'completed') {
      throw new Error(`unit already completed: ${unitId}`);
    }
    if (unit.status === 'superseded') {
      throw new Error(`unit superseded by a later round: ${unitId}`);
    }
    if (typeof output !== 'object' || output === null || Array.isArray(output)) {
      throw new TypeError('output must be an object');
    }
    if (typeof output.rule === 'string' && output.rule !== unit.rule) {
      throw new Error(
        `unit ${unitId} is a single-decision unit for ${unit.rule}; received a decision for ${output.rule}`,
      );
    }
    if (Array.isArray(output.decisions) && output.decisions.length > 1) {
      throw new Error(`unit ${unitId} accepts exactly one rule decision, received ${output.decisions.length}`);
    }
    unit.reasoningTrace = typeof reasoningTrace === 'string' ? reasoningTrace : null;
    unit.output = output;
    unit.status = 'completed';
    return { ...unit };
  }

  function latestBatchFor(variantId) {
    for (let index = batches.length - 1; index >= 0; index -= 1) {
      if (batches[index].variantId === variantId) return batches[index];
    }
    return undefined;
  }

  function proposeRevision({ generalGuidance, variantId } = {}) {
    assertGeneralGuidance(generalGuidance);
    const target = typeof variantId === 'string'
      ? variantId
      : batches.length > 0
        ? batches[batches.length - 1].variantId
        : undefined;
    if (target === undefined) {
      throw new RangeError('no planned variant to revise');
    }
    const batch = latestBatchFor(target);
    if (!batch) {
      throw new RangeError(`unknown variant: ${target}`);
    }
    const batchUnits = batch.unitIds.map((id) => units.get(id));
    const completed = batchUnits.filter((unit) => unit.status === 'completed');
    if (completed.length === 0) {
      throw new Error('no completed units to revise from');
    }
    const toRound = Math.max(round, batch.round) + 1;
    round = toRound;
    const revision = {
      id: `${PREFIX}:revision:${revisions.length + 1}`,
      variantId: target,
      fromRound: batch.round,
      toRound,
      generalGuidance,
      basedOnUnits: completed.map((unit) => unit.id),
      containsPublicationSpecificDirections: false,
    };
    // 第二轮对同一批规则复评：未完成的旧轮单元标记为 superseded，已完成单元保留为历史。
    for (const unit of batchUnits) {
      if (unit.status === 'planned') unit.status = 'superseded';
    }
    const replanned = plan({ variantId: target, rules: batch.rules, roundNumber: toRound });
    revision.replannedUnitIds = replanned.map((unit) => unit.id);
    revisions.push(revision);
    return { ...revision, replanned };
  }

  function compareRounds({ variantId, fromRound, toRound } = {}) {
    const target = typeof variantId === 'string'
      ? variantId
      : batches.length > 0
        ? batches[batches.length - 1].variantId
        : undefined;
    if (target === undefined) {
      return { variantId: null, fromRound: null, toRound: null, compared: 0, concordant: 0, concordance: null, pairs: [] };
    }
    const variantBatches = batches.filter((batch) => batch.variantId === target);
    const rounds = [...new Set(variantBatches.map((batch) => batch.round))].sort((a, b) => a - b);
    const first = Number.isInteger(fromRound) ? fromRound : rounds[0];
    const second = Number.isInteger(toRound) ? toRound : rounds[rounds.length - 1];
    const byRoundAndRule = new Map();
    for (const batch of variantBatches) {
      for (const id of batch.unitIds) {
        const unit = units.get(id);
        byRoundAndRule.set(`${batch.round}:${unit.rule}`, unit);
      }
    }
    const rules = [...new Set(variantBatches.flatMap((batch) => batch.rules))];
    const pairs = [];
    let compared = 0;
    let concordant = 0;
    for (const rule of rules) {
      const firstUnit = byRoundAndRule.get(`${first}:${rule}`);
      const secondUnit = byRoundAndRule.get(`${second}:${rule}`);
      if (!firstUnit || !secondUnit) continue;
      if (firstUnit.status !== 'completed' || secondUnit.status !== 'completed') continue;
      const firstSignature = decisionSignature(firstUnit);
      const secondSignature = decisionSignature(secondUnit);
      if (firstSignature === null || secondSignature === null) continue;
      compared += 1;
      const agree = firstSignature === secondSignature;
      if (agree) concordant += 1;
      pairs.push({ rule, first: firstSignature, second: secondSignature, agree });
    }
    return {
      variantId: target,
      fromRound: first,
      toRound: second,
      compared,
      concordant,
      concordance: compared === 0 ? null : concordant / compared,
      pairs,
    };
  }

  function pendingDriveUnits(batchId) {
    const batch = batches.find((entry) => entry.id === batchId);
    if (!batch) return [];
    return batch.unitIds
      .map((id) => units.get(id))
      .filter((unit) => unit.status === 'planned')
      .map((unit) => ({ ...unit }));
  }

  function batchSize(batchId) {
    const batch = batches.find((entry) => entry.id === batchId);
    return batch ? batch.unitIds.length : 0;
  }

  function markDriveStarted(batchId) {
    const batch = batches.find((entry) => entry.id === batchId);
    if (batch) batch.driveStarted = true;
  }

  /**
   * 选出可以被编排器驱动的批次：最新、仍有待判单元，且要么是尚未开始的全新批次，
   * 要么是本编排器自己中断后需要续跑的批次。外部已记录过结果的批次不会被自动驱动，
   * 以免覆盖人工/外部回写的判定。
   */
  function openDriveBatch() {
    for (let index = batches.length - 1; index >= 0; index -= 1) {
      const batch = batches[index];
      const list = batch.unitIds.map((id) => units.get(id));
      const pending = list.filter((unit) => unit.status === 'planned');
      if (pending.length === 0) continue;
      const completed = list.length - pending.length;
      if (completed === 0 || batch.driveStarted) {
        return { batch: { ...batch, unitIds: [...batch.unitIds] }, pending: pending.map((unit) => ({ ...unit })) };
      }
    }
    return null;
  }

  function snapshot() {
    return {
      round,
      ps4Profile,
      units: [...units.values()].map((unit) => ({ ...unit })),
      batches: batches.map((batch) => ({ ...batch, unitIds: [...batch.unitIds], rules: [...batch.rules] })),
      revisions: revisions.map((revision) => ({ ...revision })),
      concordance: revisions.length === 0 ? null : compareRounds({}),
    };
  }

  return {
    planUnits,
    recordResult,
    proposeRevision,
    compareRounds,
    snapshot,
    pendingDriveUnits,
    batchSize,
    markDriveStarted,
    openDriveBatch,
  };
}

/** 单规则单元提示：一个回合只允许一个规则判定。 */
export function renderUnitPrompt(rule, index, total) {
  return [
    `ACMG 单规则单元 ${index}/${total}：规则 ${rule}。`,
    RULE_FOCUS[rule] ?? '只依据当前证据判断该规则是否应用。',
    '本回合只允许做出这一条规则的判定；不要在同一条回复中判定其他规则。',
    '输出格式：先写 applied=true 或 applied=false，再用不超过 80 字说明证据理由；'
      + '证据缺失时 applied=false 并指出缺失项。',
  ].join('\n');
}

/** 从单规则单元回复中解析判定，形成逐单元输出对象。 */
export function unitDecisionOutput(rule, text) {
  const match = /applied\s*[=:：]\s*(true|false)/i.exec(text);
  return {
    rule,
    applied: match === null ? null : match[1].toLowerCase() === 'true',
    decisionText: text.trim(),
    source: 'orchestrator-drive',
  };
}

/** 提示段状态行：必须与真实服务快照完全一致，便于模型看到活状态。 */
export function renderProtocolText(state, drive = null) {
  const lines = [
    'ACMG rule-level orchestration is active.',
    `Round: ${state.round}. Planned units: ${state.planned}. Completed units: ${state.completed}.`,
    'Literature-dependent rules run as separate single-decision units; one unit per turn, one rule per decision.',
    'Literature-independent rules are decided by deterministic thresholds before literature units run.',
    'Anti-hallucination: genotype rules require explicit genotype testing, figure-only functional results cannot support PS3,'
      + ' and PM3 requires confirmed phase.',
    'Prompt revisions must contain general evidence-handling guidance only, never publication-specific interpretation.',
  ];
  if (drive) {
    lines.push(`Current unit: ${drive.rule} (${drive.index}/${drive.total}).`);
    lines.push('This turn must decide only the current unit; the orchestrator writes the decision back and opens the next unit.');
  }
  return lines.join('\n');
}

function messageText(message) {
  const content = message && message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
}

function warn(ctx, error) {
  try {
    if (ctx && ctx.logger && typeof ctx.logger.warn === 'function') {
      ctx.logger.warn(`acmg-rule-orchestrator: ${String(error)}`);
    }
  } catch {
    // 日志失败不得影响编排回合。
  }
}

export function apply(ctx, config = {}) {
  if (!ctx || typeof ctx !== 'object') {
    throw new TypeError('ctx is required');
  }
  const orchestrator = createOrchestrator(config);

  const service = {
    literatureRules: LITERATURE_RULES,
    literatureIndependentRules: LITERATURE_INDEPENDENT_RULES,
    planUnits: (input) => orchestrator.planUnits(input),
    recordResult: (input) => orchestrator.recordResult(input),
    proposeRevision: (input) => orchestrator.proposeRevision(input),
    compareRounds: (input) => orchestrator.compareRounds(input),
    snapshot: () => orchestrator.snapshot(),
    classifyAlleleFrequency,
    classifyRevel,
    classifySpliceAi,
    classifyMissenseConstraint,
    classifyInFrameChange,
    classifyPs4ProbandCount,
    summarizeCosegregation,
    summarizeInTrans,
    summarizeRnaEvidence,
    summarizeDeNovo,
    summarizePhenotypeSpecificity,
    summarizeFunctionalEvidence,
    aggregateClassification,
  };

  if (typeof ctx.provide === 'function') {
    ctx.provide(`${PREFIX}Service`, service);
  }

  if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
    ctx.systemPrompt.section({
      name: `${PREFIX}:protocol`,
      order: 40,
      text: (assembly) => {
        const snap = orchestrator.snapshot();
        const planned = snap.units.filter((unit) => unit.status === 'planned').length;
        const completed = snap.units.filter((unit) => unit.status === 'completed').length;
        const state = { round: snap.round, planned, completed };
        const agentId = assembly && assembly.agent && typeof assembly.agent.id === 'string'
          ? assembly.agent.id
          : undefined;
        const drive = agentId === undefined ? undefined : drives.get(agentId);
        if (!drive) return renderProtocolText(state);
        const pending = orchestrator.pendingDriveUnits(drive.batchId);
        if (pending.length === 0) return renderProtocolText(state);
        const total = orchestrator.batchSize(drive.batchId);
        return renderProtocolText(state, {
          rule: pending[0].rule,
          index: total - pending.length + 1,
          total,
        });
      },
    });
  }

  // 每个真实会话的驱动状态：一个批次在同一会话内逐单元推进，避免与其他会话互相覆盖。
  const drives = new Map();
  // 当前会话最近一次助手回复文本，按 `${sessionId}:${turn}` 暂存，供回合收尾时回写单元结果。
  const assistantTexts = new Map();

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      try {
        if (!session || !event || typeof session.id !== 'string') return;
        if (event.type === 'assistant/message') {
          const text = messageText(event.data && event.data.message);
          const turn = event.data && event.data.turn;
          if (text.length > 0 && Number.isInteger(turn)) {
            assistantTexts.set(`${session.id}:${turn}`, text);
          }
          return;
        }
        if (event.type === 'turn/start') {
          for (const key of assistantTexts.keys()) {
            if (key.startsWith(`${session.id}:`)) assistantTexts.delete(key);
          }
          armDrive(session.id);
        }
      } catch (error) {
        warn(ctx, error);
      }
    }, { global: true });

    ctx.on('agent/turn-stopping', async (payload) => {
      const agent = payload && payload.agent;
      if (!agent || typeof agent.id !== 'string' || typeof agent.followup !== 'function') return;
      const drive = drives.get(agent.id);
      if (!drive) return;
      try {
        const turn = payload.turn;
        const key = `${agent.id}:${turn}`;
        const text = assistantTexts.get(key);
        assistantTexts.delete(key);
        if (typeof text !== 'string' || text.trim().length === 0) {
          // 该回合没有模型输出（例如被拒或取消）：停止驱动，保留批次待下一回合续跑。
          drives.delete(agent.id);
          return;
        }
        const pending = orchestrator.pendingDriveUnits(drive.batchId);
        if (pending.length === 0) {
          drives.delete(agent.id);
          return;
        }
        const unit = pending[0];
        orchestrator.recordResult({
          unitId: unit.id,
          reasoningTrace: text,
          output: unitDecisionOutput(unit.rule, text),
        });
        const rest = orchestrator.pendingDriveUnits(drive.batchId);
        if (rest.length === 0) {
          drives.delete(agent.id);
          return;
        }
        const total = orchestrator.batchSize(drive.batchId);
        agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: renderUnitPrompt(rest[0].rule, total - rest.length + 1, total) }],
          source: { kind: 'user' },
        });
      } catch (error) {
        drives.delete(agent.id);
        warn(ctx, error);
      }
    }, { global: true });
  }

  function armDrive(sessionId) {
    if (drives.has(sessionId)) return;
    const candidate = orchestrator.openDriveBatch();
    if (!candidate) return;
    orchestrator.markDriveStarted(candidate.batch.id);
    drives.set(sessionId, {
      batchId: candidate.batch.id,
      variantId: candidate.batch.variantId,
      round: candidate.batch.round,
    });
  }

  return service;
}

export default { name, inject, apply };