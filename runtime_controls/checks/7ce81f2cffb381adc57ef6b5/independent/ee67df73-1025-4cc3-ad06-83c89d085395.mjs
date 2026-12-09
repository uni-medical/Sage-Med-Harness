// LOCKED: false
// Independent admission check for the TUNE evidence-management orchestration Entry.
// The check imports nothing from the Entry: all inputs and expectations are
// synthetic constants, and every service call goes through the installed host.

const INTERFACES = Object.freeze([
  'overlay', 'outline', 'outline_cyan', 'contour_fill', 'bbox', 'circle',
  'crosshair', 'arrow', 'caliper', 'crop', 'inset', 'mask_only',
])

function makeMask(width, height, rects) {
  const data = new Uint8Array(width * height)
  for (const [x0, y0, x1, y1] of rects) {
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) data[y * width + x] = 1
    }
  }
  return {width, height, data}
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n')
}

function readToolValue(result) {
  if (!result || typeof result !== 'object') throw new TypeError('tool result is missing')
  if (result.value !== undefined) return result.value
  const text = textOf(result.content)
  try { return JSON.parse(text) } catch { return text }
}

function serviceOf(ctx, assert) {
  assert.ok(ctx && typeof ctx === 'object', 'a real DSH context is required')
  const service = ctx.reflect.get('tuneEvidence')
  assert.ok(service && typeof service === 'object', 'the installed Entry must register the tuneEvidence service')
  for (const method of ['maskStats', 'planTarget', 'selectPresentation', 'renderPlan', 'resolveAnswer', 'runEvidencePipeline']) {
    assert.equal(typeof service[method], 'function', 'tuneEvidence.' + method + ' must be callable')
  }
  assert.deepEqual([...service.interfaces], [...INTERFACES], 'the evidence-presentation library must contain exactly the 12 published interfaces')
  return service
}

export async function runtimeCheck(ctx, assert, {entryId, role} = {}) {
  assert.equal(role, 'orchestration', 'this independent check is bound to the orchestration role')
  const svc = serviceOf(ctx, assert)

  // 1. Geometry is computed from the supplied mask, including the empty and
  // border-touching counterexamples.
  const square = svc.maskStats(makeMask(4, 4, [[1, 1, 2, 2]]))
  assert.equal(square.area, 4, 'maskStats area must count foreground cells')
  assert.equal(square.areaRatio, 0.25, 'maskStats areaRatio must be area / width*height')
  assert.deepEqual(square.bbox, {x0: 1, y0: 1, x1: 2, y1: 2, width: 2, height: 2}, 'maskStats bbox')
  assert.equal(square.aspectRatio, 1, 'maskStats aspectRatio')
  assert.deepEqual(square.centroid, {x: 1.5, y: 1.5}, 'maskStats centroid')
  assert.equal(square.touchesBorder, false, 'a centered mask must not touch the border')
  assert.equal(square.empty, false, 'a non-empty mask must not be marked empty')

  const empty = svc.maskStats(makeMask(3, 3, []))
  assert.equal(empty.area, 0, 'empty mask area')
  assert.equal(empty.empty, true, 'empty mask flag')
  assert.equal(empty.bbox, null, 'empty mask bbox')
  assert.equal(empty.centroid, null, 'empty mask centroid')
  assert.equal(empty.touchesBorder, false, 'empty mask border flag')

  const border = svc.maskStats(makeMask(6, 2, [[0, 0, 5, 0]]))
  assert.equal(border.touchesBorder, true, 'a mask on the image edge must report border contact')
  assert.equal(border.aspectRatio, 6, 'a 6x1 bounding box has aspect ratio 6')
  assert.throws(() => svc.maskStats({width: 2, height: 2, data: [1, 0, 1]}), RangeError, 'mask length mismatch must be rejected')

  // 2. Target planning is tool-aware, normalizes a legal target, and rejects
  // empty input, candidate answers, and out-of-vocabulary targets.
  const tool = {name: 'BiomedParse', vocabulary: ['lung', 'kidney', 'breast lesion', 'polyp'], requiresBox: false}
  const plan = svc.planTarget({
    question: 'Is this lesion benign or malignant?',
    toolCapabilities: tool,
    candidates: ['benign', 'malignant'],
    proposedTarget: '  Breast Lesion ',
  })
  assert.equal(plan.ok, true, 'a legal plan must be accepted')
  assert.equal(plan.target, 'breast lesion', 'targets must be trimmed and lower-cased')
  assert.equal(plan.tool, 'BiomedParse', 'the selected tool name must be preserved')
  assert.equal(plan.requiresBox, false, 'tool input requirements must be preserved')
  assert.equal(svc.planTarget({
    question: 'q', toolCapabilities: tool, candidates: ['Benign', 'Malignant'], proposedTarget: 'benign',
  }).reason, 'target-is-a-candidate-answer', 'a candidate answer must never become the evidence target')
  assert.equal(svc.planTarget({
    question: 'q', toolCapabilities: tool, candidates: [], proposedTarget: 'spleen',
  }).reason, 'target-outside-tool-vocabulary', 'a target outside the tool vocabulary must be rejected')
  assert.equal(svc.planTarget({
    question: '', toolCapabilities: tool, candidates: [], proposedTarget: 'lung',
  }).reason, 'empty-question', 'an empty question must be rejected')
  assert.equal(svc.planTarget({
    question: 'q', toolCapabilities: tool, candidates: [], proposedTarget: '   ',
  }).reason, 'empty-target', 'an empty target must be rejected')

  // 3. Presentation selection is deterministic and uses geometry plus question
  // cues; it must expose all 12 scored alternatives before any rendering exists.
  const lesion = svc.maskStats(makeMask(100, 100, [[40, 40, 60, 60]]))
  const measured = svc.selectPresentation({question: 'What is the size of the lesion in mm?', stats: lesion, hints: {}})
  assert.equal(measured.interface, 'caliper', 'a measurement question must select caliper')
  assert.equal(measured.scores.length, 12, 'presentation must score the whole interface library')
  assert.equal(measured.scores[0].name, 'caliper', 'the highest-scoring interface must be first')
  assert.equal(measured.scores[0].score, 1.99, 'caliper score must follow the declared deterministic weights')
  assert.equal(new Set(measured.scores.map(entry => entry.name)).size, 12, 'each interface must be scored exactly once')
  for (let i = 1; i < measured.scores.length; i++) {
    assert.ok(measured.scores[i - 1].score >= measured.scores[i].score, 'scores must be descending with a stable tie-break')
  }
  const measuredAgain = svc.selectPresentation({question: 'What is the size of the lesion in mm?', stats: lesion, hints: {}})
  assert.deepEqual(measuredAgain, measured, 'the same geometry and question must produce the same presentation decision')

  const boundary = svc.selectPresentation({question: 'Is the margin irregular or circumscribed?', stats: lesion, hints: {}})
  assert.ok(['outline', 'outline_cyan'].includes(boundary.interface), 'a boundary question must prefer an outline interface')
  const tiny = svc.maskStats(makeMask(200, 200, [[100, 100, 103, 103]]))
  const local = svc.selectPresentation({question: 'What is the texture of this region?', stats: tiny, hints: {localAppearance: true}})
  assert.ok(['crop', 'inset'].includes(local.interface), 'a small local-appearance target must prefer crop or inset')
  const located = svc.selectPresentation({question: 'Where is it located relative to the surrounding anatomy?', stats: lesion, hints: {}})
  assert.ok(['crosshair', 'arrow'].includes(located.interface), 'a context question must prefer a context-preserving pointer')
  const emptyPick = svc.selectPresentation({question: 'q', stats: empty, hints: {}})
  assert.equal(emptyPick.interface, 'crosshair', 'an empty mask must select the explicit no-localization interface')
  assert.equal(emptyPick.reason, 'empty-mask', 'empty selection must carry its reason')

  // 4. Render instructions are deterministic and interface-specific, but do not
  // draw anything themselves.
  const long = svc.maskStats(makeMask(100, 100, [[10, 40, 60, 45]]))
  const caliperPlan = svc.renderPlan({interface: 'caliper', stats: long})
  assert.equal(caliperPlan.drawable, true, 'a non-empty mask must be drawable')
  assert.equal(caliperPlan.caliperAxis, 'horizontal', 'calipers must follow the longer bounding-box axis')
  assert.deepEqual(caliperPlan.caliperEnds, [{x: 10, y: 42.5}, {x: 60, y: 42.5}], 'caliper endpoints must derive from the mask geometry')
  const circlePlan = svc.renderPlan({interface: 'circle', stats: svc.maskStats(makeMask(100, 100, [[10, 10, 29, 19]]))})
  assert.equal(circlePlan.circle.r, 10, 'the circle radius must be half the longer bounding-box side')
  assert.equal(svc.renderPlan({interface: 'outline', stats: empty}).drawable, false, 'an empty mask must not be rendered')
  assert.throws(() => svc.renderPlan({interface: 'unknown', stats: lesion}), RangeError, 'unknown render interfaces must be rejected')

  // 5. Answer resolution: identical answers bypass the Critic; differing answers
  // are position-swapped by the injectable RNG and then mapped back to source.
  let identicalCriticCalls = 0
  const same = await svc.resolveAnswer({
    question: 'q', target: 'breast lesion', stats: lesion,
    noToolAnswer: 'Benign', evidenceAnswer: 'Benign',
    critic: async () => { identicalCriticCalls++; return 'A' },
  })
  assert.equal(identicalCriticCalls, 0, 'identical answers must not invoke the Critic')
  assert.equal(same.final, 'Benign', 'identical answers must return a0')
  assert.equal(same.source, 'identical', 'identical answers must be labelled identical')
  assert.equal(same.criticInvoked, false, 'identical answers must report no Critic call')
  assert.equal(same.swapped, false, 'identical answers must not be swapped')

  let swapRequest
  const swapped = await svc.resolveAnswer({
    question: 'q', target: 'breast lesion', stats: lesion,
    noToolAnswer: 'Benign', evidenceAnswer: 'Malignant',
    critic: async request => { swapRequest = request; return 'A' },
    rng: () => 0.1,
  })
  assert.equal(swapped.swapped, true, 'rng below 0.5 must put the evidence answer in slot A')
  assert.equal(swapRequest.slotA, 'Malignant', 'Critic slot A must contain the evidence-conditioned answer')
  assert.equal(swapRequest.slotB, 'Benign', 'Critic slot B must contain the no-tool answer')
  assert.equal(swapped.final, 'Malignant', 'slot A must map back to the evidence answer')
  assert.equal(swapped.source, 'evidence', 'the resolved source must be evidence')
  assert.equal(swapped.criticInvoked, true, 'differing answers must invoke the Critic')

  let unswappedRequest
  const unswapped = await svc.resolveAnswer({
    question: 'q', target: 'breast lesion', stats: lesion,
    noToolAnswer: 'Benign', evidenceAnswer: 'Malignant',
    critic: async request => { unswappedRequest = request; return 'A' },
    rng: () => 0.9,
  })
  assert.equal(unswapped.swapped, false, 'rng at or above 0.5 must preserve the order')
  assert.equal(unswappedRequest.slotA, 'Benign', 'Critic slot A must contain the no-tool answer')
  assert.equal(unswappedRequest.slotB, 'Malignant', 'Critic slot B must contain the evidence answer')
  assert.equal(unswapped.final, 'Benign', 'slot A must map back to the no-tool answer')
  assert.equal(unswapped.source, 'no-tool', 'the resolved source must be no-tool')
  await assert.rejects(() => svc.resolveAnswer({
    question: 'q', noToolAnswer: 'a', evidenceAnswer: 'b', rng: () => 0.1,
  }), TypeError, 'a differing pair without a Critic must be rejected')
  await assert.rejects(() => svc.resolveAnswer({
    question: 'q', noToolAnswer: 'a', evidenceAnswer: 'b', critic: async () => 'C', rng: () => 0.1,
  }), RangeError, 'the Critic must return only A or B')
  await assert.rejects(() => svc.resolveAnswer({
    question: 'q', noToolAnswer: 'a', evidenceAnswer: 'b', critic: async () => 'A', rng: () => 1,
  }), RangeError, 'the RNG must return a value in [0,1)')

  // 6. The full pipeline composes the three stages and short-circuits a rejected
  // plan before segmentation. Callback values are deterministic fixtures, not
  // model requests.
  let segmentCalls = 0
  const pipeline = await svc.runEvidencePipeline({
    question: 'What is the size of the lesion in mm?',
    image: {id: 'synthetic-image'},
    toolCapabilities: tool,
    candidates: ['benign', 'malignant'],
    proposedTarget: 'breast lesion',
    segment: async ({target}) => { segmentCalls++; assert.equal(target, 'breast lesion'); return makeMask(100, 100, [[40, 40, 60, 60]]) },
    answerNoTool: async () => 'Benign',
    answerWithEvidence: async ({interface: iface}) => { assert.ok(INTERFACES.includes(iface)); return 'Malignant' },
    critic: async () => 'B',
    rng: () => 0.9,
  })
  assert.equal(segmentCalls, 1, 'the accepted plan must reach segmentation exactly once')
  assert.equal(pipeline.ok, true, 'the full pipeline must succeed on a legal plan')
  assert.equal(pipeline.target, 'breast lesion', 'the pipeline must carry the normalized target')
  assert.equal(pipeline.interface, 'caliper', 'the pipeline must carry the selected presentation')
  assert.equal(pipeline.presentationScores.length, 12, 'the pipeline must expose all presentation scores')
  assert.equal(pipeline.final, 'Malignant', 'the pipeline must return the Critic-selected answer')
  assert.equal(pipeline.source, 'evidence', 'the pipeline must report the selected source')
  assert.equal(pipeline.criticInvoked, true, 'the pipeline must expose whether the Critic ran')

  const rejected = await svc.runEvidencePipeline({
    question: 'q', image: {}, toolCapabilities: tool, candidates: ['benign'],
    proposedTarget: 'benign',
    segment: async () => { throw new Error('must not segment a rejected target') },
    answerNoTool: async () => 'x',
    answerWithEvidence: async () => 'y',
  })
  assert.equal(rejected.ok, false, 'a rejected plan must fail the pipeline')
  assert.equal(rejected.stage, 'plan', 'a rejected plan must fail at the planning stage')
  assert.equal(rejected.reason, 'target-is-a-candidate-answer', 'the pipeline must preserve the rejection reason')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask} = {}) {
  assert.equal(role, 'orchestration', 'this independent check is bound to the orchestration role')
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs a real DSH context')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  const svc = serviceOf(ctx, assert)

  // The service is exercised in the fresh integration Profile before the task.
  const stats = svc.maskStats(makeMask(4, 4, [[1, 1, 2, 2]]))
  const picked = svc.selectPresentation({question: 'What is the size of the lesion in mm?', stats, hints: {}})
  assert.equal(picked.interface, 'caliper', 'the installed service must make its deterministic presentation decision')

  // A service-only registration cannot drive an Agent turn. A valid extension
  // must expose a model-visible evidence-management entry point; discover it by
  // its TUNE role description or by its task-bearing schema rather than by a
  // hard-coded version or fixed tool name.
  const schemas = ctx.tools.schemas()
  const tuneSchemas = schemas.filter(schema => {
    const name = String(schema.name || '')
    const description = String(schema.description || '')
    const properties = schema.parameters?.properties || {}
    return /tune/i.test(name) || /tune.?evidence/i.test(name) || /evidence management/i.test(description)
      || (Object.prototype.hasOwnProperty.call(properties, 'question') && Object.prototype.hasOwnProperty.call(properties, 'candidates'))
  })
  assert.ok(tuneSchemas.length === 1, 'exactly one model-visible TUNE evidence-management tool is required; found: ' + JSON.stringify(tuneSchemas.map(schema => schema.name)))
  const schema = tuneSchemas[0]
  const toolName = schema.name
  const definition = ctx.tools.get(toolName)
  assert.ok(definition, 'the discovered TUNE tool must be registered in the host tool registry: ' + toolName)

  const base = {
    question: 'What is the size of the lesion in mm?',
    candidates: ['benign', 'malignant'],
    proposedTarget: 'breast lesion',
    toolCapabilities: {name: 'BiomedParse', vocabulary: ['breast lesion'], requiresBox: false},
    mask: {width: 4, height: 4, data: [0, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 0]},
    image: {id: 'synthetic-image'},
    noToolAnswer: 'Benign',
    evidenceAnswer: 'Malignant',
    answerNoTool: 'Benign',
    answerWithEvidence: 'Malignant',
    critic: 'B',
    criticPick: 'B',
    rng: 0.9,
    hints: {},
  }
  const properties = schema.parameters?.properties || {}
  const required = Array.isArray(schema.parameters?.required) ? schema.parameters.required : []
  const args = {}
  for (const name of Object.keys(properties)) {
    if (Object.prototype.hasOwnProperty.call(base, name)) {
      args[name] = base[name]
    } else if (required.includes(name)) {
      const type = properties[name]?.type
      args[name] = type === 'number' ? 0 : type === 'boolean' ? false : type === 'array' ? [] : type === 'object' ? {} : 'synthetic'
    }
  }
  for (const name of required) {
    if (!Object.prototype.hasOwnProperty.call(args, name)) {
      args[name] = Object.prototype.hasOwnProperty.call(base, name) ? base[name] : 'synthetic'
    }
  }

  const finalText = 'Synthetic TUNE result: evidence answer Malignant (source: evidence).'
  const {requests, events} = await runTask({
    prompt: 'TUNE-SYNTHETIC-2026-11-23: call the evidence-management tool once with the supplied synthetic mask and answers, then report the selected final answer and its source.',
    responses: [{tool: toolName, arguments: args}, finalText],
  })

  assert.equal(requests.length, 2, 'the integration task must make exactly the declared tool-call and final-answer requests')
  const first = requests[0]
  assert.ok(Array.isArray(first.messages) && first.messages.length > 0, 'the first request must carry real messages')
  assert.ok(Array.isArray(first.tools) && first.tools.some(tool => tool.name === toolName), 'the TUNE tool must be model-visible in the first request')

  const calls = events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 1, 'the real Agent turn must dispatch exactly one TUNE tool call')
  const call = calls[0]
  assert.equal(call.data.name, toolName, 'the dispatched tool must be the discovered TUNE tool')
  assert.deepEqual(JSON.parse(call.data.arguments), args, 'the Agent turn must send the declared synthetic TUNE input')

  const settled = events.find(event => event.type === 'tool/result' && event.data?.message?.toolCallId === call.data.callId)
  assert.ok(settled, 'the TUNE tool call must produce a Session tool/result event')
  const payload = readToolValue(settled.data.message)
  assert.notEqual(settled.data.message.isError, true, 'the TUNE tool must not fail on valid synthetic input')
  const value = payload && typeof payload === 'object' && payload.result && typeof payload.result === 'object' ? payload.result : payload
  assert.equal(value.target, 'breast lesion', 'the tool result must report the accepted target')
  assert.equal(value.interface, 'caliper', 'the tool result must report the deterministic presentation')
  assert.equal(value.final, 'Malignant', 'the tool result must report the Critic-selected answer')
  assert.equal(value.source, 'evidence', 'the tool result must report the evidence source')

  const second = requests[1]
  const toolMessages = second.messages.filter(message => message.role === 'tool')
  assert.equal(toolMessages.length, 1, 'the second request must carry exactly one TUNE tool result')
  assert.equal(toolMessages[0].toolCallId, call.data.callId, 'the tool result must answer the declared TUNE call')
  assert.match(textOf(toolMessages[0].content), /"final"\s*:\s*"Malignant"/, 'the model-visible tool result must carry the selected final answer')
  assert.match(textOf(toolMessages[0].content), /"source"\s*:\s*"evidence"/, 'the model-visible tool result must carry the selected source')

  const assistant = events.findLast(event => event.type === 'assistant/message')
  assert.ok(assistant, 'the Agent turn must record a final assistant message')
  assert.equal(textOf(assistant.data.message.content), finalText, 'the final model response must follow the declared synthetic sequence')
}