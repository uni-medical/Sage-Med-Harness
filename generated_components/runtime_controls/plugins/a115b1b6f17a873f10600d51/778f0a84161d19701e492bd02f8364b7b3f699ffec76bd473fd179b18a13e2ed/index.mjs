// LOCKED: false
export const name = 'med-orch-tool-err'
export const inject = ['tools', 'commands']

export function decideToolError(cfg, st, info) {
  const max = Number.isFinite(Number(cfg?.maxRetries)) ? Number(cfg.maxRetries) : 1
  const fb = cfg?.fallbackTools || {}
  const opts = Array.isArray(fb[info?.toolName]) ? fb[info.toolName] : []
  const alt = info ? opts.find((t) => t && t !== info.toolName) : undefined
  const retries = (st && st.retries) || 0
  if (!info || !info.isError) return { action: 'none' }
  if (max > 0 && retries < max) return { action: 'retry', retries: retries + 1 }
  const map = cfg?.fallbackTools || {}
  const list = Array.isArray(map[info.toolName]) ? map[info.toolName] : []
  const next = list.find((t) => t && t !== info.toolName)
  if (next) return { action: 'fallback', tool: next, markUnavailable: true }
  return fallbackRest(cfg, alt)
}

function fallbackRest(cfg, alt) {
  if (alt) return { action: 'fallback', tool: alt, markUnavailable: true }
  return { action: 'passthrough' }
}

export function makeToolErrorMiddleware(cfg, store) {
  return async function (exec, next) {
    const agent = exec?.agent
    const sid = agent?.session?.id || agent?.id || 'default'
    const orig = exec?.call
    if (!orig) return next(exec)
    const stepKey = (agent?.stepId ?? agent?.turnId ?? 'step')
    const batch = await next(exec)
    const hit = batch?.results?.find((r) => r.callId === orig.id) || batch?.results?.[0]
    const item = hit?.result
    if (!item || !item.isError) return batch
    const replace = (result) => ({ ...batch, results: (batch?.results || []).filter((r) => r.callId !== hit.callId).concat([{ callId: orig.id, result }]) })
    const ws = store.get(sid) || { retries: 0, trigers: 0, unavailable: 0, history: [], steps: new Map() }
    const st = ws.steps.get(stepKey) || { retries: 0 }
    let cur = { ...orig }
    for (let i = 0; i < 8; i++) {
      const d = decideToolError(cfg, st, { toolName: orig.name, isError: true })
      if (d.action === 'none' || d.action === 'passthrough') return batch
      ws.triggers = (ws.triggers || 0) + 1
      ws.history.push({ at: Date.now(), tool: orig.name, action: d.action, retry: st.retries, fallback: d.tool || null })
      if (ws.history.length > 50) ws.history.shift()
      if (d.action === 'retry') {
        st.retries += 1
        ws.retries = (ws.retries || 0) + 1
        ws.steps.set(stepKey, st)
        store.set(sid, ws)
        cur = { ...orig, id: orig.id + ':r' + st.retries }
        const rb = await next({ ...exec, calls: [cur] })
        const hr = rb?.results?.[0]?.result
        if (hr && !hr.isError) return replace(hr)
        continue
      }
      if (d.markUnavailable) ws.unavailable = (ws.unavailable || 0) + 1
      ws.steps.set(stepKey, st)
      store.set(sid, ws)
      if (d.tool) {
        const fbCall = { ...orig, id: orig.id + ':fb', name: d.tool }
        const fb = await next({ ...exec, calls: [fbCall] })
        const fr = fb?.results?.[0]?.result
        if (fr && !fr.isError) return replace(fr)
        cur = { ...cur, name: d.tool }
        continue
      }
      return batch
    }
    return batch
  }
}

export function apply(ctx, config = {}) {
  const cfg = { maxRetries: config?.maxRetries ?? 1, fallbackTools: config?.fallbackTools || {}, onFallback: config?.onFallback || 'strong' }
  const store = new Map()
  const mw = makeToolErrorMiddleware(cfg, store)
  if (ctx.tools?.observe) {
    const off = ctx.tools.observe('tool/call', async (exec, next) => {
      try { return await mw(exec, next) } catch (e) { return next(exec.call) }
    })
    if (typeof off === 'function') ctx.effect(() => off)
  }
  const stateService = {
    snapshot: (sid) => { const s = store.get(sid); return s ? { retries: s.retries || 0, triggers: s.triggers || 0, unavailable: s.unavailable || 0, history: (s.history || []).slice(-10) } : { retries: 0, triggers: 0, unavailable: 0, history: [] } },
    clear: (sid) => { store.delete(sid) },
  }
  ctx.provide('medOrchStep.state', stateService)
  const _unused = () => ({
    snapshot: (sid) => { const s = store.get(sid); return s ? { retries: s.retries || 0, triggers: s.triggers || 0, unavailable: s.unavailable || 0, history: (s.history || []).slice(-10) } : { retries: 0, triggers: 0, unavailable: 0, history: [] } },
    clear: (sid) => { store.delete(sid) },
  })
  const _unused2 = () => ({
    snapshot: (sid) => { const s = store.get(sid); return s ? { retries: s.retries || 0, triggers: s.triggers || 0, unavailable: s.unavailable || 0, history: (s.history || []).slice(-10) } : { retries: 0, triggers: 0, unavailable: 0, history: [] } },
    clear: (sid) => { store.delete(sid) },
  })
  ctx.on('session/end', (session) => { if (session?.id) store.delete(session.id) }, { global: true })
  ctx.on('session/delete', (session) => { if (session?.id) store.delete(session.id) }, { global: true })
  const handler = async (_args, cmdCtx) => {
    const sid = cmdCtx?.session?.id
    const svc = (cmdCtx?.ctx && typeof cmdCtx.ctx.reflect?.get === 'function' ? cmdCtx.ctx.reflect.get('medOrchStep.state') : null) || stateService
    const snap = svc && typeof svc.snapshot === 'function' ? svc.snapshot(sid) : null
    return snap ? JSON.stringify(snap) : '{}'
  }
  const offCmd = ctx.commands?.register?.({ name: 'med-orch', description: 'Show tool-error recovery state', handler, execute: handler })
  if (typeof offCmd === 'function') ctx.effect(() => offCmd)
}

export async function driveToolCall(agent, name, args, signal) {
  if (!agent || typeof agent.followup !== 'function') throw new Error('agent.followup unavailable')
  agent.followup({ id: 'medOrch-' + Math.random().toString(36).slice(2) + '-' + Date.now(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'call tool: ' + name + ' with ' + JSON.stringify(args || {}) }] })
  if (typeof agent.whenIdle === 'function') await agent.whenIdle()
  return true
}
