// LOCKED: false
import assert from 'node:assert/strict';
import { TASKS, CAPABILITIES, STAGES } from '../common/medical-entry.js';
import { object, text } from '../common/json.js';
import type { CompositionCandidate } from './composition.js';

export const MAX_RECOMMENDED_ENTRIES = 10;
export interface SearchRequest { query: string; tags: string[] }
export interface EntryRecommendation { entryIds: string[]; missingCapabilities: string[] }
type TaggedEntry = Pick<CompositionCandidate, 'entryId' | 'score' | 'taskIds' | 'stageIds' | 'capabilityIds'>;
const taskIds = new Set(TASKS.map(term => term.id));
const capabilityIds = new Set(CAPABILITIES.map(term => term.id));
const stageIds = new Set(STAGES.map(term => term.id));
const knownIds = new Set([...taskIds, ...capabilityIds, ...stageIds]);

/** 数据：本次请求的统一标签数组；算法：只接受词表ID并去重，不从用户文本扩展词表或权限。 */
export function validateSearchTags(value: unknown): string[] {
  assert(Array.isArray(value) && value.length <= knownIds.size, 'Search tags must be an array of at most35 labels');
  assert(value.every(id => typeof id === 'string' && knownIds.has(id)), 'Unknown search tag');
  return [...new Set(value as string[])];
}

/** 数据：query与tags；算法：严格限制两个业务字段，保留原query，附件处理与输入绑定由Agent负责。 */
export function validateSearchRequest(value: unknown): SearchRequest {
  const row = object(value, 'search request');
  assert(Object.keys(row).length === 2 && Object.keys(row).every(key => key === 'query' || key === 'tags'), 'Search accepts only query and tags');
  const query = text(row.query, 'search.query', 8000);
  assert(query.trim().length >= 2, 'Search query needs at least2 characters');
  return { query, tags: validateSearchTags(row.tags) };
}

/** 数据：已核实候选、查询标签和本轮最高BM25；算法：按45/30/15/10融合，缺维度记0，不分配需求权重。 */
export function tagRelevance(candidate: TaggedEntry, tags: string[], maximumBm25: number): number {
  const normalized = validateSearchTags(tags);
  assert(Number.isFinite(candidate.score) && candidate.score >= 0 && Number.isFinite(maximumBm25) && maximumBm25 >= candidate.score, 'Invalid BM25 normalization');
  const ratio = (dimension: Set<string>, actual: string[]) => {
    const requested = normalized.filter(id => dimension.has(id));
    return requested.length ? requested.filter(id => actual.includes(id)).length / requested.length : 0;
  };
  return 0.45 * (maximumBm25 > 0 ? candidate.score / maximumBm25 : 0)
    + 0.30 * ratio(capabilityIds, candidate.capabilityIds)
    + 0.15 * ratio(taskIds, candidate.taskIds) + 0.10 * ratio(stageIds, candidate.stageIds);
}

/** 数据：最多100项已核实候选和tags；算法：贪心补充未覆盖能力，相关度与ID破同分，最多10项，不编译执行计划。 */
export function recommendEntries(candidates: readonly TaggedEntry[], tags: string[], maxEntries = MAX_RECOMMENDED_ENTRIES): EntryRecommendation {
  const normalized = validateSearchTags(tags);
  assert(Number.isInteger(maxEntries) && maxEntries >= 1 && maxEntries <= MAX_RECOMMENDED_ENTRIES, 'maxEntries must be1..10');
  assert(candidates.length <= 100 && new Set(candidates.map(candidate => candidate.entryId)).size === candidates.length, 'Expected at most100 unique candidates');
  const maximum = Math.max(0, ...candidates.map(candidate => candidate.score));
  const relevance = new Map(candidates.map(candidate => [candidate.entryId, tagRelevance(candidate, normalized, maximum)]));
  const compare = (left: TaggedEntry, right: TaggedEntry) => relevance.get(right.entryId)! - relevance.get(left.entryId)!
    || (left.entryId < right.entryId ? -1 : left.entryId > right.entryId ? 1 : 0);
  const uncovered = new Set(normalized.filter(id => capabilityIds.has(id)));
  if (uncovered.size === 0) return { entryIds: [...candidates].sort(compare).slice(0, 1).map(candidate => candidate.entryId), missingCapabilities: [] };
  const selected: string[] = [];
  while (uncovered.size && selected.length < maxEntries) {
    const gain = (candidate: TaggedEntry) => [...uncovered].filter(id => candidate.capabilityIds.includes(id)).length;
    const next = candidates.filter(candidate => !selected.includes(candidate.entryId) && gain(candidate) > 0)
      .sort((left, right) => gain(right) - gain(left) || compare(left, right))[0];
    if (!next) break;
    selected.push(next.entryId);
    for (const id of next.capabilityIds) uncovered.delete(id);
  }
  return { entryIds: selected, missingCapabilities: [...uncovered] };
}
