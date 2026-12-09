// LOCKED: false
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { object, json, type JsonObject, type Json } from '../common/json.js';
import { collectionOutputPort, MAX_COLLECTION_INVOCATIONS, type CompositionPlan, type CompositionStep, type DataPort, type InputBinding } from './composition.js';
import { checkControlValue } from './controls.js';

/** 数据：实际 JSON 和已冻结 JSON Pointer；算法：只读取自有字段，不访问原型或推断不存在的值。 */
export function pointerValue(value: unknown, pointer: string): unknown {
  if (pointer === '') return value;
  assert(pointer.startsWith('/'), 'Invalid dataflow pointer');
  for (const raw of pointer.slice(1).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    assert(value !== null && typeof value === 'object' && Object.hasOwn(value, key), 'Actual output/input field is missing: ' + pointer);
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}
/** 数据：真实工具结果；算法：只解开已有 MCP data/CLI stdout 两种明确封装，其他对象保持原样。 */
export function actualOutput(result: JsonObject): Json {
  if (Object.hasOwn(result, 'data')) return json(result.data);
  if (typeof result.stdout === 'string') { try { return json(JSON.parse(result.stdout)); } catch { return result.stdout; } }
  return result;
}
/** 数据：实际值与声明类型；算法：核对基本 JSON 类型，不把结构正确推导为医学正确。 */
function assertPort(value: unknown, port: DataPort): void {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
  const accepted = port.acceptedTypes ?? [port.type];
  assert(accepted.some(expected => expected === 'unknown' || type === expected || expected === 'integer' && typeof value === 'number' && Number.isSafeInteger(value)), 'Actual dataflow value violates declared type: ' + port.name);
  if (typeof value === 'number') assert(Number.isFinite(value), 'Nonfinite dataflow value');
  if (Array.isArray(value) && port.itemType) for (const item of value) assertPort(item, { name: port.name + '[]', type: port.itemType, required: true });
}

export class ExecutionDataflow {
  private readonly outputs = new Map<string, Json>();
  private readonly completed = new Map<string, Map<number, Json>>();
  private readonly pending = new Map<string, { index: number; resource: string; epoch: number }>();
  private planDigest = '';
  private epoch = 0;
  private inputs: JsonObject;
  /** 数据：显式应用输入；算法：每个任务独立保存实际输出，不能继承另一任务的输入或预测结果。 */
  constructor(inputs: JsonObject) { this.inputs = structuredClone(inputs); }
  /** 数据：明确接受的新计划；算法：清空旧输出与逐记录完成状态，执行中的集合调用不能被重规划抢占。 */
  reset(inputs?: JsonObject): void {
    assert(this.pending.size === 0, 'Cannot replan while a collection invocation is pending');
    if (inputs) this.inputs = structuredClone(inputs);
    this.outputs.clear(); this.completed.clear(); this.planDigest = ''; this.epoch++;
  }
  /** 数据：当前计划摘要；算法：计划变化时开启新代次，异步旧返回不能成为新计划的依赖。 */
  private activate(plan: CompositionPlan): void {
    if (plan.planDigest !== this.planDigest) { this.reset(); this.planDigest = plan.planDigest; }
  }
  /** 数据：本次绑定代次；算法：由执行器在等待真实工具前记录，返回时重新核对。 */
  get version(): number { return this.epoch; }
  /** 数据：当前已接受组合；算法：计划改变时清空旧的中间状态，依赖必须在本计划中重新取得。 */
  private step(plan: CompositionPlan, entryId: string): CompositionStep {
    this.activate(plan);
    const step = plan.steps.find(step => step.entryId === entryId); assert(step, 'Entry has no executable step in the accepted composition');
    if (step.invocations) assert(step.bindings.length === 0 && step.invocations.length >= 1 && step.invocations.length <= MAX_COLLECTION_INVOCATIONS
      && new Set(step.invocations.map(row => row.resource)).size === step.invocations.length, 'Invalid collection invocation plan');
    return step;
  }
  /** 数据：一份冻结绑定与实际值；算法：保持原单值绑定，集合生产者仅在全部成功后按原顺序发布数组。 */
  private apply(plan: CompositionPlan, bindings: InputBinding[], args: JsonObject): JsonObject {
    const bound: JsonObject = structuredClone(args);
    for (const binding of bindings) {
      let value: unknown;
      if (binding.sourceEntryId) {
        const producer = plan.steps.find(step => step.entryId === binding.sourceEntryId);
        const port = producer?.outputs?.find(port => port.name === binding.output); assert(port, 'Missing producer output contract');
        const path = port.path ?? (port.name === '$' ? '' : '/' + port.name);
        const output = this.outputs.get(binding.sourceEntryId);
        if (producer!.invocations) {
          assert(Array.isArray(output) && output.length === producer!.invocations.length, 'Collection dependency has no complete actual output');
          value = output.map(row => pointerValue(row, path)); assertPort(value, collectionOutputPort(port));
        } else { value = pointerValue(output, path); assertPort(value, port); }
      } else {
        assert(binding.resource.startsWith('input:/'), 'Unsupported input resource reference'); value = pointerValue(this.inputs, binding.resource.slice('input:'.length));
      }
      if (binding.input === '$') {
        assert(typeof value === 'object' && value !== null && !Array.isArray(value), 'A whole tool argument binding must be an object');
        assert(Object.keys(bound).length === 0 || isDeepStrictEqual(bound, value), 'Model arguments conflict with actual bound input');
        return object(value, 'bound whole arguments');
      }
      assert(!Object.hasOwn(bound, binding.input) || isDeepStrictEqual(bound[binding.input], value), 'Model arguments conflict with actual bound input: ' + binding.input);
      Object.defineProperty(bound, binding.input, { value: json(value), enumerable: true, writable: true, configurable: true });
    }
    return bound;
  }
  /** 数据：模型参数与未完成记录；算法：要求完整参数来自同一记录，歧义拒绝；相同参数的重复记录仍逐条实际执行。 */
  bind(plan: CompositionPlan, entryId: string, args: JsonObject): JsonObject {
    const step = this.step(plan, entryId);
    this.controlArguments(plan, entryId, args);
    assert(step.dependsOn.every(id => this.outputs.has(id)), 'Dataflow dependency has no successful actual output');
    if (!step.invocations) return this.apply(plan, step.bindings, args);
    assert(!this.pending.has(entryId), 'Previous collection invocation is still pending');
    const completed = this.completed.get(entryId) ?? new Map<number, Json>();
    const matches: { index: number; resource: string; args: JsonObject }[] = [];
    for (const [index, invocation] of step.invocations.entries()) {
      if (completed.has(index)) continue;
      try { matches.push({ index, resource: invocation.resource, args: this.apply(plan, invocation.bindings, args) }); }
      catch { /* 数据：不匹配的一整条记录；算法：整行排除，绝不从另一行补齐部分参数。 */ }
    }
    assert(matches.length > 0, 'No unfinished input record matches all arguments; do not mix records or repeat completed records without replanning');
    assert(matches.every(row => isDeepStrictEqual(row.args, matches[0]!.args)), 'Input record is ambiguous; provide identifying original parameter values');
    const match = matches[0]!; this.pending.set(entryId, { index: match.index, resource: match.resource, epoch: this.epoch });
    return match.args;
  }
  /** 数据：本次模型控制值和冻结政策；算法：只在明确授权的控制位置接受字符串，选项从原实际输入读取，元数据不传给上游。 */
  controlArguments(plan: CompositionPlan, entryId: string, args: JsonObject): JsonObject[] {
    const step = plan.steps.find(step => step.entryId === entryId); assert(step, 'Unknown control step');
    return (step.controls ?? []).filter(rule => rule.required || Object.hasOwn(args, rule.input))
      .map(rule => checkControlValue(rule, args[rule.input], rule.choicesFrom ? pointerValue(this.inputs, rule.choicesFrom.slice('input:'.length)) : undefined));
  }
  /** 数据：本次已冻结记录；算法：只暴露逻辑输入位置，附到实际观察，不向上游工具插入额外参数。 */
  currentRecord(entryId: string): string | null { return this.pending.get(entryId)?.resource ?? null; }
  /** 数据：失败或指南调用的绑定；算法：只释放同一代次、同一记录的等待状态，允许重试且不误清另一并发调用。 */
  reject(entryId: string, resource: string, epoch: number): void {
    const pending = this.pending.get(entryId);
    if (pending?.resource === resource && pending.epoch === epoch) this.pending.delete(entryId);
  }
  /** 数据：计划中的完整集合；算法：未实际成功返回的每条记录都保留缺口，不能通过最终回答省略。 */
  remainingNeeds(plan: CompositionPlan): string[] {
    this.activate(plan);
    return plan.steps.flatMap(step => (step.invocations ?? []).flatMap((row, index) => this.completed.get(step.entryId)?.has(index)
      ? [] : ['unexecuted_input_record:' + step.entryId + ':' + row.resource]));
  }
  /** 数据：成功的非指南返回；算法：核对已声明输出后才供后续步骤使用，失败和 help 不进入数据流。 */
  observe(plan: CompositionPlan, entryId: string, result: JsonObject, epoch?: number): void {
    if (epoch !== undefined) assert(epoch === this.epoch && plan.planDigest === this.planDigest, 'Actual output belongs to a superseded dataflow plan');
    const step = this.step(plan, entryId), value = actualOutput(result);
    for (const port of step.outputs ?? []) assertPort(pointerValue(value, port.path ?? (port.name === '$' ? '' : '/' + port.name)), port);
    if (!step.invocations) { this.outputs.set(entryId, value); return; }
    const pending = this.pending.get(entryId); assert(pending?.epoch === this.epoch, 'Collection output has no actual bound invocation');
    const completed = this.completed.get(entryId) ?? new Map<number, Json>(); completed.set(pending.index, value);
    this.completed.set(entryId, completed); this.pending.delete(entryId);
    if (completed.size === step.invocations.length) this.outputs.set(entryId, step.invocations.map((_row, index) => completed.get(index)!));
  }
}
