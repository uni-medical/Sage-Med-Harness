// LOCKED: false
import assert from 'node:assert/strict';
import { record, boundedText, stringList, validateLabelId, hash, stableJson } from '../common/medical-entry.js';
import type { JsonObject } from '../common/json.js';
import type { CompositionCandidate, DataPort, InputResource } from './composition.js';

export interface ControlInput {
  input: string; capabilityId: string; role: 'query' | 'question' | 'choice'; maxLength: number;
  entryId?: string; choices?: string[]; choicesFrom?: string;
  minItems?: number; maxItems?: number;
}
export interface PlannedControlInput extends ControlInput { required: boolean; ruleDigest: string }

/** 数据：应用显式授权和实际资源类型；算法：只接受检索/交互的有界字符串控制项，模型需求输出不能自行增加授权。 */
export function validateControlInputs(value: unknown, resources: InputResource[]): ControlInput[] {
  assert(Array.isArray(value) && value.length <= 12, 'Expected at most12 explicit control inputs');
  const rules = value.map(raw => {
    const row = record(raw, 'control input', ['input', 'capabilityId', 'role', 'maxLength', 'entryId', 'choices', 'choicesFrom', 'minItems', 'maxItems']);
    const input = boundedText(row.input, 'control.input', 64), capabilityId = boundedText(row.capabilityId, 'control.capabilityId', 100);
    assert(/^[A-Za-z_][A-Za-z0-9_-]*$/.test(input) && !['__proto__', 'prototype', 'constructor'].includes(input), 'Invalid control parameter name');
    validateLabelId('cap', capabilityId); assert(['cap.retrieve', 'cap.interact'].includes(capabilityId), 'Only retrieval/interaction may authorize model control parameters');
    const role = row.role; assert(role === 'query' || role === 'question' || role === 'choice', 'Invalid control role');
    assert(role !== 'query' || capabilityId === 'cap.retrieve', 'Query controls require cap.retrieve');
    assert(role !== 'question' || capabilityId === 'cap.interact', 'Question controls require cap.interact');
    const maxLength = row.maxLength; assert(typeof maxLength === 'number' && Number.isInteger(maxLength) && maxLength >= 1 && maxLength <= 2000, 'Control maxLength must be1..2000');
    const rule: ControlInput = { input, capabilityId, role, maxLength };
    if (row.entryId !== undefined) rule.entryId = boundedText(row.entryId, 'control.entryId', 1000);
    if (role === 'choice') {
      if (row.minItems !== undefined || row.maxItems !== undefined) {
        assert(typeof row.minItems === 'number' && Number.isInteger(row.minItems) && typeof row.maxItems === 'number' && Number.isInteger(row.maxItems)
          && row.minItems >= 1 && row.maxItems >= row.minItems && row.maxItems <= 100, 'Choice batch needs explicit1..100 item bounds');
        rule.minItems = row.minItems; rule.maxItems = row.maxItems;
      }
      assert((row.choices !== undefined) !== (row.choicesFrom !== undefined), 'Choice control requires exactly one fixed choice source');
      if (row.choices !== undefined) {
        rule.choices = stringList(row.choices, 'control.choices', 100);
        assert(rule.choices.length > 0 && new Set(rule.choices).size === rule.choices.length && rule.choices.every(v => v.length > 0 && v.length <= maxLength), 'Invalid control choices');
      } else {
        rule.choicesFrom = boundedText(row.choicesFrom, 'control.choicesFrom', 1000);
        assert(rule.choicesFrom.startsWith('input:/') && resources.some(port => port.ref === rule.choicesFrom && !port.collection && port.type === 'array' && (port.itemType === 'string' || port.itemType === undefined)), 'Choice source must be an actual string-array input resource');
      }
    } else assert(row.choices === undefined && row.choicesFrom === undefined && row.minItems === undefined && row.maxItems === undefined, 'Only choice controls may declare options or batches');
    return rule;
  });
  assert(new Set(rules.map(rule => rule.input)).size === rules.length, 'Control parameter policies must be unambiguous by name');
  return rules;
}

/** 数据：已核实候选、实际参数及应用政策；算法：仅匹配精确参数、能力和可选身份，不把路径/单位/坐标或数值伪装成控制文本。 */
export function plannedControl(candidate: CompositionCandidate, port: DataPort, rules: ControlInput[]): PlannedControlInput | null {
  const rule = rules.find(rule => rule.input === port.name && candidate.capabilityIds.includes(rule.capabilityId) && (!rule.entryId || rule.entryId === candidate.entryId));
  const shape = rule?.maxItems !== undefined ? port.type === 'array' && port.itemType === 'string'
    : port.type === 'string' || port.type === 'unknown' && port.acceptedTypes?.includes('string');
  if (!rule || !shape
    || port.format !== undefined || port.unit !== undefined || port.assembly !== undefined || port.coordinateSystem !== undefined) return null;
  const policy = { ...structuredClone(rule), required: port.required };
  return { ...policy, ruleDigest: hash(stableJson(policy)) };
}

/** 数据：冻结计划中的控制政策与模型字符串；算法：重核政策摘要、长度及真实选项，只返回model-proposal来源，不把它作为观测值。 */
export function checkControlValue(rule: PlannedControlInput, value: unknown, actualChoices?: unknown): JsonObject {
  const { ruleDigest, ...policy } = rule; assert(hash(stableJson(policy)) === ruleDigest, 'Control policy digest changed');
  const values = rule.maxItems === undefined ? [value] : stringList(value, 'control batch', rule.maxItems);
  if (rule.maxItems !== undefined) assert(rule.minItems !== undefined && values.length >= rule.minItems, 'Model choice batch is too short');
  assert(values.every(item => typeof item === 'string' && item.trim().length > 0 && item.length <= rule.maxLength && !/[\u0000-\u001f\u007f]/u.test(item)), 'Invalid or oversized model control text: ' + rule.input);
  if (rule.role === 'choice') {
    const choices = rule.choices ?? actualChoices;
    assert(Array.isArray(choices) && choices.length > 0 && choices.length <= 100 && choices.every(v => typeof v === 'string')
      && values.every(item => choices.includes(item as string)), 'Model choice is not in the actual allowed values: ' + rule.input);
  }
  return { input: rule.input, value: Array.isArray(value) ? [...value] : value as string, origin: 'model-proposal', role: rule.role, ruleDigest, ...(rule.choicesFrom ? { choicesFrom: rule.choicesFrom } : {}) };
}
