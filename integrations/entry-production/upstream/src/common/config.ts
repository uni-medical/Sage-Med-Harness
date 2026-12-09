// LOCKED: false
import assert from 'node:assert/strict';
import { keys, object } from './json.js';

export interface ModelRetryConfig { maxRetries: number; delayMs?: number }
export interface RuntimeConfig {
  catalogDirectory: string; installedManifest: string; dshNodeModules: string; runRoot: string;
  model: string; maxTokens: number; maxRequests: number | null; maxToolCalls: number | null; timeoutMs: number | null;
  passEnvironment: string[];
  modelRetry?: ModelRetryConfig;
  generatedInventory?: { serviceConfig: string; writerEntryId?: string };
  composition?: {
    inventoryPath?: string; labelIndexPath?: string; requireReviewedSecurity?: boolean; allowStateChanges?: boolean;
    maxEntries?: number;
  };
}

// 数据：可选部署重试配置；算法：默认零重试，显式设置最多两次，等待和重试仍受原任务总预算与取消约束。
export function resolveModelRetry(value: unknown): { maxRetries: number; delayMs: number } {
  if (value === undefined) return { maxRetries: 0, delayMs: 500 };
  const settings = object(value, 'modelRetry'); keys(settings, ['maxRetries', 'delayMs'], 'modelRetry');
  assert(Number.isSafeInteger(settings.maxRetries) && Number(settings.maxRetries) >= 0 && Number(settings.maxRetries) <= 2, 'modelRetry.maxRetries must be 0..2');
  const delayMs = settings.delayMs ?? 500;
  assert(Number.isSafeInteger(delayMs) && Number(delayMs) >= 1 && Number(delayMs) <= 5000, 'modelRetry.delayMs must be 1..5000');
  return { maxRetries: Number(settings.maxRetries), delayMs: Number(delayMs) };
}
