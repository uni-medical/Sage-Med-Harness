// LOCKED: false
export const name = 'runtime-get-item-cap';
export const inject = ['tools'];
export const RUNTIME_GET_ITEM_CAP = 200;
export const CAP_TOOL_NAME = 'runtimeGetItemCapQuery';
const ITEM_LIST_KEYS = ['entry', 'items', 'results', 'resources'];

export function capResourceQueryResult(value) {
  if (Array.isArray(value)) return value.slice(0, RUNTIME_GET_ITEM_CAP);
  if (value !== null && typeof value === 'object') {
    for (const key of ITEM_LIST_KEYS) {
      if (Array.isArray(value[key])) {
        return { ...value, [key]: value[key].slice(0, RUNTIME_GET_ITEM_CAP) };
      }
    }
  }
  return value;
}

export function parseSourceArguments(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('arguments 必须是对象或对象 JSON 字符串');
    }
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    throw new Error('arguments 必须解析为对象');
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  throw new Error('arguments 必须是对象或对象 JSON 字符串');
}

async function executeWrapped(ctx, args, exec) {
  const hasSourceTool = typeof args?.sourceTool === 'string' && args.sourceTool.trim().length > 0;
  const hasItems = Array.isArray(args?.items);
  if (hasSourceTool && hasItems) throw new Error('sourceTool 与 items 不能同时提供');
  if (!hasSourceTool && !hasItems) throw new Error('必须提供 sourceTool 或 items');
  if (hasItems) return capResourceQueryResult(args.items);
  const sourceArguments = parseSourceArguments(args.arguments);
  if (!exec?.signal) throw new Error('缺少工具执行 signal');
  const callId = globalThis.crypto.randomUUID();
  const batch = await ctx.tools.execute({
    calls: [{
      type: 'tool-call',
      id: callId,
      name: args.sourceTool,
      arguments: JSON.stringify(sourceArguments)
    }],
    signal: exec.signal
  });
  const hit = batch?.results?.find((entry) => entry.callId === callId);
  if (!hit) throw new Error('源查询未返回结果');
  const source = hit.result;
  if (!source) throw new Error('源查询结果为空');
  if (source.isError) throw new Error(source.error?.message ?? '源查询失败');
  return capResourceQueryResult(source.value);
}

export function apply(ctx, config = {}) {
  ctx.tools.register({
    name: CAP_TOOL_NAME,
    description: '执行侧资源 GET 查询包装：通过已注册的源工具执行查询（或接收合成条目列表），并把返回条目固定截断到最多 200 条。评测侧应绕过本工具直接读取完整数据。',
    parameters: {
      type: 'object',
      properties: {
        sourceTool: { type: 'string', description: '已注册的源资源查询工具名，通过 ctx.tools.execute 调用' },
        arguments: { type: 'object', description: '传给源工具的查询参数对象' },
        items: { type: 'array', description: '执行侧已构造的合成资源条目列表；与 sourceTool 二选一', items: {} }
      },
      required: []
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args, exec) => executeWrapped(ctx, args, exec)
  });
}