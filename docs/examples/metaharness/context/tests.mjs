// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import {message} from './index.mjs'
test('positive', () => {
  assert.equal(message(), '结果应包含证据来源、日期和未解决项。')
  assert.equal(message({message: '核对发表日期'}), '核对发表日期')
})
test('negative', () => {
  assert.throws(() => message({message: ''}), /invalid/)
  assert.throws(() => message({message: 'x'.repeat(2001)}), /invalid/)
})
/** 数据：真实 DSH Context 与检查器；算法：组装提示，核对插件实际注入的内容。 */
export async function runtimeCheck(ctx, check) {
  const prompt = await ctx.systemPrompt.assemble({})
  check.equal(prompt.sections.find(s => s.name === 'medical-evidence')?.text, '结果应包含证据来源、日期和未解决项。')
}
