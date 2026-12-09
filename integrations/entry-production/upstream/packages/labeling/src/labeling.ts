// LOCKED: false
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  boundedText, stringList, record, hash, stableJson, entrySubject, entryArtifactPin, sameSubject, readMaterial, writeArtifact,
  TAXONOMY_VERSIONS, TAXONOMY_DIGEST, PROMPT_VERSION, TASKS, CAPABILITIES, STAGES, validateLabelId, tagFor,
  RequestBudget, maximumModelBudget, deadlineSignal, transientModelError, my_logger, validateModelIdentity, boundedMap, backoff, ownedFile, readBoundFile,
  type Subject, type MaterialReference, type FileReference, type ModelClient, type ModelIdentity, type ModelReply, type ModelMessage, type ModelTurn, type LabelDimension, type RecordValue,
} from '../../medical-entry-common/src/index.js';
import { PROPOSE_PROMPT, REVIEW_PROMPT } from './prompts.js';
import { labelSubject, inventoryMaterials, entryView, materialViews, labelLexicon, scopeMaterial, pinnedSourceUrl, webMaterial, type LabelMaterial } from './materials.js';
import { DeepSeekWebClient, WEB_TOOLS, webArguments, type WebClient, type WebRequest } from './web.js';
export type { LabelMaterial } from './materials.js';

export interface LabelCitation { materialId: string; quote: string }
export interface LabelClaim { dimension: LabelDimension; id: string; citations: LabelCitation[]; reason: string }
export interface LabelProposal { labels: LabelClaim[]; needs: string[] }
export interface LabelReview extends LabelProposal { decision: 'accept' | 'review' | 'abstain' }
export interface LabelToolCall { name: string; args: RecordValue; result: RecordValue; requests: WebRequest[]; cached: boolean }
export interface LabelReport {
  _locked: false; schemaVersion: 1; kind: 'medical-entry-label-report'; subject: Subject; entryType: string;
  taxonomy: { versions: typeof TAXONOMY_VERSIONS; digest: string }; promptVersion: string; model: ModelIdentity;
  cacheKey: string; materialDigest: string; materials: LabelMaterial[];
  status: 'accepted' | 'review' | 'abstain' | 'error'; labels: LabelClaim[]; interfaces: { input: unknown; output: unknown };
  needs: string[]; issues: string[]; proposal: LabelProposal | null; review: LabelReview | null;
  usage: RecordValue; materialReads: number; modelReplies: { phase: string; reply: ModelReply }[]; reportDigest: string;
  webMode: WebClient['mode'] | null; toolCalls: LabelToolCall[];
  focusCapabilities?: string[];
}
export interface LabelInput { inventoryEntry: RecordValue; materialRoot: string; materials: MaterialReference[]; focusCapabilities?: string[]; artifactFiles?: FileReference[] }
export interface LabelOptions { model: ModelClient; web?: WebClient; budget?: RequestBudget; logger?: my_logger; cacheDirectory?: string; artifactDirectory?: string; signal?: AbortSignal }
const MATERIAL_ROLES = ['entry', 'schema', 'implementation', 'documentation', 'qa', 'business', 'provider'];
const REVIEW_POLICY = 'agentic-final-labels-complete-v3';

/** 数据：本次需要核查的能力；算法：只接受词表内唯一ID并归一顺序，候选不代表已支持。 */
export function validateCapabilityFocus(value: unknown): string[] {
  const ids = stringList(value, 'focus capabilities', CAPABILITIES.length);
  assert(new Set(ids).size === ids.length, 'Duplicate focused capability');
  ids.forEach(id => validateLabelId('cap', id));
  return [...ids].sort();
}

/** 数据：原 Entry 的接口字段；算法：逐字投影已有 schema，未声明部分保留 null。 */
function entryInterfaces(entry: RecordValue): { input: unknown; output: unknown } {
  const schema = entry.interface && typeof entry.interface === 'object' ? record(entry.interface, 'interface') : {};
  const side = (name: string): unknown => schema[name] && typeof schema[name] === 'object' ? record(schema[name], 'interface.' + name).schema ?? null : null;
  return { input: side('input'), output: side('output') };
}
/** 数据：原Entry；算法：兼容旧候选查询接口，但始终返回完整词表及定义。 */
export function labelCandidates(_entry: RecordValue): RecordValue { return labelLexicon(); }
/** 数据：外部模型标签；算法：限定枚举、数量与引用格式，保留简短可核对依据。 */
export function parseLabelProposal(value: unknown): LabelProposal {
  const row = record(value, 'label proposal', ['labels', 'needs']);
  assert(Array.isArray(row.labels) && row.labels.length <= TASKS.length + CAPABILITIES.length + STAGES.length, 'Too many labels');
  const seen = new Set<string>();
  const labels = row.labels.map(value => {
    const item = record(value, 'label', ['dimension', 'id', 'citations', 'reason']);
    assert(['task', 'cap', 'stage'].includes(String(item.dimension)), 'Invalid label dimension');
    const dimension = item.dimension as LabelDimension, id = boundedText(item.id, 'label.id', 100);
    validateLabelId(dimension, id);
    const key = dimension + ':' + id; assert(!seen.has(key), 'Duplicate label'); seen.add(key);
    assert(Array.isArray(item.citations) && item.citations.length >= 1 && item.citations.length <= 3, 'Labels need citations');
    const citations = item.citations.map(value => { const citation = record(value, 'citation', ['materialId', 'quote']);
      return { materialId: boundedText(citation.materialId, 'materialId', 128), quote: boundedText(citation.quote, 'quote', 500) }; });
    return { dimension, id, citations, reason: boundedText(item.reason, 'reason', 500) };
  });
  return { labels, needs: stringList(row.needs, 'needs', 40) };
}
/** 数据：复核Agent最终输出；算法：允许增删和修正，但每项仍需合法ID和引用。 */
export function parseLabelReview(value: unknown): LabelReview {
  const row = record(value, 'label review', ['decision', 'labels', 'needs']);
  assert(['accept', 'review', 'abstain'].includes(String(row.decision)), 'Invalid review decision');
  return { ...parseLabelProposal({ labels: row.labels, needs: row.needs }), decision: row.decision as LabelReview['decision'] };
}
/** 数据：实际业务材料和Entry；算法：业务记录引用仍须绑定当前来源及Tool，QA结论不变成标签等级。 */
function isBoundBusinessMaterial(material: LabelMaterial, subject: Subject, entry: RecordValue, materials: LabelMaterial[]): boolean {
  if (material.role !== 'business') return false;
  try {
    const value = record(JSON.parse(material.content), 'business material');
    const bound = record(value.subject, 'business subject');
    const source = record(entry.source, 'Entry source'), installation = record(entry.installation, 'Entry installation');
    const type = entry.type === 'mcp-tool' ? 'mcp' : entry.type;
    const repositoryKey = (value: unknown) => String(value).replace(/^https:\/\/github.com\//i, '').replace(/\.git$|\/$/g, '').toLowerCase();
    const artifact = entryArtifactPin(entry);
    const expectedInstall = ['npm', 'pypi'].includes(String(installation.kind)) && installation.package && installation.version ? `${installation.kind}:${installation.package}@${installation.version}` : null;
    const directMatch = expectedInstall !== null && typeof bound.installSource === 'string' && bound.installSource.split('?')[0] === expectedInstall && typeof artifact === 'string' && bound.artifactDigest === artifact;
    const qaMatch = materials.some(candidate => {
      if (candidate.role !== 'qa') return false;
      try {
        const report = record(JSON.parse(candidate.content), 'QA report');
        return Array.isArray(report.rows) && report.rows.some(raw => {
          const row = record(raw, 'QA row'), plan = record(row.plan, 'QA plan'), details = record(plan.details ?? {}, 'QA details');
          return row.stable_id === subject.entryId && row.sourceRevision === subject.revision && row.status === 'installed'
            && plan.revision === subject.revision && plan.resolvedSource === bound.installSource
            && [details.integrity, details.sha256].some(value => typeof value === 'string' && value === bound.artifactDigest)
            && (type !== 'mcp' || Array.isArray(row.tools) && row.tools.includes(entry.name));
        });
      } catch { return false; }
    });
    return bound.revision === subject.revision && bound.type === type && value.level === 'business' && value.outcome === 'passed'
      && repositoryKey(bound.repository) === repositoryKey(source.repository) && (directMatch || qaMatch)
      && (typeof artifact !== 'string' || artifact === bound.artifactDigest)
      && Array.isArray(value.toolNames) && value.toolNames.includes(entry.name)
      && typeof value.checkedAt === 'string' && Date.parse(value.checkedAt) <= Date.now() + 60000
      && typeof value.expiresAt === 'string' && Date.parse(value.expiresAt) > Date.now() && Date.parse(value.expiresAt) > Date.parse(value.checkedAt);
  } catch { return false; }
}
/** 数据：原Entry和schema；算法：只收集已声明的功能说明，排除类型、工具名及QA注册名单。 */
function entryDescriptions(entry: RecordValue): string[] {
  const descriptions: string[] = typeof entry.description === 'string' && entry.description.length >= 5 ? [entry.description] : [];
  // 数据：原schema已声明的说明；算法：只提取description值，类型、工具名及QA注册名单不提供功能语义。
  const collectDescriptions = (value: unknown, depth = 0): void => {
    if (!value || typeof value !== 'object' || depth > 12) return;
    for (const [key, item] of Object.entries(value)) {
      if (key === 'description' && typeof item === 'string' && item.length >= 5) descriptions.push(item);
      else if (item && typeof item === 'object') collectDescriptions(item, depth + 1);
    }
  };
  collectDescriptions(entry.interface);
  return descriptions;
}
/** 数据：标签与实际固定材料；算法：逐字核对引用及 Tool 归属，Provider/注册名单不能独立证明医疗功能。 */
export function validateLabelClaims(labels: LabelClaim[], materials: LabelMaterial[], subject: Subject, entry: RecordValue): string[] {
  const problems: string[] = [], descriptions = entryDescriptions(entry);
  try { parseLabelProposal({ labels, needs: [] }); } catch (error) { return [error instanceof Error ? error.message : 'Invalid labels']; }
  for (const label of labels) {
    const key = label.dimension + ':' + label.id;
    try { validateLabelId(label.dimension, label.id); } catch { problems.push(key + ': unknown ID'); continue; }
    let entrySpecific = false;
    for (const citation of label.citations) {
      const material = materials.find(value => value.id === citation.materialId);
      if (!material || material.revision !== subject.revision || !material.entryIds.includes(subject.entryId)) { problems.push(key + ': citation belongs to another Entry/revision'); continue; }
      if (material.sha256 !== hash(material.content)) { problems.push(key + ': material digest changed'); continue; }
      if (material.origin === 'web' && (!material.url || !material.body || material.bodySha256 !== hash(material.body)
        || !material.revisionVerified || !pinnedSourceUrl(material.url, entry) || material.content !== scopeMaterial(material.body, entry))) {
        problems.push(key + ': web material has no verified Tool/revision body'); continue;
      }
      if (citation.quote.trim().length < 5 || !material.content.includes(citation.quote)) { problems.push(key + ': quote is absent from fixed material'); continue; }
      const plain = citation.quote.trim().replace(/[,;]$/, '').trim();
      if (plain.replace(/^["']|["']$/g, '') === entry.name
        || /^["']?(?:name|tool_name|toolNames|tool_names|stable_id|revision|version|type|status|outcome)["']?\s*[:=]\s*(?:["'][^"']*["']|\[[^\]]*\])$/.test(plain)) {
        problems.push(key + ': provider-wide or registration-only assertion is insufficient'); continue;
      }
      if (material.role === 'entry') entrySpecific ||= descriptions.some(description => description.includes(citation.quote) || citation.quote.includes(description));
      else if (['schema', 'implementation', 'documentation'].includes(material.role)) entrySpecific = true;
      if (isBoundBusinessMaterial(material, subject, entry, materials)) entrySpecific = true;
    }
    if (!entrySpecific) problems.push(key + ': provider-wide or registration-only assertion is insufficient');
  }
  return [...new Set(problems)];
}
/** 数据：最终标签；算法：三个维度各至少一项，缺失作为待补证问题，不能补造标签。 */
export function labelCompleteness(labels: LabelClaim[]): string[] {
  return (['task', 'cap', 'stage'] as const).filter(dimension => !labels.some(label => label.dimension === dimension)).map(dimension => 'missing_dimension:' + dimension);
}
/** 数据：标签报告；算法：摘要覆盖完整旁路报告，读取时可检测局部篡改。 */
export function labelReportDigest(report: Omit<LabelReport, 'reportDigest'> | LabelReport): string {
  const { reportDigest: _digest, ...payload } = report as LabelReport; return hash(stableJson(payload));
}
/** 数据：缓存报告和当前 Entry；算法：按版本、材料、模型配置和原文绑定，旧版标签不能复用。 */
export function validateLabelReport(report: LabelReport, entry: RecordValue, cacheKey?: string, artifactFiles?: FileReference[]): void {
  assert(report.kind === 'medical-entry-label-report' && report.schemaVersion === 1 && report.reportDigest === labelReportDigest(report), 'Label report digest/version mismatch');
  assert(sameSubject(report.subject, labelSubject(entry, artifactFiles)), 'Label report belongs to another Entry/revision');
  assert(report.taxonomy.digest === TAXONOMY_DIGEST && stableJson(report.taxonomy.versions) === stableJson(TAXONOMY_VERSIONS), 'Label taxonomy changed');
  assert(report.promptVersion === PROMPT_VERSION, 'Label prompt version changed');
  if (cacheKey) assert(report.cacheKey === cacheKey, 'Label cache key changed');
  assert(stableJson(report.interfaces) === stableJson(entryInterfaces(entry)), 'Label interfaces differ from original Entry');
  if (report.focusCapabilities !== undefined) assert(stableJson(report.focusCapabilities) === stableJson(validateCapabilityFocus(report.focusCapabilities)), 'Invalid focused report scope');
  for (const label of report.labels) validateLabelId(label.dimension, label.id);
  assert(Array.isArray(report.materials) && new Set(report.materials.map(material => material.id)).size === report.materials.length, 'Duplicate label material');
  assert(report.materialDigest === hash(stableJson(report.materials)), 'Label material digest changed');
  for (const material of report.materials) {
    assert(material.revision === report.subject.revision && material.entryIds.includes(report.subject.entryId) && material.sha256 === hash(material.content), 'Label material binding changed');
    if (material.origin === 'web') assert(material.body && material.bodySha256 === hash(material.body), 'Web body digest changed');
  }
  if (report.status === 'accepted') {
    assert(report.review?.decision === 'accept' && stableJson(report.review.labels) === stableJson(report.labels), 'Accepted labels differ from final review');
    assert(report.needs.length === 0 && report.issues.length === 0 && labelCompleteness(report.labels).length === 0, 'Accepted labels require task/cap/stage and no gaps');
    assert(validateLabelClaims(report.labels, report.materials, report.subject, entry).length === 0, 'Accepted label citations are invalid');
  }
}

/** 数据：原Entry、已校验报告和Query所需能力；算法：只从已接受的正向标签计算覆盖，遗漏/待审都保持未核实，不能推断物理不支持。 */
export function labelCapabilityCoverage(report: LabelReport, entry: RecordValue, capabilities: string[]): { supported: string[]; unverified: string[] } {
  validateLabelReport(report, entry);
  const requested = validateCapabilityFocus(capabilities);
  const accepted = new Set(report.status === 'accepted' ? report.labels.filter(label => label.dimension === 'cap').map(label => label.id) : []);
  return { supported: requested.filter(id => accepted.has(id)), unverified: requested.filter(id => !accepted.has(id)) };
}

/** 数据：原Entry、材料与模型；算法：一次提议、分离复核Agent补证、最终三维度校验，不修改原Inventory。 */
export async function labelEntry(input: LabelInput, options: LabelOptions): Promise<{ report: LabelReport; cacheHit: boolean }> {
  const entry = input.inventoryEntry, subject = labelSubject(entry, input.artifactFiles), view = entryView(entry, subject);
  // 数据：显式本地模式；算法：实际重读所有文件，不能只传摘要便绕过默认Git身份检查。
  if (input.artifactFiles) for (const file of input.artifactFiles) await readBoundFile(input.materialRoot, file, 8_000_000);
  const focus = input.focusCapabilities === undefined ? [] : validateCapabilityFocus(input.focusCapabilities);
  validateModelIdentity(options.model.identity);
  assert(Array.isArray(input.materials) && new Set(input.materials.map(material => material.id)).size === input.materials.length, 'Materials require unique IDs');
  assert(input.materials.every(material => MATERIAL_ROLES.includes(material.role) && material.revision === subject.revision && material.entryIds.includes(subject.entryId)), 'Material scope/revision mismatch');
  const logger = options.logger ?? new my_logger();
  const budget = new RequestBudget({ ...(options.budget?.limits ?? maximumModelBudget()) }, options.budget);
  const remaining = budget.deadline - Date.now();
  const deadline = deadlineSignal(Number.isFinite(remaining) ? Math.max(1, Math.floor(remaining)) : null, ...(options.signal ? [options.signal] : []));
  const signal = deadline.signal;
  const materialMap = new Map(inventoryMaterials(entry, subject).map(material => [material.id, material]));
  const modelReplies: LabelReport['modelReplies'] = [], toolCalls: LabelToolCall[] = [];
  const issues: string[] = []; let needs: string[] = [], proposal: LabelProposal | null = null, review: LabelReview | null = null;
  let status: LabelReport['status'] = 'abstain', labels: LabelClaim[] = [], materialReads = 0, web = options.web;
  let cacheKey = '';
  const focused = focus.length ? { focusCapabilities: focus.map(id => ({ id, definition: CAPABILITIES.find(term => term.id === id)!.definition })) } : {};
  const focusPrompt = focus.length ? '\nfocusCapabilities只是待核查问题，不能为了覆盖目标凑标签；不足时保留缺口。' : '';
  // 数据：一次模型操作；算法：只对短暂传输故障重试一次，保持原预算和取消信号。
  const call = async <T>(phase: string, operation: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try { return await operation(); }
      catch (error) {
        if (attempt >= 1 || !transientModelError(error) || budget.remainingRequests <= 0 || signal.aborted) throw error;
        logger.record('label_retry', { subject, phase, attempt: attempt + 1 }); await backoff(attempt, signal);
      }
    }
  };
  try {
    // 缓存查询前重读全部已登记材料；变更后的文件不能沿用旧标签。
    for (const reference of input.materials) {
      assert(!materialMap.has(reference.id), 'External material ID collides with Inventory evidence');
      const value = await readMaterial(input.materialRoot, reference, subject); materialReads++;
      const content = ['qa', 'business', 'provider'].includes(value.role) ? value.content : scopeMaterial(value.content, entry);
      materialMap.set(value.id, { ...value, content, sha256: hash(content), origin: 'file',
        ...(content ? {} : { role: 'provider' as const }) });
      logger.record('label_material_read', { subject, reference });
    }
    const inputMaterialDigest = hash(stableJson([...materialMap.values()]));
    const modelKey = { ...options.model.identity, versionEvidence: { ...options.model.identity.versionEvidence, checkedAt: 'bound-by-current-validation' } };
    cacheKey = hash(stableJson({ subject, inputMaterialDigest, materialReferences: input.materials, taxonomy: TAXONOMY_DIGEST, prompt: PROMPT_VERSION,
      prompts: hash(PROPOSE_PROMPT + REVIEW_PROMPT), reviewPolicy: REVIEW_POLICY, focus, model: modelKey, webMode: options.web?.mode ?? 'deepseek-api' }));
    if (options.cacheDirectory) {
      try {
        const path = await ownedFile(options.cacheDirectory, cacheKey + '.json');
        const cached = JSON.parse(await readFile(path, 'utf8')) as LabelReport;
        validateLabelReport(cached, entry, cacheKey, input.artifactFiles);
        assert(cached.status === 'accepted', 'Only accepted labels can be cached');
        for (const material of materialMap.values()) assert(stableJson(cached.materials.find(item => item.id === material.id)) === stableJson(material), 'Cached fixed material changed');
        logger.record('label_cache_hit', { subject, cacheKey }); return { report: cached, cacheHit: true };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') logger.record('label_cache_rejected', { subject, reason: error instanceof Error ? error.message : 'invalid cache' });
      }
    }
    const context = { entry: view, materials: materialViews([...materialMap.values()]), lexicon: labelLexicon(), ...focused };
    const proposalReply = await call('label-propose', () => options.model.complete('label-propose', PROPOSE_PROMPT + focusPrompt, context, budget, signal));
    modelReplies.push({ phase: 'label-propose', reply: proposalReply }); proposal = parseLabelProposal(proposalReply.value);
    logger.record('label_proposed', { subject, labels: proposal.labels, issues: validateLabelClaims(proposal.labels, [...materialMap.values()], subject, entry) });
    const reviewInput = { ...context, proposal: { labels: proposal.labels.map(({ reason: _reason, ...label }) => label), needs: proposal.needs } };
    if (!options.model.chat) {
      assert(options.model.identity.mode !== 'deepseek-api', 'Live reviewer must support registered Search/Fetch tool calls');
      const reply = await call('label-review', () => options.model.complete('label-review', REVIEW_PROMPT + focusPrompt, reviewInput, budget, signal));
      modelReplies.push({ phase: 'label-review', reply }); review = parseLabelReview(reply.value);
    } else {
      const messages: ModelMessage[] = [{ role: 'user', content: stableJson(reviewInput) }];
      const memo = new Map<string, RecordValue>(); let stalled = 0, finalOnly = false;
      // 数据：已保存的可引用正文；算法：重复同一正文不视为补证进展。
      const evidenceKey = () => stableJson([...new Set([...materialMap.values()].filter(material => material.content && material.role !== 'provider').map(material => material.sha256))].sort());
      for (;;) {
        const reply: ModelTurn = await call('label-review', () => options.model.chat!('label-review', REVIEW_PROMPT + focusPrompt, messages, finalOnly ? [] : WEB_TOOLS, budget, signal));
        modelReplies.push({ phase: 'label-review', reply });
        if (!reply.toolCalls.length) { review = parseLabelReview(reply.value); break; }
        assert(!finalOnly, 'Reviewer requested tools after supplementation ended');
        messages.push(reply.message);
        const before = evidenceKey(); let duplicate = false;
        for (const tool of reply.toolCalls) {
          signal.throwIfAborted();
          let args: RecordValue = {}, result: RecordValue, requests: WebRequest[] = [], cached = false;
          try {
            args = webArguments(tool.function.name, JSON.parse(tool.function.arguments));
            const key = stableJson({ name: tool.function.name, args });
            const prior = memo.get(key);
            if (prior) { result = prior; cached = true; duplicate = true; }
            else {
              web ??= new DeepSeekWebClient(logger);
              const response = await web.execute(tool.function.name, args, signal); requests = response.requests; result = response.value;
              if (tool.function.name === 'web_fetch' && typeof result.content === 'string' && result.content.trim()) {
                const material = webMaterial(String(args.url), result.content, entry, subject);
                if (options.artifactDirectory) await writeArtifact(join(options.artifactDirectory, 'materials'), material.id + '.json', material, true);
                materialMap.set(material.id, material); materialReads++;
                result = { title: result.title ?? '', url: material.url, materialId: material.content ? material.id : null,
                  content: material.content, citable: Boolean(material.content),
                  ...(material.content ? {} : { needs: [material.revisionVerified ? 'Tool范围无法核对；正文已保存但不可引用' : '来源URL未绑定当前仓库和revision；正文仅作线索'] }) };
              }
              memo.set(key, result);
            }
          } catch (error) {
            if (signal.aborted) throw error;
            result = { error: error instanceof Error ? error.message.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]') : 'Invalid web tool request' };
          }
          toolCalls.push({ name: tool.function.name, args, result, requests, cached });
          logger.record('label_tool_result', { subject, name: tool.function.name, args, result, requests, cached });
          messages.push({ role: 'tool', tool_call_id: tool.id, content: stableJson(result) });
        }
        stalled = before === evidenceKey() ? stalled + 1 : 0;
        if (duplicate || stalled >= 2) {
          finalOnly = true;
          messages.push({ role: 'user', content: '补证已无进展或请求重复；停止工具调用，依据已保存材料提交完整最终JSON。缺类或依据不足保持review/abstain，并说明needs。' });
          logger.record('label_supplement_stopped', { subject, duplicate, stalled });
        }
      }
    }
    labels = review.labels;
    issues.push(...validateLabelClaims(labels, [...materialMap.values()], subject, entry));
    needs = [...new Set([...review.needs, ...labelCompleteness(labels)])];
    if (review.decision === 'accept' && issues.length === 0 && needs.length === 0) status = 'accepted';
    else status = review.decision === 'abstain' && labels.length === 0 ? 'abstain' : 'review';
  } catch (error) {
    status = 'error'; issues.push(signal.aborted ? 'Labeling cancelled or deadline exceeded' : error instanceof Error ? error.message.replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]') : 'Labeling failed');
  } finally { deadline.dispose(); }
  const materials = [...materialMap.values()];
  const payload: Omit<LabelReport, 'reportDigest'> = { _locked: false, schemaVersion: 1, kind: 'medical-entry-label-report', subject,
    ...(focus.length ? { focusCapabilities: focus } : {}), entryType: String(entry.type),
    taxonomy: { versions: TAXONOMY_VERSIONS, digest: TAXONOMY_DIGEST }, promptVersion: PROMPT_VERSION, model: options.model.identity,
    cacheKey, materialDigest: hash(stableJson(materials)), materials, status, labels, interfaces: entryInterfaces(entry), needs, issues: [...new Set(issues)],
    proposal, review, usage: { ...budget.snapshot(), webRequests: toolCalls.reduce((total, call) => total + call.requests.length, 0),
      successfulWebRequests: toolCalls.reduce((total, call) => total + call.requests.filter(request => request.status === 200).length, 0) },
    materialReads, modelReplies, webMode: web?.mode ?? null, toolCalls };
  const report: LabelReport = { ...payload, reportDigest: labelReportDigest(payload) };
  validateLabelReport(report, entry, cacheKey || undefined, input.artifactFiles);
  logger.record('label_finished', { subject, status, labels: labels.map(label => label.dimension + ':' + label.id), usage: report.usage });
  if (options.cacheDirectory && report.status === 'accepted') await writeArtifact(options.cacheDirectory, cacheKey + '.json', report, true);
  return { report, cacheHit: false };
}

/** 数据：批次和显式总预算；算法：并发不超过 2，单项失败保留为报告，禁止无限扩量。 */
export async function labelBatch(inputs: LabelInput[], options: LabelOptions & { budget: RequestBudget; concurrency?: number }): Promise<{ results: { report: LabelReport; cacheHit: boolean }[]; failures: string[]; usage: RecordValue }> {
  assert(inputs.length >= 1 && inputs.length <= 500, 'Label batch requires 1..500 Entries');
  assert(new Set(inputs.map(input => labelSubject(input.inventoryEntry, input.artifactFiles).entryId)).size === inputs.length, 'Duplicate batch Entry');
  const settled = await boundedMap(inputs, options.concurrency ?? 2, input => labelEntry(input, options));
  const results = settled.flatMap(item => item.status === 'fulfilled' ? [item.value] : []);
  return { results,
    failures: settled.flatMap(item => item.status === 'rejected' ? [item.reason instanceof Error ? item.reason.message : 'Invalid labeling input'] : []),
    usage: { ...options.budget.snapshot(), webRequests: results.filter(item => !item.cacheHit).reduce((total, item) => total + Number(item.report.usage.webRequests), 0) } };
}

export interface LabelIndexEntry { subject: Subject; tags: string[]; labels: LabelClaim[]; interfaces: LabelReport['interfaces']; reportDigest: string }
export interface LabelIndex { _locked: false; schemaVersion: 1; kind: 'medical-label-index'; taxonomyDigest: string; promptVersion: string; inventoryDigest: string; mode: 'reviewed-model' | 'fixture'; entries: LabelIndexEntry[]; evaluatedSubjects?: Subject[]; focusCapabilities?: Record<string, string[]>; indexDigest: string }
/** 数据：已接受报告与当前原 Entry；算法：只生成派生 tags/接口索引，不改变原信任、专科字段或 Inventory。 */
export function buildLabelIndex(reports: LabelReport[], entries: RecordValue[], inventoryDigest: string, allowFixture = false): LabelIndex {
  assert(/^[a-f0-9]{64}$/.test(inventoryDigest), 'Expected Inventory file digest');
  const indexEntries: LabelIndexEntry[] = []; const seen = new Set<string>();
  for (const report of reports) {
    const entry = entries.find(value => value.stable_id === report.subject.entryId); assert(entry, 'Label report Entry is not in current Inventory');
    validateLabelReport(report, entry);
    assert(!seen.has(report.subject.entryId), 'Duplicate label report'); seen.add(report.subject.entryId);
    assert(allowFixture || report.model.mode === 'deepseek-api', 'Fixture/injected model reports cannot enter the normal label index');
    assert(allowFixture || !report.webMode || report.webMode === 'deepseek-api', 'Fixture/injected web materials cannot enter the normal label index');
    if (report.status !== 'accepted') continue;
    assert(report.labels.length > 0, 'Accepted report has no labels');
    indexEntries.push({ subject: report.subject, tags: report.labels.map(label => tagFor(label.dimension, label.id)).sort(), labels: report.labels, interfaces: entryInterfaces(entry), reportDigest: report.reportDigest });
  }
  indexEntries.sort((a, b) => a.subject.entryId.localeCompare(b.subject.entryId));
  const focused = Object.fromEntries(reports.filter(report => report.focusCapabilities?.length).map(report => [report.subject.entryId, report.focusCapabilities!]));
  const payload = { _locked: false as const, schemaVersion: 1 as const, kind: 'medical-label-index' as const, taxonomyDigest: TAXONOMY_DIGEST, promptVersion: PROMPT_VERSION, inventoryDigest,
    mode: allowFixture ? 'fixture' as const : 'reviewed-model' as const, entries: indexEntries,
    ...(Object.keys(focused).length ? { focusCapabilities: focused } : {}),
    evaluatedSubjects: reports.map(report => report.subject).sort((a, b) => a.entryId.localeCompare(b.entryId)) };
  return { ...payload, indexDigest: hash(stableJson(payload)) };
}
