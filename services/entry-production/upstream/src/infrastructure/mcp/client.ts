// LOCKED: false
import assert from 'node:assert/strict';
import { readFile, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { object, text, type JsonObject } from '../../common/json.js';
import { verifyInstalledEntry, type InstalledEntry } from '../inventory/manifest.js';
import { normalizeToolSchema } from './schema.js';
import { dependency } from '../../utils/modules.js';
import { MAX_TIMER_DELAY_MS } from '../../common/medical-entry.js';
export { dependency } from '../../utils/modules.js';

// 数据：MCP 返回；算法：保留原始协议内容，并单独提供可读 JSON，文本不伪装成结构化结果。
export function mcpData(result: any): JsonObject {
  if (result.structuredContent && typeof result.structuredContent === 'object') return object(result.structuredContent, 'MCP structuredContent');
  const texts = (result.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text);
  if (texts.length === 1) {
    try { return object(JSON.parse(texts[0]), 'MCP JSON'); } catch { /* 保留非 JSON 文本。 */ }
  }
  return { text: texts.join('\n') };
}

export class InstalledMcp {
  readonly clients: { close(): Promise<void> }[] = [];
  // 数据：受管安装和依赖目录；算法：所有服务只在当前任务生命周期中启动和释放。
  constructor(private readonly modules: string, private readonly roots: string[], private readonly cwd: string, private readonly passEnvironment: string[], private readonly maximumLimits = false) {}
  // 数据：一条已安装 MCP 能力；算法：解析固定摘要的安装补丁、握手取实际 schema，只绑定选中的工具。
  async mount(entry: InstalledEntry, signal: AbortSignal): Promise<{ parameters: JsonObject; description: string; execute(args: JsonObject, signal: AbortSignal): Promise<JsonObject> }> {
    await verifyInstalledEntry(entry, this.roots);
    const receipt = object(JSON.parse(await readFile(entry.receipt.path, 'utf8')), 'receipt');
    const details = object(object(receipt.plan, 'plan').details, 'details');
    const { parseDocument } = await dependency(this.modules, 'yaml/dist/index.js');
    // 数据：!!js 环境引用；算法：只接受 process.env.NAME 形式，绝不执行 YAML 中的 JavaScript。
    const tag = { tag: 'tag:yaml.org,2002:js', resolve(value: string) {
      assert(/^process\.env\.[A-Za-z_][A-Za-z0-9_]*$/.test(value), '补丁含非环境引用的 !!js');
      return { envReference: value.slice('process.env.'.length) };
    } };
    const document = parseDocument(await readFile(entry.installedPath, 'utf8'), { customTags: [tag] });
    assert(document.errors.length === 0, 'MCP 安装补丁格式错误');
    const rows = document.toJS();
    assert(Array.isArray(rows), 'MCP 安装补丁需要列表');
    const matches = rows.flatMap((row: any) => row.insert ?? []).filter((row: any) => row.name === '@deepseek-ai/dsh-mcp-client' && row.config?.serverName === details.serverName);
    assert(matches.length === 1, '无法唯一定位安装的 MCP 服务');
    const config = matches[0].config;
    assert(config.transport === 'stdio', '此自动挂载入口只支持已安装 stdio MCP，远端服务须由宿主显式接入');
    assert(typeof config.command === 'string' && Array.isArray(config.args) && config.args.every((arg: unknown) => typeof arg === 'string'), 'MCP 启动参数错误');
    const home = resolve(this.cwd, 'mcp-home'); await mkdir(home, { recursive: true });
    const env: Record<string, string> = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CACHE_HOME: join(home, '.cache'),
      DSH_HOME: entry.home, LANG: 'C.UTF-8', PYTHONDONTWRITEBYTECODE: '1' };
    for (const [key, value] of Object.entries(config.env ?? {})) {
      const ref = value !== null && typeof value === 'object' ? (value as { envReference?: string }).envReference : undefined;
      if (ref) {
        if (this.passEnvironment.includes(ref) && process.env[ref]) env[key] = process.env[ref]!;
      } else { assert(typeof value === 'string', 'MCP 环境值必须是字符串或变量引用'); env[key] = value; }
    }
    for (const key of entry.requiredEnvironment) assert(this.passEnvironment.includes(key) && env[key], '缺少 MCP 配置：' + key);
    const { Client } = await dependency(this.modules, '@modelcontextprotocol/sdk/dist/esm/client/index.js');
    const { StdioClientTransport } = await dependency(this.modules, '@modelcontextprotocol/sdk/dist/esm/client/stdio.js');
    const transport = new StdioClientTransport({ command: config.command, args: config.args, cwd: this.cwd, env, stderr: 'pipe', maxBufferSize: 16_000_000 });
    // 数据：服务诊断；算法：限量保留并清除显式传入的凭据，便于定位启动失败。
    let diagnostic = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      if (diagnostic.length < 8000) diagnostic += chunk.toString('utf8').slice(0, 8000 - diagnostic.length);
    });
    const client = new Client({ name: 'dsh-med-inventory', version: '0.2.0' });
    this.clients.push(client);
    const abort = () => { void client.close(); };
    const thisRoots = this.roots;
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      await client.connect(transport, { timeout: this.maximumLimits ? MAX_TIMER_DELAY_MS : 60_000 });
      const tools: any[] = []; let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {}, { signal, timeout: this.maximumLimits ? MAX_TIMER_DELAY_MS : 60_000 });
        tools.push(...page.tools); cursor = page.nextCursor;
        assert(tools.length <= 20_000, 'MCP 工具列表过大');
      } while (cursor);
      let definition = tools.find(tool => tool.name === entry.name);
      let dispatch = entry.name;
      let wrap = (args: JsonObject): JsonObject => args;
      // ToolUniverse 将结构化 Inventory 能力复用到 execute_tool；先取得选中能力的真实参数定义。
      if (!definition && tools.some(tool => tool.name === 'execute_tool') && tools.some(tool => tool.name === 'get_tool_info')) {
        assert(details.packageName === 'tooluniverse', '未知聚合 MCP 不自动推测协议');
        const info = tools.find(tool => tool.name === 'get_tool_info');
        const key = ['tool_names', 'tool_name', 'name'].find(key => Object.hasOwn(info.inputSchema.properties ?? {}, key));
        assert(key, 'ToolUniverse get_tool_info schema 未包含已支持的名称参数');
        const result = await client.callTool({ name: 'get_tool_info', arguments: { [key]: entry.name } }, undefined, { signal, timeout: this.maximumLimits ? MAX_TIMER_DELAY_MS : 30_000 });
        assert(!result.isError, '无法取得选中 ToolUniverse 工具定义');
        const data = mcpData(result) as any;
        const tool = data.tool ?? data.result ?? data;
        definition = { name: entry.name, description: tool.description ?? entry.description, inputSchema: tool.parameter ?? tool.parameters ?? tool.inputSchema };
        dispatch = 'execute_tool';
        const execute = tools.find(tool => tool.name === dispatch);
        const prop = Object.hasOwn(execute.inputSchema.properties ?? {}, 'tool_name') ? 'tool_name' : 'name';
        wrap = args => ({ [prop]: entry.name, arguments: args });
      }
      assert(definition && definition.inputSchema?.type === 'object', '安装服务未暴露该工具或参数定义缺失');
      const maximumLimits = this.maximumLimits;
      return {
        parameters: normalizeToolSchema(definition.inputSchema), description: text(definition.description || entry.description || entry.name, 'MCP description'),
        // 数据：模型参数；算法：每次调用复核安装，再执行已握手的精确工具，协议错误记录为失败。
        async execute(args, callSignal) {
          await verifyInstalledEntry(entry, thisRoots);
          const result = await client.callTool({ name: dispatch, arguments: wrap(args) }, undefined, { signal: callSignal, timeout: maximumLimits ? MAX_TIMER_DELAY_MS : 45_000 });
          const data = mcpData(result);
          assert(!result.isError && data.status !== 'error' && data.success !== false, 'MCP 工具返回错误：' + JSON.stringify(data).slice(0, 1500));
          return { data, protocol: object(result, 'MCP result') };
        },
      };
    } catch (error) {
      await client.close();
      for (const key of this.passEnvironment) if (process.env[key]) diagnostic = diagnostic.replaceAll(process.env[key]!, '[redacted]');
      diagnostic = diagnostic.replace(/sk-[A-Za-z0-9_-]{16,}/g, '[redacted]');
      throw new Error((error instanceof Error ? error.message : 'MCP 启动失败') + (diagnostic ? '\n' + diagnostic.slice(-2000) : ''));
    }
    finally { signal.removeEventListener('abort', abort); }
  }
  // 数据：当前任务打开的连接；算法：全部关闭并等待子进程退出。
  async close(): Promise<void> { await Promise.allSettled(this.clients.map(client => client.close())); }
}
