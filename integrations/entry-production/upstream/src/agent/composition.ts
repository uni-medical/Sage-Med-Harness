// LOCKED: false
import assert from 'node:assert/strict';
import { hash, stableJson, validateLabelId } from '../common/medical-entry.js';
import type { Candidate } from './ports.js';
import { MAX_RECOMMENDED_ENTRIES } from './recommendation.js';
import { plannedControl, validateControlInputs, type ControlInput, type PlannedControlInput } from './controls.js';

export interface DataPort {
  name: string; type: string; required: boolean; format?: string; unit?: string; assembly?: string; coordinateSystem?: string;
  path?: string; itemType?: string; acceptedTypes?: string[];
}
export interface InputResource extends DataPort { ref: string; collection?: { ref: string; index: number; size: number } }
export interface CapabilityNeed { id: string; capabilityId: string; required: boolean; weight: number; resourceRefs?: string[] }
export interface QueryRequirements {
  query: string; queries: string[]; taskIds: string[]; stageIds: string[]; needs: CapabilityNeed[];
  resources: InputResource[]; requiredOutputs: DataPort[]; clarification: string[];
  controlInputs?: ControlInput[];
}
export interface CompositionCandidate extends Candidate {
  trust: 'formal' | 'candidate'; qaPassed: boolean; installed: boolean; sourceCurrent: boolean;
  security: 'clear' | 'blocked' | 'unknown'; taskIds: string[]; capabilityIds: string[]; stageIds: string[];
  inputs: DataPort[] | null; outputs: DataPort[] | null; missingEnvironment: string[];
  stateChanges: boolean; labelReportDigest: string | null; entryDigest: string;
  // 运行期旁路身份；不写回原Entry，产物池沿用candidate语义而不伪装成Formal。
  pool?: 'standard' | 'generated';
  generatedBinding?: { stableId: string; version: string; receiptDigest: string; poolRoot: string };
}
export interface CompositionPolicy { maxEntries: number; requireReviewedSecurity: boolean; allowStateChanges: boolean }
export interface InputBinding { input: string; resource: string; sourceEntryId: string | null; output: string | null }
export interface InputInvocation { resource: string; bindings: InputBinding[] }
export interface CompositionStep { entryId: string; dependsOn: string[]; bindings: InputBinding[]; outputs: DataPort[] | null; invocations?: InputInvocation[]; controls?: PlannedControlInput[] }
export interface CompositionPlan {
  schemaVersion: 1; status: 'ready' | 'partial'; query: string; entryIds: string[]; selectedEntryIds: string[];
  steps: CompositionStep[]; covered: string[]; needs: string[]; warnings: string[];
  coverage: number; planDigest: string;
}
export const COMPOSITION_POLICY: Readonly<CompositionPolicy> = Object.freeze({ maxEntries: MAX_RECOMMENDED_ENTRIES, requireReviewedSecurity: false, allowStateChanges: false });
export const MAX_COLLECTION_INVOCATIONS = 20;

/** 数据：某项操作声明的原输入范围；算法：只接受本次已登记的1–100个唯一资源，不能添加不存在的输入。 */
export function validateNeedResourceRefs(value: unknown, resources: InputResource[]): string[] {
  assert(Array.isArray(value) && value.length > 0 && value.length <= 100, 'Invalid input resource scope count');
  assert(value.every(ref => typeof ref === 'string' && resources.some(resource => resource.ref === ref))
    && new Set(value).size === value.length, 'Input resource scope must reference unique available resources');
  return [...value] as string[];
}
/** 数据：生产者与消费者的数据约束；算法：未知必需约束不按通配匹配，单位和参考组装不作猜测转换。 */
export function compatiblePorts(producer: DataPort, consumer: DataPort): boolean {
  const produced = producer.acceptedTypes ?? [producer.type], consumed = consumer.acceptedTypes ?? [consumer.type];
  const compatibleType = produced.length > 0 && consumed.length > 0 && !produced.includes('unknown') && !consumed.includes('unknown')
    && produced.every(actual => consumed.some(expected => actual === expected || actual === 'integer' && expected === 'number'));
  if (!compatibleType) return false;
  if (consumer.itemType !== undefined && !(producer.itemType === consumer.itemType || producer.itemType === 'integer' && consumer.itemType === 'number')) return false;
  if (consumer.format !== undefined && (producer.format === undefined || producer.format.toLowerCase() !== consumer.format.toLowerCase())) return false;
  for (const key of ['unit', 'assembly', 'coordinateSystem'] as const)
    if ((consumer[key] !== undefined || producer[key] !== undefined) && producer[key] !== consumer[key]) return false;
  return true;
}
/** 数据：逐记录工具的单次输出契约；算法：完整批次对外只发布有明确元素类型的数组，不把最后一行当整个结果。 */
export function collectionOutputPort(port: DataPort): DataPort {
  const { acceptedTypes, ...scalar } = port;
  return { ...scalar, type: 'array', itemType: acceptedTypes ? 'unknown' : port.type };
}
/** 数据：JSON schema；算法：仅提取已经明确声明的类型、格式和约束，不从文件名或工具名猜值。 */
export function schemaPorts(value: unknown, side: 'input' | 'output'): DataPort[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const schema = value as Record<string, unknown>;
  const make = (name: string, raw: unknown, required: boolean, path: string): DataPort => {
    const row = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    const port: DataPort = { name, type: typeof row.type === 'string' ? row.type : 'unknown', required, path };
    if (Array.isArray(row.type) && row.type.length > 0 && row.type.length <= 7
      && row.type.every(type => typeof type === 'string' && ['string', 'integer', 'number', 'object', 'array', 'boolean', 'null'].includes(type))) {
      port.acceptedTypes = [...new Set(row.type as string[])].sort();
    }
    if (row.type === 'array' && row.items && typeof row.items === 'object' && !Array.isArray(row.items)
      && typeof (row.items as Record<string, unknown>).type === 'string') port.itemType = String((row.items as Record<string, unknown>).type);
    for (const key of ['format', 'unit', 'assembly', 'coordinateSystem'] as const) if (typeof row[key] === 'string' && row[key].trim()) port[key] = row[key];
    return port;
  };
  if (schema.type === 'object' && schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)) {
    const required = Array.isArray(schema.required) ? schema.required : [];
    return Object.entries(schema.properties).map(([name, raw]) => make(name, raw, side === 'output' || required.includes(name), '/' + name.replace(/~/g, '~0').replace(/\//g, '~1')));
  }
  return [make('$', schema, true, '')];
}
/** 数据：当前 Formal/QA/安装事实和部署约束；算法：硬门槛不能由标签分数或模型意见抵消。 */
export function candidateIssue(candidate: CompositionCandidate, policy: CompositionPolicy): string | null {
  if (candidate.pool === 'generated') {
    if (!candidate.generatedBinding?.stableId.startsWith('entry:') || !/^[a-f0-9]{64}$/.test(candidate.generatedBinding.version)
      || !/^[a-f0-9]{64}$/.test(candidate.generatedBinding.receiptDigest)) return 'generated_availability_missing';
  } else if (candidate.trust !== 'formal') return 'not_current_formal';
  if (!candidate.qaPassed) return 'latest_qa_not_passed';
  if (!candidate.sourceCurrent) return 'source_revision_or_entry_changed';
  if (!candidate.installed || !candidate.installationId) return 'not_installed';
  if (candidate.security === 'blocked') return 'explicit_security_block';
  if (policy.requireReviewedSecurity && candidate.security !== 'clear') return 'security_not_reviewed';
  if (candidate.missingEnvironment.length) return 'missing_environment:' + candidate.missingEnvironment.join(',');
  if (candidate.stateChanges && !policy.allowStateChanges) return 'state_change_not_allowed';
  return null;
}
interface AvailableResource { ref: string; entryId: string | null; port: DataPort }
interface InputConsumption { fields: Set<string>; collections: Set<string> }
/** 数据：一项原始范围与已声明数据流；算法：整批完成只覆盖集合本身，只有实际传入的字段/完整对象能覆盖具体字段。 */
function inputCovered(ref: string, consumed: InputConsumption | undefined): boolean {
  return consumed?.collections.has(ref) === true || [...(consumed?.fields ?? [])].some(source => ref === source || ref.startsWith(source + '/'));
}
/** 数据：必要工具参数与可用输入；算法：先绑定全部同名事实，再从未使用资源中找唯一兼容别名，缺失或歧义保留缺口。 */
function inputBindings(inputs: DataPort[], available: AvailableResource[]): InputBinding[] | null {
  const bindings: InputBinding[] = [], used = new Set<string>();
  const named = (input: DataPort) => available.some(value => value.port.name === input.name);
  for (const input of [...inputs].sort((left, right) => Number(named(right)) - Number(named(left)))) {
    const sameName = available.filter(value => value.port.name === input.name);
    const matches = (sameName.length ? sameName : available.filter(value => !used.has(value.ref))).filter(value => compatiblePorts(value.port, input));
    if (matches.length !== 1) return null;
    const match = matches[0]!;
    if (used.has(match.ref)) return null;used.add(match.ref);
    bindings.push({ input: input.name, resource: match.ref, sourceEntryId: match.entryId, output: match.entryId ? match.port.name : null });
  }
  return bindings;
}
/** 数据：实际数组派生的资源与完整记录数；算法：仅在唯一集合的每条记录都能绑定时编译批次，拒绝缺行和跨集合歧义。 */
function collectionInvocations(inputs: DataPort[], resources: InputResource[], available: AvailableResource[]): InputInvocation[] | null {
  if (!inputs.length) return null;
  const collections = new Map<string, { size: number; records: Map<number, InputResource[]> }>();
  for (const resource of resources) {
    const scope = resource.collection; if (!scope) continue;
    assert(scope.ref.startsWith('input:/') && Number.isInteger(scope.size) && scope.size >= 1 && scope.size <= MAX_COLLECTION_INVOCATIONS
      && Number.isInteger(scope.index) && scope.index >= 0 && scope.index < scope.size
      && resource.ref.startsWith(scope.ref + '/' + scope.index + '/'), 'Invalid actual collection scope');
    const collection = collections.get(scope.ref) ?? { size: scope.size, records: new Map<number, InputResource[]>() };
    assert(collection.size === scope.size, 'Inconsistent collection size');
    const record = collection.records.get(scope.index) ?? []; record.push(resource); collection.records.set(scope.index, record); collections.set(scope.ref, collection);
  }
  const alternatives: InputInvocation[][] = [];
  for (const [ref, collection] of collections) {
    if (collection.records.size !== collection.size) continue;
    const invocations: InputInvocation[] = [];
    for (let index = 0; index < collection.size; index++) {
      const row = collection.records.get(index); if (!row) break;
      const bindings = inputBindings(inputs, [...available, ...row.map(resource => ({ ref: resource.ref, entryId: null, port: resource }))]);
      const recordRef = ref + '/' + index;
      if (!bindings || !bindings.some(binding => binding.resource.startsWith(recordRef + '/'))
        || bindings.some(binding => binding.resource.startsWith(recordRef + '/') && !row.some(resource => resource.ref === binding.resource && resource.name === binding.input))) break;
      invocations.push({ resource: recordRef, bindings });
    }
    if (invocations.length === collection.size) alternatives.push(invocations);
  }
  return alternatives.length === 1 ? alternatives[0]! : null;
}
/** 数据：选中能力及明确资源；算法：拓扑构建声明数据流，每个输入绑定必须唯一且满足格式、单位及坐标约束。 */
function dataflow(selected: CompositionCandidate[], requirements: QueryRequirements): { steps: CompositionStep[]; needs: string[]; warnings: string[] } {
  const available: AvailableResource[] = requirements.resources.filter(resource => !resource.collection).map(resource => ({ ref: resource.ref, entryId: null, port: resource }));
  const pending = [...selected], steps: CompositionStep[] = [], needs: string[] = [], warnings: string[] = [];
  while (pending.length) {
    let progress = false;
    for (let index = 0; index < pending.length; index++) {
      const candidate = pending[index]!;
      // 数据：当前步骤可见的根输入、完整记录及真实前序输出；算法：保留引用和来源，按同名寻找事实。
      const namedResources = (port: DataPort): AvailableResource[] => [...available,
        ...requirements.resources.filter(resource => resource.collection).map(resource => ({ ref: resource.ref, entryId: null, port: resource }))].filter(resource => resource.port.name === port.name);
      const scopes = requirements.needs.filter(need => candidate.capabilityIds.includes(need.capabilityId)).flatMap(need => need.resourceRefs ?? []);
      const priorConsumption = consumedResources(steps, requirements.resources);
      // 数据：本能力声明范围内的真实同名可选字段；算法：像必要事实一样绑定，类型错误保留缺口，不能静默丢弃stdin等原输入。
      const scopedInput = (port: DataPort): boolean => namedResources(port).some(resource => resource.entryId
        ? scopes.some(ref => inputCovered(ref, priorConsumption.get(resource.entryId!)))
        : scopes.some(ref => ref === resource.ref || ref.startsWith(resource.ref + '/') || resource.ref.startsWith(ref + '/')));
      const inputs = candidate.inputs?.filter(port => port.required || plannedControl(candidate, port, requirements.controlInputs ?? []) || scopedInput(port)) ?? [];
      // 数据：同名事实的端口；算法：沿用原控制值检查，不让控制授权覆盖真实字段。
      const actualNamed = (port: DataPort) => namedResources(port).map(resource => resource.port);
      if (inputs.some(port => plannedControl(candidate, port, requirements.controlInputs ?? []) && actualNamed(port).length
        && !actualNamed(port).some(resource => compatiblePorts(resource, port)))) continue;
      const controls = inputs.flatMap(port => {
        const control = plannedControl(candidate, port, requirements.controlInputs ?? []);
        // 数据：已有同名真实输入；算法：保留原来源绑定，控制授权不能覆盖或修复不兼容的事实字段。
        return control && !actualNamed(port).length ? [control] : [];
      });
      const boundInputs = inputs.filter(port => !controls.some(control => control.input === port.name));
      const bindings = inputBindings(boundInputs, available);
      const invocations = bindings === null ? collectionInvocations(boundInputs, requirements.resources, available) : null;
      if (bindings === null && !invocations) continue;
      if (candidate.inputs === null) warnings.push(candidate.entryId + ': input_schema_must_be_checked_at_mount');
      const allBindings = bindings ?? invocations!.flatMap(invocation => invocation.bindings);
      const dependsOn = [...new Set(allBindings.flatMap(binding => binding.sourceEntryId ? [binding.sourceEntryId] : []))];
      steps.push({ entryId: candidate.entryId, dependsOn, bindings: bindings ?? [], outputs: candidate.outputs, ...(invocations ? { invocations } : {}), ...(controls.length ? { controls } : {}) });
      if (invocations) warnings.push(candidate.entryId + ': ' + invocations.length + ' actual record calls required; complete outputs publish as arrays');
      for (const original of candidate.outputs ?? []) {
        const port = invocations ? collectionOutputPort(original) : original;
        available.push({ ref: 'step:' + candidate.entryId + ':' + port.name, entryId: candidate.entryId, port });
      }
      pending.splice(index--, 1); progress = true;
    }
    if (!progress) break;
  }
  for (const candidate of pending) needs.push(candidate.entryId + ': required_input_unavailable_ambiguous_or_incompatible');
  for (const output of requirements.requiredOutputs) if (!available.some(value => value.entryId !== null && compatiblePorts(value.port, output))) needs.push('required_output_unavailable:' + output.name);
  return { steps, needs, warnings };
}
/** 数据：已编译的实际绑定与原输入；算法：字段消费与完整集合分开传播，逐记录遍历不能冒充未传入工具的具体字段。 */
function consumedResources(steps: CompositionStep[], resources: InputResource[]): Map<string, InputConsumption> {
  const consumed = new Map<string, InputConsumption>();
  for (const step of steps) {
    const refs: InputConsumption = { fields: new Set<string>(), collections: new Set<string>() };
    for (const binding of [...step.bindings, ...(step.invocations ?? []).flatMap(invocation => invocation.bindings)]) {
      if (binding.sourceEntryId === null) refs.fields.add(binding.resource);
      else {
        const previous = consumed.get(binding.sourceEntryId);
        for (const ref of previous?.fields ?? []) refs.fields.add(ref);
        for (const ref of previous?.collections ?? []) refs.collections.add(ref);
      }
    }
    for (const resource of resources) {
      const scope = resource.collection;
      if (scope && step.invocations?.length === scope.size
        && Array.from({ length: scope.size }, (_, index) => scope.ref + '/' + index).every(ref => step.invocations!.some(invocation => invocation.resource === ref))) refs.collections.add(scope.ref);
    }
    consumed.set(step.entryId, refs);
  }
  return consumed;
}
/** 数据：明确选集与实际输入；算法：编译依赖和绑定，逐操作检查实际消费范围，保留全部执行缺口。 */
function evaluate(selected: CompositionCandidate[], requirements: QueryRequirements): CompositionPlan {
  const flow = dataflow(selected, requirements);
  const runnable = selected.filter(candidate => flow.steps.some(step => step.entryId === candidate.entryId));
  const consumed = consumedResources(flow.steps, requirements.resources);
  const covered = requirements.needs.filter(need => runnable.some(candidate => candidate.capabilityIds.includes(need.capabilityId)
    && (need.resourceRefs ?? []).every(ref => inputCovered(ref, consumed.get(candidate.entryId))))).map(need => need.id);
  const required = requirements.needs.filter(need => need.required), totalWeight = required.reduce((total, need) => total + need.weight, 0) || 1;
  const coverage = required.filter(need => covered.includes(need.id)).reduce((total, need) => total + need.weight, 0) / totalWeight;
  const missing = required.filter(need => !covered.includes(need.id));
  const needs = [...requirements.clarification, ...flow.needs, ...missing.map(need => 'missing_capability:' + need.capabilityId),
    ...missing.filter(need => need.resourceRefs).map(need => 'required_input_scope_not_covered:' + need.id)];
  const payload = { schemaVersion: 1 as const, status: needs.length === 0 && flow.steps.length > 0 ? 'ready' as const : 'partial' as const,
    query: requirements.query, entryIds: flow.steps.map(step => step.entryId), selectedEntryIds: selected.map(candidate => candidate.entryId).sort(),
    steps: flow.steps, covered, needs: [...new Set(needs)], warnings: [...new Set(flow.warnings)], coverage };
  return { ...payload, planDigest: hash(stableJson(payload)) };
}
/** 数据：Agent明确提交的完整选集、实际输入和执行约束；算法：只编译所选Entry，不搜索替代项或优化掉已承诺步骤。 */
export function composeEntries(requirements: QueryRequirements, candidates: CompositionCandidate[], overrides: Partial<CompositionPolicy> = {}): CompositionPlan {
  const policy = { ...COMPOSITION_POLICY, ...overrides };
  assert(Number.isInteger(policy.maxEntries) && policy.maxEntries >= 1 && policy.maxEntries <= MAX_RECOMMENDED_ENTRIES, 'maxEntries must be1..10');
  assert(requirements.resources.length <= 100 && new Set(requirements.resources.map(resource => resource.ref)).size === requirements.resources.length, 'Invalid resource count/identity');
  if (requirements.controlInputs) validateControlInputs(requirements.controlInputs, requirements.resources);
  for (const need of requirements.needs) {
    validateLabelId('cap', need.capabilityId); assert(Number.isFinite(need.weight) && need.weight > 0 && need.weight <= 10, 'Invalid capability weight');
    if (need.resourceRefs !== undefined) validateNeedResourceRefs(need.resourceRefs, requirements.resources);
  }
  for (const id of requirements.taskIds) validateLabelId('task', id);
  for (const id of requirements.stageIds) validateLabelId('stage', id);
  assert(candidates.length >= 1 && candidates.length <= policy.maxEntries && new Set(candidates.map(candidate => candidate.entryId)).size === candidates.length,
    'Execution selection must contain1..maxEntries unique candidates');
  assert(candidates.every(candidate => candidateIssue(candidate, policy) === null), 'Execution selection must contain only qualified candidates');
  return evaluate(candidates, requirements);
}
