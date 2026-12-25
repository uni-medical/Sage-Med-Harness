// LOCKED: false
import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from './index.mjs'
import { evaluateCycle } from './index.mjs'

const A0 = 2, T0 = 4

test('positive', () => {
  // 坐姿 TREMOR -> Soft；随后 PAIN -> EmergencyStop，A=0, θbias=θcurrent
  let s = plugin.evaluateCycle({ defaultAmplitude: A0, defaultPeriod: T0, mode: 'Soft', gammaA: 0.5, gammaT: 1.6 })
  assert.equal(s.action, 'Soft')
  assert.equal(s.amplitude, 1)
  assert.equal(s.period, 6.4)
  s = plugin.evaluateCycle({ defaultAmplitude: A0, defaultPeriod: T0, currentAngle: 0.73, mode: 'EmergencyStop' })
  assert.equal(s.action, 'EmergencyStop')
  assert.equal(s.amplitude, 0)
  assert.equal(s.bias, 0.73)
})

test('negative', () => {
  // 无 PAIN 时仅保持 Soft，不改写 θbias，不出现 EmergencyStop
  const s = plugin.evaluateCycle({ defaultAmplitude: A0, defaultPeriod: T0, currentAngle: 0.73, mode: 'Soft', gammaA: 0.5, gammaT: 1.6 })
  assert.equal(s.action, 'Soft')
  assert.equal(s.amplitude, 1)
  assert.equal(s.period, 6.4)
  assert.equal(s.bias, 0)
  assert.notEqual(s.mode, 'EmergencyStop')
})

test('baseline action0 unchanged', () => {
  const s = plugin.evaluateCycle({ defaultAmplitude: A0, defaultPeriod: T0, mode: 'Continue' })
  assert.equal(s.action, 'Continue')
  assert.equal(s.amplitude, A0)
  assert.equal(s.period, T0)
  assert.equal(s.bias, 0)
})

function fakeCtx(config) {
  const tools = new Map()
  const ctx = {
    tools: {
      register(def) { tools.set(def.name, def) },
    },
    on() {},
    effect() {},
  }
  plugin.apply(ctx, config)
  const call = async (name, args) => tools.get(name).execute(args, {})
  return { tools, call }
}

test('tool escalation and reversibility', async () => {
  const { call } = fakeCtx({ defaultAmplitude: A0, defaultPeriod: T0 })
  let r = await call('pain_tremor_control', { physicalToken: 'TREMOR', sitting: true, currentAngle: 0.5 })
  assert.equal(r.decision.action, 'Soft')
  assert.equal(r.decision.amplitude, 1)
  r = await call('pain_tremor_control', { visualToken: 'PAIN', currentAngle: 0.91 })
  assert.equal(r.decision.action, 'EmergencyStop')
  assert.equal(r.decision.amplitude, 0)
  assert.equal(r.decision.bias, 0.91)
  assert.equal(r.decision.escalated, true)
  // 疼痛消失，回到 Action 1
  r = await call('pain_tremor_control', { visualToken: 'NEUTRAL', currentAngle: 0.91 })
  assert.equal(r.decision.action, 'Soft')
  assert.equal(r.decision.amplitude, 1)
  assert.equal(r.decision.period, 6.4)
  assert.equal(r.decision.escalated, false)
})

test('no escalation without sitting or without tremor', async () => {
  const { call } = fakeCtx({ defaultAmplitude: A0, defaultPeriod: T0 })
  let r = await call('pain_tremor_control', { physicalToken: 'TREMOR', sitting: false, currentAngle: 0.2 })
  r = await call('pain_tremor_control', { sitting: true, visualToken: 'PAIN', physicalToken: 'NONE', currentAngle: 0.2 })
  r = await call('pain_tremor_control', { sitting: true, visualToken: 'PAIN', currentAngle: 0.2 })
  assert.equal(r.decision.action, 'Continue')
})

test('missing config uses default presets', async () => {
  const { call } = fakeCtx({})
  const r = await call('pain_tremor_control', { physicalToken: 'TREMOR', sitting: true, currentAngle: 0.5 })
  assert.equal(r.enabled, true)
  assert.equal(r.decision.action, 'Soft')
  assert.equal(r.decision.amplitude, 1)
  assert.equal(r.decision.period, 6.4)
})

function buildRuntimeCtx() {
  const tools = new Map()
  const ctx = {
    tools: {
      register(def) { tools.set(def.name, def) },
      definitions() { return [...tools.values()] },
    },
    on() {},
    effect() {},
  }
  plugin.apply(ctx, { defaultAmplitude: A0, defaultPeriod: T0 })
  return ctx
}

async function callTool(ctx, name, args) {
  const id = 'c-' + globalThis.crypto.randomUUID()
  const out = await ctx.tools.execute({ calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }], signal: new AbortController().signal })
  const hit = out.results.find(r => r.callId === id)
  assert.ok(hit)
  const item = hit.result
  return item
}

export async function runtimeCheck(ctx, assert) {
  const regs = ctx.tools.definitions().map(d => d.name)
  assert.ok(regs.includes('pain_tremor_control'), 'tool should be registered')
  assert.ok(regs.includes('pain_tremor_state'), 'state tool should be registered')
  let item = await callTool(ctx, 'pain_tremor_control', { physicalToken: 'TREMOR', sitting: true, visualToken: 'NEUTRAL', currentAngle: 0.5 })
  assert.equal(item.isError, false, item.error?.message)
  assert.equal(item.value.decision.action, 'Soft')
  assert.equal(item.value.decision.amplitude, 1)
  assert.equal(item.value.decision.period, 6.4)
  item = await callTool(ctx, 'pain_tremor_control', { visualToken: 'PAIN', currentAngle: 0.91 })
  assert.equal(item.value.decision.action, 'EmergencyStop')
  assert.equal(item.value.decision.amplitude, 0)
  assert.equal(item.value.decision.bias, 0.91)
  assert.equal(item.value.decision.escalated, true)
  // 疼痛消失后回到 Action 1（同一默认会话状态池）
  await callTool(ctx, 'pain_tremor_control', { physicalToken: 'TREMOR', sitting: true, visualToken: 'NEUTRAL' })
  item = await callTool(ctx, 'pain_tremor_state', {})
  assert.equal(item.value.state.action, 1)
  // 无震颤时即使有 PAIN 也不升级
  await callTool(ctx, 'pain_tremor_control', { physicalToken: 'NONE', sitting: true, visualToken: 'PAIN' })
  item = await callTool(ctx, 'pain_tremor_state', {})
  assert.equal(item.value.state.action, 0)
}
