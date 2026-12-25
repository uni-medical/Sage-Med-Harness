// LOCKED: false
import { test } from 'node:test'
import {
  name, apply,
  createSessionState,
  computeTokenRatio,
  needsAutoCompaction,
  detectAncestorCycle,
  canDelegate,
  evaluateTurnEnd
} from './index.mjs'

const CFG = {
  maxToolIterations: 100,
  contextWindow: 1000000,
  compactThreshold: 0.70,
  maxCompactionsPerTupn: 2,
  maxAgentDepth: 6,
  maxAutoContinuations: 20,
  delegationToolNames: ['call_agent']
}

function makeState(sessionId = 's1') {
  return createSessionState(sessionId)
}

test('session state defaults', () => {
  const st = makeState('abc')
  if (st.sessionId !== 'abc') throw new Error('bad sessionId')
  if (st.toolIterationCount !== 0) throw new Error('bad iter')
  if (st.active !== false) throw new Error('bad active')
})

test('token ratio', () => {
  if (computeTokenRatio(700000, 1000000) !== 0.7) throw new Error('bad ratio')
  if (computeTokenRatio(-1, 1000000) !== 0) throw new Error('neg ratio')
  if (computeTokenRatio(10, 0) !== Infinity) throw new Error('zero window')
})

test('needsAutoCompaction boundary', () => {
  if (!needsAutoCompaction(700000, CFG)) throw new Error('at threshold should trigger')
  if (needsAutoCompaction(699999, CFG)) throw new Error('below threshold should not trigger')
  if (!needsAutoCompaction(900000, CFG) === 0) throw new Error('above threshold should trigger')
})

test('ancestor cycle detection', () => {
  if (!detectAncestorCycle('a', ['a', 'b'])) throw new Error('cycle should detect')
  if (detectAncestorCycle('c', ['a', 'b'])) throw new Error('no cycle')
  if (detectAncestorCycle('', ['a'])) throw new Error('empty id')
})

test('canDelegate depth and cycle', () => {
  const ok = canDelegate(CFG, 'child', ['root'], 0)
  if (!ok.allowed || ok.depth !== 1) throw new Error('ok delegate')
  const cycl = canDelegate(CFG, 'root', ['root'], 0)
  if (cycl.allowed) throw new Error('cycle must reject')
  const deep = canDelegate(CFG, 'child', ['r1', 'r2'], 6)
  if (deep.allowed) throw new Error('depth cap must reject')
  const over = canDelegate(CFG, 'x', [], 5)
  if (!over.allowed || over.depth !== 6) throw new Error('depth 5 should allow to 6')
})

test('evaluateTurnEnd tool-free answer stops', () => {
  const d = evaluateTurnEnd({ lastStepIsToolCall: false, usedTokens: 1000, terminationReason: 'completed' }, CFG, makeState())
  if (d.action !== 'noop' || d.reason !== 'tool-free-answer') throw new Error(JSON.stringify(d))
})

test('evaluateTurnEnd tool call continues', () => {
  const d = evaluateTurnEnd({ lastStepIsToolCall: true, usedTokens: 1000, toolIterationCount: 3, terminationReason: 'completed' }, CFG, makeState())
  if (d.action !== 'continue' || d.reason !== 'tool-call-loop') throw new Error(JSON.stringify(d))
})

test('evaluateTurnEnd iteration cap terminates', () => {
  const d = evaluateTurnEnd({ lastStepIsToolCall: true, toolIterationCount: 100, terminationReason: 'completed' }, CFG, makeState())
  if (d.action !== 'terminate' || d.reason !== 'iteration-cap-reached') throw new Error(JSON.stringify(d))
})

/* paired tests required by request.pairedTestsRequired = true */
test('positive', () => {
  // tool-call loop continues until a tool-free answer
  const s1 = evaluateTurnEnd({ lastStepIsToolCall: true, toolIterationCount: 1, usedTokens: 1000, terminationReason: 'completed' }, CFG, makeState())
  if (s1.action !== 'continue') throw new Error('expected continue')
  const s2 = evaluateTurnEnd({ lastStepIsToolCall: false, toolIterationCount: 2, usedTokens: 1000, terminationReason: 'completed' }, CFG, makeState())
  if (s2.action !== 'noop' || s2.reason !== 'tool-free-answer') throw new Error('expected noop')
  // context threshold triggers compaction
  const comp = evaluateTurnEnd({ lastStepIsToolCall: true, toolIterationCount: 2, usedTokens: 800000, terminationReason: 'completed' }, CFG, makeState())
  if (comp.action !== 'compace-and-continue') throw new Error(JSON.stringify(comp))
})

test('negative', () => {
  // baseline without orchestration: a tool-free turn terminates with noop and no compaction
  const none = evaluateTurnEnd({ lastStepIsToolCall: false, toolIterationCount: 1, usedTokens: 800000, terminationReason: 'completed' }, CFG, makeState())
  if (none.action === 'continue') throw new Error('tool-free must not continue')
  const noCompCapacity = needsAutoCompaction(800000, { ...CFG, maxCompactionsPerTupn: 0 })
  if (noCompCapacity) throw new Error('no compactions allowed')
})

export async function runtimeCheck(ctx, assert) {
  assert.ok(ctx, 'ctx required')
  assert.equal(typeof ctx.agents?.create, 'function', 'agents.create service available')
  const uid = `orchestration-probe-${Date.now?.() ?? Math.random?.() ?? 0}`.replace(/[^a-zA-Z0-9_-]/g, '')
  let created
  try {
    const sessionId = `orc-probe-${uid}`
    const res = await ctx.agents.create({
      sessionId,
      meta: { name: 'orc-probe' }
    })
    created = res
    assert.ok(res && res.agent, 'agent created')
    const agentId = res.agent.id ?? sessionId
    // observable difference: followup drives a turn and whenIdle resolves
    res.agent.followup({
      id: `orc-probe-${uid}-1`,
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'orchestration probe: reply with done and no tool calls.' }]
    })
    await res.agent.whenIdle()
    assert.ok(agentId.length > 0, 'agent id present')
  } finally {
    if (created && typeof created.dispose === 'function') {
      try { await created.dispose() } catch {}
    }
  }
}

test('budget and cancellation are scoped to the registered session', async () => {
  const handlers = {}, more = [], stopped = [], compacted = []
  let api
  apply({provide: (_name, value) => { api = value }, on: (key, cb) => { handlers[key] = cb },
    reflect:{get:()=>({compactIfNeeded:async agent=>{compacted.push(agent.id);return {ok:true}}})},
    effect:fn=>fn()}, {maxToolIterations:2})
  const agent = {id:'a', followup:msg=>more.push(msg), cancel:c=>stopped.push(c),
    runMaintenance:async fn=>fn(new AbortController().signal)}
  handlers['agent/created']({agent})
  const send=(type,data={})=>handlers['session/event']({id:'a'},{type,data})
  send('assistant/message',{usage:{totalTokens:800000}})
  send('tool/call')
  send('turn/end',{reason:{kind:'completed'}})
  await Promise.resolve()
  if (more.length!==1 || compacted.join(',')!=='a') throw new Error('missing continuation or compaction')
  send('turn/start')
  send('assistant/message')
  send('tool/call')
  send('turn/end')
  if (stopped.length!==1 || more.length!==1 || api.inspect('a').active) throw new Error('budget not enforced')
  send('turn/start')
  send('tool/call')
  send('turn/end',{reason:{kind:'aborted'}})
  if (more.length!==1) throw new Error('resumed a cancelled task')
  handlers['agent/disposed']({agent})
  if (api.inspect('a')!==null) throw new Error('stale session')
})
