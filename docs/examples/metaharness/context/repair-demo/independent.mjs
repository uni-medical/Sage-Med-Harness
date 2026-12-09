// LOCKED: false
export async function runtimeCheck(ctx, assert, {role}) {
  assert.equal(role, 'contextMemory')
  const {sections} = await ctx.systemPrompt.assemble({})
  assert.equal(sections.find(section => section.name === 'medical-evidence')?.text, '结果应包含证据来源、日期和未解决项。')
}

export async function integrationCheck(ctx, assert, {role, runTask}) {
  await runtimeCheck(ctx, assert, {role})
  const result = await runTask({prompt: '汇总这个合成任务的复现记录。', responses: ['已记录运行配置。']})
  assert.match(JSON.stringify(result.requests[0].messages), /复现记录应包含运行版本和参数摘要。/, '模型请求缺少上下文要求“复现记录应包含运行版本和参数摘要。”')
}
