// LOCKED: false
// 数据：07/08/09 共用契约；算法：统一引入词表、摘要和模型预算，避免各板块复制另一套定义。
import type * as Common from '../../packages/medical-entry-common/src/index.js';
export type * from '../../packages/medical-entry-common/src/index.js';
export type RequestBudget = Common.RequestBudget;

// 数据：源码与 dist/src 两种模块位置；算法：定位同一共享实现，避免编译后相对路径多一层。
const moduleUrl = new URL('../../packages/medical-entry-common/src/index.ts', import.meta.url);
const common: typeof Common = await import(moduleUrl.href);
export const EvidenceLogger = common.my_logger;
export const { hash, stableJson, validateLabelId, record, boundedText, stringList, entrySubject, entryArtifactPin, sameSubject,
  ownedFile, readBoundFile, readRegularFile, readOriginalInventory, writeArtifact, readMaterial,
  TAXONOMY_VERSIONS, TAXONOMY_DIGEST, PROMPT_VERSION, TASKS, CAPABILITIES, STAGES, terms, tagFor,
  FLASH_ALIAS, FLASH_VERSION, FLASH_DOCUMENTATION, FLASH_PRICE, FLASH_MAX_OUTPUT_TOKENS, MAX_TIMER_DELAY_MS, localLimit, deadlineSignal, maximumModelBudget, LABEL_BUDGET, RequestBudget,
  DeepSeekJsonClient, captureFlashModelVersion, validateModelIdentity, boundedMap, backoff } = common;
