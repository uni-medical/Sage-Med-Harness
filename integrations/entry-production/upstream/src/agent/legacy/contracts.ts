// LOCKED: false
import assert from 'node:assert/strict';
import { json, object, text, strings, keys, type Json, type JsonObject } from '../../common/json.js';
import type { Phase, TraceEvent } from '../../common/trace.js';
export { json, object, text, strings, keys, type Json, type JsonObject } from '../../common/json.js';
export type { Phase, TraceEvent } from '../../common/trace.js';

export type Status = 'completed' | 'partial' | 'blocked' | 'failed' | 'cancelled';
export interface Limits {
  maxRounds: number;
  maxCalls: number;
  timeoutMs: number;
  operationTimeoutMs: number;
  maxEvidenceBytes: number;
}
export interface TaskSpec {
  id: string;
  goal: string;
  inputs: { id: string; content: Json; source: string }[];
  constraints: string[];
  limits: Limits;
}
export interface CapabilityAsset {
  id: string;
  description: string;
  forms: ('mcp' | 'cli' | 'plugin' | 'skill' | 'native')[];
  usage: 'invoke' | 'load' | 'mount';
  source: string;
  version: string;
  parameters: JsonObject;
  provenance?: JsonObject;
}
export interface Action { capabilityId: string; input: JsonObject; why: string }
export interface Plan { summary: string; gaps: string[]; actions: Action[] }
export interface Claim { text: string; evidenceIds: string[] }
export interface Decision {
  action: 'finish' | 'collect' | 'replan' | 'clarify';
  answer: string;
  claims: Claim[];
  needs: string[];
  actions: Action[];
}
export interface Evidence {
  id: string;
  kind: 'input' | 'observation' | 'execution_error' | 'guidance' | 'activation';
  content: Json;
  source: string;
  version: string;
  timestamp: string;
  operationId: string | null;
  verification: 'supplied' | 'observed' | 'failed';
  duplicateOf: string | null;
}
export interface AgentView {
  task: TaskSpec;
  assets: CapabilityAsset[];
  evidence: Evidence[];
  plans: Plan[];
  decisions: Decision[];
  usage: { rounds: number; calls: number };
}
export interface AgentPolicy {
  plan(view: AgentView, signal: AbortSignal): Promise<unknown>;
  decide(view: AgentView, signal: AbortSignal): Promise<unknown>;
}
export type CapabilityResult =
  | { ok: true; content: Json; stopRequested?: boolean }
  | { ok: false; error: { code: string; message: string } };
export interface CapabilityPort {
  list(signal: AbortSignal): Promise<CapabilityAsset[]>;
  execute(action: Action, context: { runId: string; operationId: string; signal: AbortSignal }): Promise<CapabilityResult>;
}
export interface RunResult extends AgentView {
  runId: string;
  status: Status;
  reason: string;
  answer: string;
  claims: Claim[];
  unresolved: string[];
  trace: TraceEvent[];
  validation: {
    taskCompletion: 'policy_reported' | 'incomplete';
    citationIntegrity: 'passed' | 'not_assessed';
    scientificValidity: 'not_assessed';
  };
}

export const DEFAULT_LIMITS: Limits = {
  maxRounds: 6, maxCalls: 12, timeoutMs: 120_000,
  operationTimeoutMs: 30_000, maxEvidenceBytes: 2_000_000,
};

// 数据：应用任务；算法：验证输入身份与限制，为省略的预算补默认值。
export function parseTask(value: unknown): TaskSpec {
  const data = object(value, 'task');
  keys(data, ['_locked', 'id', 'goal', 'inputs', 'constraints', 'limits'], 'task');
  const rawLimits = object(data.limits ?? {}, 'limits');
  keys(rawLimits, Object.keys(DEFAULT_LIMITS), 'limits');
  const limits = { ...DEFAULT_LIMITS, ...rawLimits } as Limits;
  const ceilings: Limits = { maxRounds: 100, maxCalls: 1000, timeoutMs: 3_600_000, operationTimeoutMs: 600_000, maxEvidenceBytes: 16_000_000 };
  for (const key of Object.keys(limits) as (keyof Limits)[]) {
    assert(Number.isSafeInteger(limits[key]) && limits[key] > 0 && limits[key] <= ceilings[key], `limits.${key} 超出范围`);
  }
  const rawInputs = data.inputs ?? [];
  assert(Array.isArray(rawInputs) && rawInputs.length <= 100, 'inputs 最多 100 项');
  const inputs = rawInputs.map((input, i) => {
    const row = object(input, `inputs[${i}]`);
    keys(row, ['id', 'content', 'source'], 'input');
    assert(Object.hasOwn(row, 'content'), 'input 缺少 content');
    return { id: text(row.id, 'input.id', 200), content: row.content!, source: text(row.source, 'input.source', 2000) };
  });
  assert(new Set(inputs.map((i) => i.id)).size === inputs.length, 'input.id 不能重复');
  assert(Buffer.byteLength(JSON.stringify(inputs)) <= limits.maxEvidenceBytes, '输入超出证据大小预算');
  return { id: text(data.id, 'task.id', 200), goal: text(data.goal, 'task.goal'), inputs,
    constraints: strings(data.constraints ?? [], 'constraints'), limits };
}

// 数据：底座资产列表；算法：验证唯一身份、使用语义及模型可见参数说明。
export function parseAssets(value: unknown): CapabilityAsset[] {
  assert(Array.isArray(value) && value.length <= 1000, '能力列表最多 1000 项');
  const assets = value.map((v) => {
    const row = object(v, 'asset');
    const forms = strings(row.forms, 'asset.forms');
    assert(forms.length > 0 && forms.every((f) => ['mcp', 'cli', 'plugin', 'skill', 'native'].includes(f)), 'asset.forms 无效');
    assert(['invoke', 'load', 'mount'].includes(String(row.usage)), 'asset.usage 无效');
    return { id: text(row.id, 'asset.id', 200), description: text(row.description, 'asset.description'),
      forms: forms as CapabilityAsset['forms'], usage: row.usage as CapabilityAsset['usage'],
      source: text(row.source, 'asset.source', 2000), version: text(row.version, 'asset.version', 200),
      parameters: object(row.parameters, 'asset.parameters'),
      ...(row.provenance === undefined ? {} : { provenance: object(row.provenance, 'asset.provenance') }) };
  });
  assert(new Set(assets.map((a) => a.id)).size === assets.length, '能力 ID 不能重复');
  return assets;
}

// 数据：模型提出的动作；算法：只允许使用已发现能力，调用参数留给对应底座验证。
export function parseActions(value: unknown, assets: CapabilityAsset[]): Action[] {
  assert(Array.isArray(value) && value.length <= 100, 'actions 必须是最多 100 项的数组');
  return value.map((v) => {
    const row = object(v, 'action');
    keys(row, ['capabilityId', 'input', 'why'], 'action');
    const capabilityId = text(row.capabilityId, 'capabilityId', 200);
    assert(assets.some((a) => a.id === capabilityId), `未知能力：${capabilityId}`);
    return { capabilityId, input: object(row.input, 'action.input'), why: text(row.why, 'action.why') };
  });
}

// 数据：规划输出；算法：验证完整计划，避免先执行部分动作再发现无效能力。
export function parsePlan(value: unknown, assets: CapabilityAsset[]): Plan {
  const row = object(value, 'plan');
  keys(row, ['summary', 'gaps', 'actions'], 'plan');
  return { summary: text(row.summary, 'plan.summary'), gaps: strings(row.gaps, 'plan.gaps'), actions: parseActions(row.actions, assets) };
}

// 数据：决策与当前证据；算法：校验引用和后续动作，禁止把执行错误或加载状态当作任务事实。
export function parseDecision(value: unknown, view: AgentView): Decision {
  const row = object(value, 'decision');
  keys(row, ['action', 'answer', 'claims', 'needs', 'actions'], 'decision');
  assert(['finish', 'collect', 'replan', 'clarify'].includes(String(row.action)), 'decision.action 无效');
  assert(typeof row.answer === 'string' && row.answer.length <= 50_000, 'answer 必须是字符串');
  assert(Array.isArray(row.claims) && row.claims.length <= 100, 'claims 必须是数组');
  const claims = row.claims.map((value) => {
    const claim = object(value, 'claim');
    keys(claim, ['text', 'evidenceIds'], 'claim');
    const ids = strings(claim.evidenceIds, 'evidenceIds');
    assert(ids.length > 0, '每项结论必须引用证据');
    for (const id of ids) assert(view.evidence.some((e) => e.id === id && ['input', 'observation'].includes(e.kind)), `不可引用的证据：${id}`);
    return { text: text(claim.text, 'claim.text'), evidenceIds: [...new Set(ids)] };
  });
  const decision: Decision = { action: row.action as Decision['action'], answer: row.answer, claims,
    needs: strings(row.needs, 'needs'), actions: parseActions(row.actions, view.assets) };
  if (decision.action === 'finish') {
    assert(decision.answer.trim() && claims.length > 0, '完成回复必须包含回答及带引用的结论');
  }
  if (decision.action === 'collect') assert(decision.actions.length > 0, '继续搜集必须提供动作');
  else assert(decision.actions.length === 0, '只有 collect 决策可以携带动作');
  if (decision.action === 'clarify' || decision.action === 'replan') assert(decision.needs.length > 0, '澄清或重规划必须说明缺口');
  return decision;
}
