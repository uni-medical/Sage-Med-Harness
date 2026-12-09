// LOCKED: false
/** 对已安装上下文示例作独立检查，不导入生成测试或模拟 DSH 服务。 */
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory')
  const assembled = await ctx.systemPrompt.assemble({})
  const section = assembled.sections.find(s => s.name === 'medical-evidence')
  assert.ok(section, '真实提示中应包含医学证据要求')
  assert.equal(section.text, '结果应包含证据来源、日期和未解决项。')
}

/** 数据：真实 Agent 与固定响应；算法：确认机制要求进入模型实际收到的上下文。 */
export async function integrationCheck(ctx, assert, {role, runTask}) {
  assert.equal(role, 'contextMemory')
  assert.ok((await ctx.systemPrompt.assemble({})).sections.some(s => s.name === 'medical-evidence'))
  const result = await runTask({prompt: '汇总本次分析的证据与未解决项。', responses: ['已记录证据来源、日期和未解决项。']})
  assert.match(JSON.stringify(result.requests[0].messages), /结果应包含证据来源、日期和未解决项。/)
}
