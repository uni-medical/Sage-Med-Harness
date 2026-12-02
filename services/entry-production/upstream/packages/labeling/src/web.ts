// LOCKED: false
import assert from 'node:assert/strict';
import { record, boundedText, hash, stableJson, backoff, my_logger, type ModelTool, type RecordValue } from '../../medical-entry-common/src/index.js';

export const WEB_TOOLS: ModelTool[] = [
  { type: 'function', function: { name: 'web_search', description: '通过DeepSeek官方Search查找本Entry资料；结果只用于定位，引用正文须再web_fetch。',
    parameters: { type: 'object', properties: { query: { type: 'string', minLength: 1, maxLength: 128 }, count: { type: 'integer', minimum: 1, maximum: 50 }, need_content: { type: 'boolean' } }, required: ['query'], additionalProperties: false } } },
  { type: 'function', function: { name: 'web_fetch', description: '通过DeepSeek官方Fetch读取来源；运行时保存正文并返回可引用的materialId或版本/Tool归属缺口。',
    parameters: { type: 'object', properties: { url: { type: 'string', maxLength: 8192 } }, required: ['url'], additionalProperties: false } } },
];
export interface WebRequest { at: string; endpoint: string; status: number | null; requestDigest: string; error?: string }
export interface WebReply { value: RecordValue; requests: WebRequest[] }
export interface WebClient { mode: 'deepseek-api' | 'injected-transport' | 'fixture'; execute(name: string, args: RecordValue, signal?: AbortSignal): Promise<WebReply> }

/** 数据：工具参数；算法：执行官方长度、类型和URL校验，拒绝额外字段及URL凭据。 */
export function webArguments(name: string, value: unknown): RecordValue {
  if (name === 'web_search') {
    const row = record(value, 'web_search', ['query', 'count', 'need_content']);
    const query = boundedText(row.query, 'Search query', Number.MAX_SAFE_INTEGER), count = row.count ?? 10, needContent = row.need_content ?? false;
    assert([...query].length <= 128, 'Search query exceeds 128 Unicode characters');
    assert(Number.isInteger(count) && Number(count) >= 1 && Number(count) <= 50 && typeof needContent === 'boolean', 'Invalid Search parameters');
    return { query, count, need_content: needContent };
  }
  assert(name === 'web_fetch', 'Unregistered web tool');
  const row = record(value, 'web_fetch', ['url']), url = boundedText(row.url, 'Fetch URL', 8192), parsed = new URL(url);
  assert(['https:', 'http:'].includes(parsed.protocol) && parsed.hostname && !parsed.username && !parsed.password, 'Fetch requires an HTTP(S) URL without credentials');
  parsed.hash = ''; return { url: boundedText(parsed.href, 'Normalized Fetch URL', 8192) };
}

export class DeepSeekWebClient implements WebClient {
  readonly mode: WebClient['mode'];
  private readonly fetcher: typeof fetch;
  private readonly key: string;
  /** 数据：环境密钥与可注入传输；算法：固定官方端点，测试传输明确标记，不记录认证头。 */
  constructor(private readonly logger = new my_logger(), options: { fetcher?: typeof fetch; apiKey?: string } = {}) {
    this.mode = options.fetcher ? 'injected-transport' : 'deepseek-api'; this.fetcher = options.fetcher ?? fetch;
    this.key = options.apiKey ?? process.env.DEEPSEEK_API_KEY ?? '';
    assert(this.key.trim().length >= 8, 'DEEPSEEK_API_KEY is required for Search/Fetch');
  }
  /** 数据：模型提出的工具调用；算法：请求官方只读API，短暂故障重试一次，返回所有实际HTTP尝试。 */
  async execute(name: string, args: RecordValue, signal?: AbortSignal): Promise<WebReply> {
    const input = webArguments(name, args), endpoint = 'https://api.deepseek.com/v1/tools/' + (name === 'web_search' ? 'search' : 'fetch');
    const requests: WebRequest[] = [];
    for (let attempt = 0; ; attempt++) {
      signal?.throwIfAborted();
      const receipt: WebRequest = { at: new Date().toISOString(), endpoint, status: null, requestDigest: hash(stableJson(input)) }; requests.push(receipt);
      try {
        const response = await this.fetcher(endpoint, { method: 'POST', headers: { Authorization: 'Bearer ' + this.key, 'Content-Type': 'application/json' },
          body: JSON.stringify(input), ...(signal ? { signal } : {}), redirect: 'error' });
        receipt.status = response.status;
        if (!response.ok) {
          receipt.error = 'DeepSeek web HTTP ' + response.status;
          this.logger.record('label_web_http', receipt);
          if (attempt === 0 && (response.status === 408 || response.status === 429 || response.status >= 500)) { await backoff(attempt, signal); continue; }
          return { value: { error: receipt.error }, requests };
        }
        const body = record(await response.json(), 'DeepSeek web response');
        this.logger.record('label_web_http', receipt);
        if (name === 'web_fetch') {
          const content = boundedText(body.content, 'Fetched content', Number.MAX_SAFE_INTEGER);
          return { value: { title: typeof body.title === 'string' ? body.title : '', content }, requests };
        }
        assert(Array.isArray(body.results), 'Search results are missing');
        const results = body.results.map(raw => {
          const result = record(raw, 'Search result');
          return { title: typeof result.title === 'string' ? result.title : '', url: boundedText(result.url, 'Search result URL', 8192),
            snippet: typeof result.snippet === 'string' ? result.snippet : '', summary: typeof result.summary === 'string' ? result.summary : '' };
        });
        return { value: { results, notice: '搜索结果仅供定位；引用须web_fetch取得正文及materialId。' }, requests };
      } catch (error) {
        if (signal?.aborted) throw error;
        receipt.error = error instanceof TypeError ? 'Web network failure' : 'Invalid Search/Fetch response';
        this.logger.record('label_web_http', receipt);
        if (attempt === 0 && error instanceof TypeError) { await backoff(attempt, signal); continue; }
        return { value: { error: receipt.error }, requests };
      }
    }
  }
}
