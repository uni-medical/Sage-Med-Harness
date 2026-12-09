// LOCKED: false
import type assert from 'node:assert/strict'

/** 数据：真实 DSH 上下文与独立验收；算法：以确定性模型响应驱动真实 Agent 回合，保存请求和事件，不伪装真实模型实验。 */
export function integrationTasks(ctx: any, Adapter: any, assertion: typeof assert) {
  const completed: Array<{sessionId: string; modelRequests: number; eventTypes: string[]}> = []
  const failures: string[] = []
  const runTask = async (options: {
    prompt: string
    responses: Array<string | {tool: string; arguments: Record<string, unknown>}>
    before?: (agent: any) => unknown
    after?: (agent: any, result: {requests: any[]; events: any[]}) => unknown
  }) => {
    assertion(options && typeof options.prompt === 'string' && options.prompt.trim(), 'integration task needs a real input')
    assertion(Array.isArray(options.responses) && options.responses.length > 0 && options.responses.length <= 256, 'provide 1..256 deterministic model responses')
    for (let index = 0; index < options.responses.length; index++) {
      const response = options.responses[index] as unknown
      if (typeof response === 'string') continue
      const value = response && typeof response === 'object' ? response as Record<string, unknown> : undefined
      if (!value || typeof value.tool !== 'string' || !value.tool.trim() || !value.arguments || typeof value.arguments !== 'object' || Array.isArray(value.arguments)) {
        assertion.fail('deterministic response ' + (index + 1) + ' must be a plain string or {tool: nonempty string, arguments: object}; {text: ...} is not supported')
      }
    }
    const provider = 'entry-check-' + globalThis.crypto.randomUUID(), requests: any[] = [], events: any[] = []
    const adapter = new class extends Adapter {
      async *stream(request: any) {
        assertion(!request.signal?.aborted, 'integration model request was aborted')
        const response = options.responses[requests.length]
        assertion(response !== undefined, 'integration task exceeded its declared response sequence: ' + JSON.stringify(request.messages?.slice(-2)).slice(0,1500))
        requests.push(JSON.parse(JSON.stringify({messages: request.messages, tools: request.tools ?? []})))
        if (typeof response === 'string') {
          yield {type: 'block-start', index: 0, blockType: 'text'}
          yield {type: 'text-delta', index: 0, text: response}
          yield {type: 'block-end', index: 0, block: {type: 'text', text: response}}
          yield {type: 'finish', reason: {kind: 'stop'}}
        } else {
          const id = globalThis.crypto.randomUUID(), args = JSON.stringify(response.arguments)
          yield {type: 'block-start', index: 0, blockType: 'tool-call'}
          yield {type: 'tool-call-delta', index: 0, id, name: response.tool, argumentsDelta: args}
          yield {type: 'block-end', index: 0, block: {type: 'tool-call', id, name: response.tool, arguments: args}}
          yield {type: 'finish', reason: {kind: 'tool-calls'}}
        }
      }
    }()
    const registration = ctx.llm.registerAdapter([provider], adapter)
    let handle: any, stop: (() => void) | undefined, timer: ReturnType<typeof setTimeout> | undefined
    try {
      handle = await ctx.agents.create({sessionId: globalThis.crypto.randomUUID(), meta: {cwd: process.cwd()}, agentOptions: {provider, model: 'deterministic-integration', maxTokens: 1024}})
      stop = ctx.on('session/event', (session: any, event: any) => {if (session.id === handle.agent.id) events.push(JSON.parse(JSON.stringify(event)))}, {global: true})
      await options.before?.(handle.agent)
      handle.agent.followup({id: globalThis.crypto.randomUUID(), role: 'user', content: [{type: 'text', text: options.prompt}], source: {kind: 'user'}})
      await Promise.race([handle.agent.whenIdle(), new Promise((_, reject) => {timer = setTimeout(() => reject(Error('integration Agent did not settle')), 20000)})])
      assertion(requests.length > 0, 'integration task made no model request')
      assertion(events.some(e => e.type === 'turn/start') && events.some(e => e.type === 'turn/end'), 'integration task has no complete real Agent turn')
      const end = events.findLast(e => e.type === 'turn/end')
      assertion(end?.data?.reason?.kind === 'completed', 'integration task did not finish successfully: ' + JSON.stringify(end?.data))
      const result = {requests, events}
      await options.after?.(handle.agent, result)
      completed.push({sessionId: handle.agent.id, modelRequests: requests.length, eventTypes: events.map(e => e.type)})
      return result
    } catch (error) {
      failures.push(String(error))
      // 失败也保留实际工具错误，便于区分机制错误与调用契约错误。此诊断不是通过回执。
      const compact = (value: unknown, maximum: number) => (JSON.stringify(value) ?? String(value)).slice(0, maximum)
      const diagnostic = {error: String(error).slice(0, 500), sessionId: handle?.agent?.id ?? null, modelRequests: requests.length,
        toolResults: events.filter(e => e.type === 'tool/result').slice(-3).map(e => compact(e.data, 700)),
        toolCalls: events.filter(e => e.type === 'tool/call').slice(-3).map(e => compact(e.data, 250)),
        eventTypes: [...new Set(events.map(e => e.type))]}
      console.error('DSH_MED_TASK_FAILURE:' + JSON.stringify(diagnostic))
      throw error
    }
    finally {clearTimeout(timer); stop?.(); if (handle) {handle.agent.cancel({kind: 'user'}); await handle.dispose()} registration()}
  }
  return {runTask, completed, failures}
}
