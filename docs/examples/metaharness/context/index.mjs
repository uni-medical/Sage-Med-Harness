// LOCKED: false
import assert from 'node:assert/strict'
export const name = 'medical-evidence-context'
export const inject = ['systemPrompt']
/** 数据：任务配置；算法：校验并返回实际加入上下文的证据要求。 */
export function message(config = {}) {
  const value = config.message ?? '结果应包含证据来源、日期和未解决项。'
  assert(typeof value === 'string' && value.trim() && value.length <= 2000, 'invalid context message')
  return value
}
/** 数据：原生 DSH 服务与配置；算法：注册可被真实提示组装读取的段落。 */
export function apply(ctx, config) {
  ctx.systemPrompt.section({name: 'medical-evidence', order: 42, text: message(config)})
}
