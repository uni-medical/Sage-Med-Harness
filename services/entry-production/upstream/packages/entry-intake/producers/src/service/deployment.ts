// LOCKED: false
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { captureFlashModelVersion, DeepSeekJsonClient, record, my_logger, hash, FLASH_ALIAS, FLASH_VERSION, FLASH_DOCUMENTATION, type ModelClient } from '../../../../medical-entry-common/src/index.js';
import { EntryProductionService } from './service.js';
import { GeneratedEntryPool } from './pool.js';
import { createProgramRuntime, type ProgramRuntimeConfig } from './runtime.js';
import type { GeneratedPolicy, GeneratedRuntime } from './quality.js';

/** 数据：部署指定的模型版本；算法：搜索只核对既有回执，实际模型调用前才验证官方版本并读取凭据，不伪造已核实的版本证据。 */
function deferredModel(logger: my_logger, baseUrl?: string, modelName?: string): ModelClient {
  let client: DeepSeekJsonClient | undefined;
  const model: ModelClient = {
    identity: { mode: 'deepseek-api', alias: FLASH_ALIAS, thinking: 'disabled', endpoint: (baseUrl ?? 'https://api.deepseek.com').replace(/\/$/, '') + '/chat/completions', requestModel: modelName ?? FLASH_ALIAS, versionEvidence: {
      alias: FLASH_ALIAS, version: FLASH_VERSION, sourceUrl: FLASH_DOCUMENTATION, checkedAt: '', documentSha256: '',
    } },
    async complete(...args) { return (await ready(args[4])).complete(...args); },
    async chat(...args) { return (await ready(args[5])).chat(...args); },
  };
  // 数据：首次写入/检查请求；算法：保持原模型验证要求，取消或初始化失败不会留下可调用的客户端。
  async function ready(signal?: AbortSignal): Promise<DeepSeekJsonClient> {
    signal?.throwIfAborted();
    if (!client) {
      const evidence = await captureFlashModelVersion(fetch, signal); signal?.throwIfAborted();
      client = new DeepSeekJsonClient(evidence, logger, { ...(baseUrl ? { baseUrl } : {}), ...(modelName ? { model: modelName } : {}) }); model.identity = client.identity;
    }
    return client;
  }
  return model;
}

/** 数据：部署配置路径；算法：HTTP与08共用同一服务组装，调用方不能通过query改变运行器、读取范围或政策。 */
export async function createEntryService(file: string) {
  const configPath = resolve(file), base = dirname(configPath), config = record(JSON.parse(await readFile(configPath, 'utf8')), 'service config',
    ['_locked', 'host', 'port', 'poolRoot', 'repositoryRoot', 'repository', 'readRoots', 'maxBodyBytes', 'policy', 'programs', 'runtimeModule', 'modelBaseUrl', 'modelName']);
  const repositoryRoot = resolve(base, String(config.repositoryRoot ?? fileURLToPath(new URL('../../../../../', import.meta.url))));
  const host = String(config.host ?? '127.0.0.1'), port = Number(config.port ?? 8093), token = process.env.ENTRY_API_TOKEN;
  assert(Number.isSafeInteger(port) && port >= 0 && port <= 65535 && (['127.0.0.1', '::1'].includes(host) || token), 'public_listening_requires_ENTRY_API_TOKEN');
  const ecosystem = resolve(repositoryRoot, '../..');
  const pool = new GeneratedEntryPool(resolve(base, String(config.poolRoot ?? fileURLToPath(new URL('../../../runs/generated-entry-pool', import.meta.url)))),
    [resolve(repositoryRoot, 'data'), resolve(ecosystem, '04_-catalog-cli-adaptation/dsh-med-catalog-input/development/inventory')]);
  await pool.initialize(); const logger = new my_logger(resolve(pool.root, 'service.jsonl'));
  assert(config.modelBaseUrl === undefined || typeof config.modelBaseUrl === 'string', 'modelBaseUrl_requires_string');
  assert(config.modelName === undefined || typeof config.modelName === 'string', 'modelName_requires_string');
  const model = deferredModel(logger, config.modelBaseUrl as string | undefined, config.modelName as string | undefined);
  assert(Array.isArray(config.readRoots) && config.readRoots.every(value => typeof value === 'string'), 'readRoots_required');
  const policy = record(config.policy, 'policy', ['id', 'version', 'requireLicense', 'allowedLicenses', 'blockingPatterns']) as unknown as GeneratedPolicy;
  assert(typeof policy.id === 'string' && policy.id && typeof policy.version === 'string' && typeof policy.requireLicense === 'boolean' && Array.isArray(policy.allowedLicenses) && Array.isArray(policy.blockingPatterns), 'invalid_policy');
  const runtimes: GeneratedRuntime[] = [];
  if (config.programs !== undefined) {
    assert(Array.isArray(config.programs), 'programs_requires_array');
    for (const program of config.programs) runtimes.push(createProgramRuntime(record(program, 'trusted program') as unknown as ProgramRuntimeConfig));
  }
  if (config.runtimeModule !== undefined) {
    const module = record(config.runtimeModule, 'runtimeModule', ['path', 'sha256']), path = resolve(base, String(module.path));
    assert(hash(await readFile(path)) === module.sha256, 'runtime_module_digest_changed');
    const extension = await import(pathToFileURL(path).href) as { createRuntimes(): Promise<GeneratedRuntime[]> };
    const extra = await extension.createRuntimes(); assert(Array.isArray(extra), 'runtime_module_requires_createRuntimes');
    for (const runtime of extra) runtimes.push({ ...runtime, environmentFiles: [...runtime.environmentFiles, { path, sha256: String(module.sha256) }] });
  }
  const service = new EntryProductionService({ pool, model, policy, runtimes, logger,
    reader: { repositoryRoot, repository: String(config.repository ?? 'uni-medical/awesome-dsh-med-plugin'), readRoots: config.readRoots.map(value => resolve(base, value as string)) } });
  return { service, host, port, token, logger, pool, maxBodyBytes: config.maxBodyBytes ? Number(config.maxBodyBytes) : undefined };
}
