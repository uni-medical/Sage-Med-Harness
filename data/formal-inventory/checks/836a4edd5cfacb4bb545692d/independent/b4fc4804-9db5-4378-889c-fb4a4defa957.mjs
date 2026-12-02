// LOCKED: false
/**
 * 独立验收：CellAgent 双层上下文记忆（contextMemory 机制扩展）。
 *
 * 论文依据（CellAgent, arXiv:2407.09811 §4.1.2）：global memory 只保存每个已完成步骤的
 * 最终代码/产物，local memory 保存当前子任务内的对话、错误和迭代记录并在子任务结束时清空。
 * 本 Entry 只扩展 DSH 的提示装配，不负责 Planner/Executor/Evaluator 的下一步决策：
 * 真实驱动入口是 systemPrompt section provider 每次装配时读取当前记忆服务，
 * 以及 ctx.provide('cellagentMemory', service) 暴露的读写服务与工具检索表。
 *
 * 本文件不导入旧源码或自测，不硬编码 Entry hash/版本，只通过宿主真实 ctx 和 runTask 验收。
 */

function promptEntries(assembly) {
  const out = []
  for (const [kind, values] of [['section', assembly?.sections], ['context', assembly?.contexts]]) {
    if (!Array.isArray(values)) continue
    for (const value of values) {
      if (!value || typeof value.name !== 'string') continue
      out.push({kind, name: value.name, text: typeof value.text === 'string' ? value.text : ''})
    }
  }
  return out
}

function promptText(entries) {
  return entries.map((entry) => entry.text).join('\n')
}

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1
}

function sharedPrefix(values) {
  let prefix = values[0] ?? ''
  for (const value of values.slice(1)) {
    let index = 0
    while (index < prefix.length && index < value.length && prefix[index] === value[index]) index += 1
    prefix = prefix.slice(0, index)
  }
  return prefix
}

/** 只读取模型请求 messages[].content 中的正文块；不递归收集元数据字符串。 */
function requestBody(request) {
  const parts = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      parts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
  }
  return parts.join('\n')
}

function countInRequest(request, marker) {
  return countOccurrences(requestBody(request), marker)
}

function requireMemoryService(ctx, assert, label) {
  assert.ok(ctx && ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', label + ': a real DSH systemPrompt service is required')
  const service = ctx.reflect.get('cellagentMemory')
  assert.ok(service, label + ': the installed plugin must register the cellagentMemory service')
  assert.ok(service.global && service.local && service.tools, label + ': the memory service must expose global, local and tools')
  for (const name of ['record', 'get', 'list', 'render']) {
    assert.equal(typeof service.global[name], 'function', label + ': global memory must expose ' + name)
  }
  for (const name of ['begin', 'append', 'reset', 'list', 'render', 'currentTaskId']) {
    assert.equal(typeof service.local[name], 'function', label + ': local memory must expose ' + name)
  }
  for (const name of ['register', 'get', 'list', 'search']) {
    assert.equal(typeof service.tools[name], 'function', label + ': tool registry must expose ' + name)
  }
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.equal(role, 'contextMemory', 'this Entry extends the contextMemory role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the host must supply the installed Entry ID')
  const service = requireMemoryService(ctx, assert, 'runtimeCheck')

  const marker = {
    globalOld: 'GLOBAL_STEP_ONE_ARTIFACT_Q1W2',
    globalNew: 'GLOBAL_STEP_ONE_ARTIFACT_Q3W4',
    globalSecond: 'GLOBAL_STEP_TWO_ARTIFACT_Q5W6',
    local: 'LOCAL_SUBTASK_ERROR_Q7W8',
    localNext: 'LOCAL_SUBTASK_ITERATION_Q9W0',
    tool: 'TOOL_DOC_CELLTYPIST_Q2E3',
    otherTool: 'TOOL_DOC_HARMONY_Q4R5',
  }

  // 真实服务写入：同一步骤的最终产物覆盖旧产物，不同步骤各自保留一份。
  service.global.record('1', marker.globalOld)
  service.global.record('2', marker.globalSecond)
  service.global.record('1', marker.globalNew)
  service.local.begin('subtask-runtime-1')
  service.local.append('error', marker.local)
  service.tools.register('annotate_celltypist', marker.tool + ' annotate cell types from a reference')
  service.tools.register('harmony', marker.otherTool + ' batch correction integration')

  assert.equal(service.global.get('1').content, marker.globalNew, 'the final artifact must replace the earlier artifact of the same step')
  assert.equal(service.global.size(), 2, 'global memory keeps one final artifact per step')
  assert.equal(service.local.currentTaskId(), 'subtask-runtime-1', 'local memory must track the current subtask')
  assert.equal(service.local.size(), 1, 'local memory must retain the current subtask error')

  // 机制输入变化必须体现在真实 prompt 装配结果中。
  const firstEntries = promptEntries(await ctx.systemPrompt.assemble({}))
  const firstText = promptText(firstEntries)
  assert.equal(countOccurrences(firstText, marker.globalNew), 1, 'the final global artifact must be injected exactly once')
  assert.equal(countOccurrences(firstText, marker.globalOld), 0, 'a superseded artifact must not be injected')
  assert.equal(countOccurrences(firstText, marker.local), 1, 'the local subtask error must be injected exactly once')
  assert.equal(countOccurrences(firstText, marker.tool), 1, 'the registered tool documentation must be injected exactly once')

  const globalEntry = firstEntries.find((entry) => entry.text.includes(marker.globalNew))
  const localEntry = firstEntries.find((entry) => entry.text.includes(marker.local))
  const toolEntry = firstEntries.find((entry) => entry.text.includes(marker.tool))
  assert.ok(globalEntry, 'global memory must be contributed to the real system prompt')
  assert.ok(localEntry, 'local memory must be contributed to the real system prompt')
  assert.ok(toolEntry, 'tool documentation must be contributed to the real system prompt')
  assert.ok(!globalEntry.text.includes(marker.local), 'global and local memory must be separate contributions')
  assert.ok(!localEntry.text.includes(marker.globalNew), 'local memory must not contain the global artifact')

  const names = [globalEntry.name, localEntry.name, toolEntry.name]
  assert.equal(new Set(names).size, 3, 'the three memory contributions must have distinct names')
  const prefix = sharedPrefix(names)
  assert.ok(prefix.length >= 4, 'the memory contributions need a shared unique prefix, got: ' + JSON.stringify(prefix))
  assert.equal(firstEntries.filter((entry) => entry.name.startsWith(prefix)).length, 3, 'the memory prefix must identify exactly the plugin contributions')

  // 子任务结束：局部记忆清空并从真实 prompt 消失，全局记忆保留。
  service.local.reset()
  assert.equal(service.local.size(), 0, 'ending the subtask must clear the local trace')
  assert.equal(service.local.currentTaskId(), null, 'ending the subtask must clear the local task id')
  const resetEntries = promptEntries(await ctx.systemPrompt.assemble({}))
  const resetText = promptText(resetEntries)
  assert.equal(countOccurrences(resetText, marker.local), 0, 'the cleared local trace must disappear from the prompt')
  assert.equal(countOccurrences(resetText, marker.globalNew), 1, 'clearing local memory must not clear global memory')

  service.local.begin('subtask-runtime-2')
  service.local.append('iteration', marker.localNext)
  const nextEntries = promptEntries(await ctx.systemPrompt.assemble({}))
  const nextText = promptText(nextEntries)
  assert.equal(countOccurrences(nextText, marker.localNext), 1, 'the new subtask trace must be injected')
  assert.equal(countOccurrences(nextText, marker.local), 0, 'the previous subtask trace must not leak into the next subtask')
  assert.equal(countOccurrences(nextText, marker.globalNew), 1, 'global memory must persist across subtasks')

  // 工具检索：关键词命中变化必须改变排序结果，并返回标准化文档。
  const annotationHits = service.tools.search('cell type annotation')
  assert.equal(annotationHits[0]?.name, 'annotate_celltypist', 'keyword retrieval must rank the matching tool first')
  assert.ok(annotationHits[0].doc.includes(marker.tool), 'retrieval must return the standardized tool documentation')
  const correctionHits = service.tools.search('batch correction')
  assert.equal(correctionHits[0]?.name, 'harmony', 'a different query must retrieve the other tool first')
  assert.deepEqual(service.tools.search('nothing-matches-this-query'), [], 'an unmatched query must return no tools')
  assert.deepEqual(service.tools.search('   '), [], 'a blank query must return no tools')

  // 反例/边界：非法写入必须被拒绝，不能静默污染记忆或检索表。
  assert.throws(() => service.global.record(null, 'content'), 'global memory must reject a missing step id')
  assert.throws(() => service.global.record('3', '   '), 'global memory must reject empty content')
  assert.throws(() => service.local.begin(''), 'local memory must reject an empty task id')
  assert.throws(() => service.local.append('', 'content'), 'local memory must reject an empty entry kind')
  assert.throws(() => service.local.append('error', '   '), 'local memory must reject empty content')
  assert.throws(() => service.tools.register('', 'doc'), 'the tool registry must reject an empty tool name')
  assert.throws(() => service.tools.register('probe', '   '), 'the tool registry must reject empty documentation')
  assert.throws(() => service.tools.search('cell', 0), 'tool retrieval must reject a non-positive limit')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.equal(role, 'contextMemory', 'this Entry extends the contextMemory role')
  assert.ok(typeof entryId === 'string' && entryId.length > 0, 'the host must supply the installed Entry ID')
  assert.equal(typeof runTask, 'function', 'the host must provide runTask for a real Agent turn')
  const service = requireMemoryService(ctx, assert, 'integrationCheck')

  const GLOBAL_1 = 'MEMORY_GLOBAL_STEP_ONE_INITIAL_P7K2'
  const GLOBAL_2 = 'MEMORY_GLOBAL_STEP_ONE_REVISED_R9T4'
  const LOCAL_OLD = 'MEMORY_LOCAL_ERROR_OLD_M3V8'
  const LOCAL_HOOK = 'MEMORY_LOCAL_HOOK_NOTE_H6B1'
  const LOCAL_NEW = 'MEMORY_LOCAL_ITERATION_NEW_W4C9'
  const TOOL_DOC = 'MEMORY_TOOL_DOC_ANNOTATOR_F2D7'

  const prompt = '继续执行第 2 步，并说明上一步的最终产物与当前可用的细胞类型注释工具。'
  service.global.record('1', GLOBAL_1)
  service.local.begin('subtask-one')
  service.tools.register('annotate_celltypist', TOOL_DOC + ' annotate cell types of single-cell data')

  const first = await runTask({
    prompt,
    responses: ['已根据全局记忆中的上一步产物和当前子任务记录继续执行。'],
    before(agent) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'runTask must hand over a real Agent')
      assert.equal(agent.session?.id, agent.id, 'the Agent must own its real DSH session')
      service.local.append('error', LOCAL_OLD)
      service.local.append('conversation', LOCAL_HOOK)
    },
    after(agent, {requests, events}) {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'the completed turn must belong to a real Agent')
      assert.ok(events.some((event) => event.type === 'turn/end' && event.data?.reason?.kind === 'completed'), 'the memory-bearing context must belong to a completed real turn')
      assert.ok(requests.length >= 1, 'the integration task must reach the model')
      const body = requestBody(requests[0])
      assert.ok(body.includes(prompt), 'the real task prompt must be present in the model request')
      assert.equal(countOccurrences(body, GLOBAL_1), 1, 'the global artifact must enter the real request exactly once')
      assert.equal(countOccurrences(body, LOCAL_OLD), 1, 'the local error must enter the real request exactly once')
      assert.equal(countOccurrences(body, LOCAL_HOOK), 1, 'a local entry written by the task hook must enter the real request exactly once')
      assert.equal(countOccurrences(body, TOOL_DOC), 1, 'the tool documentation must enter the real request exactly once')
    },
  })
  assert.ok(first.requests.length >= 1, 'the first task must produce a model request')

  // 对照：局部记忆切换子任务后旧 trace 必须消失；全局记忆被新最终产物覆盖后只出现新版本。
  service.local.reset()
  service.local.begin('subtask-two')
  service.local.append('iteration', LOCAL_NEW)
  service.global.record('1', GLOBAL_2)
  assert.equal(service.global.get('1').content, GLOBAL_2, 'the revised final artifact must replace the old step artifact')
  assert.equal(service.local.currentTaskId(), 'subtask-two', 'the second subtask must own the local memory')

  const second = await runTask({
    prompt,
    responses: ['已根据更新后的全局记忆继续执行。'],
    after(agent, {requests, events}) {
      assert.ok(events.some((event) => event.type === 'turn/end'), 'the second memory-bearing context must belong to a completed real turn')
      const body = requestBody(requests[0])
      assert.equal(countOccurrences(body, GLOBAL_2), 1, 'the revised global artifact must enter the real request exactly once')
      assert.equal(countOccurrences(body, GLOBAL_1), 0, 'the superseded global artifact must not enter the real request')
      assert.equal(countOccurrences(body, LOCAL_NEW), 1, 'the new subtask trace must enter the real request exactly once')
      assert.equal(countOccurrences(body, LOCAL_OLD), 0, 'the ended subtask error must not enter the real request')
      assert.equal(countOccurrences(body, LOCAL_HOOK), 0, 'the ended subtask hook note must not enter the real request')
      assert.equal(countOccurrences(body, TOOL_DOC), 1, 'the tool documentation must remain retrievable in the second request')
    },
  })
  assert.ok(second.requests.length >= 1, 'the second task must produce a model request')

  // 独立读取真实装配结果，确认模型请求中的记忆来自当前服务状态而非其他来源。
  const finalEntries = promptEntries(await ctx.systemPrompt.assemble({}))
  const finalText = promptText(finalEntries)
  assert.ok(finalText.includes(GLOBAL_2), 'the live global memory must be visible in the assembled prompt')
  assert.ok(finalText.includes(LOCAL_NEW), 'the live local memory must be visible in the assembled prompt')
  assert.ok(!finalText.includes(GLOBAL_1), 'the superseded global artifact must be gone from the assembled prompt')
  assert.ok(!finalText.includes(LOCAL_OLD), 'the cleared local trace must be gone from the assembled prompt')
  assert.equal(service.global.get('1').content, GLOBAL_2, 'global memory must keep the latest final artifact after the turns')
  assert.equal(service.local.currentTaskId(), 'subtask-two', 'the second subtask must still be the current subtask')
}