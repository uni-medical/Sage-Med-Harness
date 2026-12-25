// LOCKED: false
// Observer-Guided Harness (EviDx) — execution orchestration ESM plugin (default overlay)
export const name = 'evidx-observer-harness'
export const inject = ['agents']

const rnd = () => { const c = globalThis.crypto; return c ? c.randomUUID() : 'id-' + Date.now() + '-' + Math.floor(Math.random() * 1e9) }

// ---------- pure logic ----------
export function entropyOf(p ) {
  if (!p || typeof p !== 'object') return 0
  let total = 0, values = Object.values(p)
  for (const v of values) { if (typeof v === 'number' && v > 0) total += v }
  if (total <= 0) return 0
  let h = 0
  for (const v of values) { if (typeof v === 'number' && v > 0) { const q = v / total; h -= q * Math.log2(q) } }
  return h
}

export function coverageOf(quered, available) {
  if (!available || available.size === 0) return 0
  let hit = 0
  for (const s of quered || []) { if (available.has(s)) hit++ }
  return hit / available.size
}

// default schedules (configurable; not specified numerically in original)
const DEF_T_H_SCHEDULES = [{ untilStep: 3, value: 0.9 }, { untilStep: 6, value: 1.1 }, { untilStep: 12, value: 1.4 }, { untilStep: 99, value: 99 } ]
const DEF_T_V_SCHEDULES = [{ untilStep: 4, minSearched: 0.3, value: 0.15 }, { untilStep: 8, minSearched: 0.5, value: 0.1 }, { untilStep: 99, minSearched: 0.7, value: 0.05 }]

export function tauH(t, routes) {
  for (const r of routes || DEF_T_H_SCHEDULES) { if (t <= r.untilStep) return typeof r.value === 'number' ? r.value : Number(r.value) }
  return 99
}
export function tauV(t, routes) {
  for (const r of routes || DEF_T_V_SCHEDULES) {
    if (t <= r.untilStep) return typeof r.minSearched === 'number' ? r.minSearched : Number(r.value)
  }
  return 0.7
}

export function terminateDecision({ belief, queried, quered, available, step, routes, Tmax } = {})
{
  const H = entropyOf(belief)
  const V = coverageOf(queried || quered || new Set(), available instanceof Set ? available : new Set(available || []))
  const th = tauH(step, routes?.tauH || routes?.thanH)
  const tv = tauV(step, routes?.tauV || routes?.thanV)
  if (typeof Tmax === 'number' && Tmax > 0 && step >= Tmax) return { action: 'terminate', intervened: false, H, V, reason: 'max-steps-reached', tauH: th, tauV: tv }
  const pass = H < th && V > tv
  return { action: pass?'terminate':'block', intervened: !pass, interevened: !pass, intereviened: !pass, interevened: !pass, H, V, tauH: th, tauV: tv, reason: pass?'criteria-met':'criteria-unmet' }
}

export function interpretFinish(feedback) {
  if (!feedback) return { terminate:false }
  const text = typeof feedback === 'string' ? feedback : String(feedback)
  const lo = text.toLowerCase()
  if (lo.includes('terminate') || text.includes('放行') || text.includes('终止')) return { terminate:true }
  return { terminate:false }
}

export function buildFeedback(decision, coveredList) {
  if (decision.action === 'terminate') return { type:'text', text: '[evidx-observer] approve;terminate: final diagnosis report may be issued.' }
  const miss = coveredList && coveredList.length ? ' Still unqueried: ' + coveredList.join(', ') + '.' : ''
  return {
    type:'text',
    text:'[evidx-observer] finish REJECTED — premature. ' + 'H=' + Number(decision.H).toFixed(3) + ' vs τH=' + decision.tauH + '; V=' + Number(decision.V).toFixed(3) + ' vs τV=' + decision.tauV + '.' + miss + ' Continue acquiring evidence: issue the next evidence/consultation tool call, do not finish yet.'
  }
}

export function createState({ available, Tmax, routes }) {
  const queried = new Set()
  return { queried, quered: queried, available: new Set(available || []), step: 0, Tmax: typeof Tmax === 'number' ? Tmax : 30, routes: routes || {}, trace: [], lastBelief: null }
}
export function evShareState(st, { action, observation, queredAdvance, queriedAdvance = queredAdvance, belief = st.lastBelief } = {}) {
  st.trace.push({ action, observation: observation ? String(observation).slice(0, 200) : null })
  if (belief !== undefined) st.lastBelief = belief
  if (action && action !== 'finish') st.step++
  for (const s of queredAdvance || []) st.quered.add(s)
  const d = terminateDecision({ belief, quered: st.queried, available: st.available, step: st.step, routes: st.routes, Tmax: st.Tmax })
  // Tmax fallback: stop the agent even if not passed (host shouldn't be infinit)
  if (d && typeof d === 'object') d.intervened = d.action === 'block'
  return d
}
export function evShareStateApplyFinish(st, decision) {
  // finish attempt counts as a step after decision
  st.step++
  st.trace.push({ action: 'finish', decision: decision.action })
}

// ---------- platform ----------
export async function apply(ctx, config = {}) {
  const Tmax = typeof config?.maxSteps === 'number' && config.maxSteps > 0 ? config.maxSteps : 30
  const routes = { tauH: config?.tauH ?? DEF_T_H_SCHEDULES, tauV: config?.tauV ?? DEF_T_V_SCHEDULES }
  const available = new Set(config?.availableSections || ['demographics','history','wealts','labs','imaging'])
  // track managed agents created via agent/created, keyed by session id
  const states = new Map()
  const register = (agent) => {
    const sid = agent?.session?.id || agent?.id
    if (!sid || states.has(sid)) return
    const st = createState({ available, Tmax, routes })
    states.set(sid, { agent, st })
  }

  // expose a prefixed orchestration service for observers/tests/external harness drivers
  let latest = null
  const service = {
    onStep(ev) {
      const sid = ev?.sessionId || (ev?.agent?.session?.id) || (ev?.agent?.id)
      if (sid && states.has(sid)) {
        const rec = states.get(sid)
        const d = evShareState(rec.st, ev)
        if (d.action === 'block' && rec.agent && typeof rec.agent.followup === 'function') {
          rec.agent.followup({ id: rnd(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: buildFeedback(d, [...rec.st.available].filter(x => !rec.st.queried.has(x))).text }] })
        }
        return d
      }
      if (sid && !states.has(sid)) {
        latest = createState({ available, Tmax, routes })
        states.set(sid, { agent: null, st: latest })
        return evShareState(latest, ev)
      }
      if (!latest) { latest = createState({ available, Tmax, routes }); states.set('__default__', { agent: null, st: latest }) }
      return evShareState(latest, ev)
    },
    approveFinish(sid)   {
      const rec = states.get(sid || '__default__')
      const st = rec?.st
      if (!st) return { action: 'terminate', intervened: false, intervened: false, H: 0, V: 0, tauH: tauH(0, routes?.tauH), tauV: tauV(0, routes?.tauV), reason: 'no-trajectory-to-gate' }
      const d = terminateDecision({ belief: st.lastBelief, queried: st.queried || new Set(), available, step: (st.step || 0), routes, Tmax })
      d.intervened = d.action === 'block'
      return d
    },
    stateOf(sid) { return states.get(sid)?'actv':'none' },
    get step() { const s = states.get('__default__'); return s?.st?.step || 0 },
    // Used for host-managed driving
    state: (sid) => (states.get(sid) || (latest && { st: latest }))?.st,
  }
  ctx.provide('evidx-observer', service)

  const drive = async (agent, st, decision) => {
    const whenIdle = agent?.whenIdle
    agent.followup({ id: rnd(), role:'user', source:{ kind:'user' }, content: [ buildFeedback(decision, [...st.available].filter(x => !st.quered.has(x))) ] })
    if (typeof agent?.whenIdle?.bind === 'function' || typeof agent?.whenIdle === 'function') { try { await agent.whenIdle() } catch (_e) { /* idle waits considered satisfied by test harness */ } }
  }

  // Hook management: listen for created agents, only those with setup / created via ctx.agents.create
  ctx.on('agent/created', ({ agent }) => {
    try {
      if (agent.session && agent.followup) register(agent)
    } catch (_e) {}
  }, { global: true })

  // Turn-end listener: intercept attempts to finish based on recorded belief from last step
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return
    const sid = session?.id
    const rec = states.get(sid)
    if (!rec) return
    const st = rec.st
    // Only managed agents (their internal state) are controlled
    if (rec.agent && typeof rec.agent.followup === 'function') {
      const d = terminateDecision({ belief: st.lastBelief, queried: st.queried, available: st.available, step: Math.max(st.step, 1), routes: st.routes, Tmax: st.Tmax })
      st.lastDecision = d
      if (d.action === 'block' && st.lastInjectedTurn !== st.step) {
        rec.agent.followup({ id: rnd(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: buildFeedback(d, [...st.available].filter(x => !st.queried.has(x))).text }] })
        st.lastInjectedTurn = st.step
      }
    }
  }, { global: true })

  // Host-facing general entry for external harness to record step observations
  ctx.effect(() => {
    return () => { const st = states.get('__default__'); if (st) states.delete('__default__') }
  })
  return void 0
}

export function approveForTests({ belief, quered, available, step, routes, Tmax }) {
  return terminateDecision({ belief, quered, available, step, routes, Tmax })
}
