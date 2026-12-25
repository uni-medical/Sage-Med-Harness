// LOCKED: false
export const name = 'date-gated-retrieval-filter';
export const inject = ['tools'];

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isoDateOk(value) {
  if (typeof value !== 'string') return false;
  const m = DATE_RE.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const feb = (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28;
  const days = [31, feb, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= days[month - 1];
}

export function validateFilterInput(records, decisionWindowStart) {
  if (!isoDateOk(decisionWindowStart)) {
    return 'decisionWindowStart 必须是有效的 ISO 日历日期 (YYYY-MM-DD)';
  }
  if (!Array.isArray(records)) {
    return 'records 必须是数组';
  }
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      return 'records[' + i + '] 必须是对象';
    }
    if (!isoDateOk(record.date)) {
      return 'records[' + i + '].date 必须是有效的 ISO 日历日期 (YYYY-MM-DD)';
    }
  }
  return undefined;
}

export function filterRecords(records, decisionWindowStart) {
  const reason = validateFilterInput(records, decisionWindowStart);
  if (reason !== undefined) throw new Error(reason);
  return records.filter((record) => record.date < decisionWindowStart);
}

function parseGuardArguments(raw) {
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw);
    } catch (_error) {
      return null;
    }
  }
  return raw;
}

export function guardDecision(exec) {
  if (!exec || exec.name !== name) return undefined;
  const args = parseGuardArguments(exec.arguments);
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return 'date-gated-retrieval-filter 请求参数必须是对象';
  }
  return validateFilterInput(args.records, args.decisionWindowStart);
}

export function apply(ctx, config = {}) {
  void config;
  ctx.tools.register({
    name,
    description: '按当前决策窗口起点过滤候选合成记录：只保留 date 严格早于 decisionWindowStart 的记录，不检索也不改写记录。',
    parameters: {
      type: 'object',
      properties: {
        decisionWindowStart: {
          type: 'string',
          description: '决策窗口起点，ISO 日历日期 (YYYY-MM-DD)。等于或晚于该日期的记录被丢弃。'
        },
        records: {
          type: 'array',
          description: '候选合成记录数组；每条必须有 date 字段 (YYYY-MM-DD)，其他字段原样保留。',
          items: {
            type: 'object',
            properties: {
              date: {
                type: 'string',
                description: '记录日期，ISO 日历日期 (YYYY-MM-DD)。'
              }
            },
            required: ['date']
          }
        }
      },
      required: ['decisionWindowStart', 'records']
    },
    output: {
      schema: {},
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]
    },
    execute: async (args) => filterRecords(args.records, args.decisionWindowStart)
  });

  const guardFn = typeof ctx.tools['gurad'] === 'function'
    ? ctx.tools['gurad']
    : (typeof ctx.tools['guard'] === 'function' ? ctx.tools['guard'] : undefined);
  if (guardFn) {
    const dispose = guardFn.call(ctx.tools, guardDecision);
    ctx.effect(() => () => {
      if (typeof dispose === 'function') dispose();
    });
  }
}
