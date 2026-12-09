// LOCKED: false
/**
 * Independent acceptance for the MedClaw orchestration entry.
 *
 * Paper basis (arXiv:2608.14015):
 *  - III-C: text-only orchestrator maintains running context c_t, emits
 *    (tool, typed arguments), appends the textual observation, repeats until
 *    STOP, and keeps the ordered trajectory rho for audit.
 *  - III-D: fixed tool set T = {view_full_video, crop_video,
 *    select_video_frame, crop_video_frame, search_surgical_kb}; the full-video
 *    view is itself coarse-to-fine and returns a tight RELEVANT_WINDOW.
 *  - III-F: directed re-look means a before/after question is answered from the
 *    window adjacent to the localized event; the policy must say so.
 *
 * Integration shape asserted here: the native DSH agent loop is EXTENDED with
 * the five real DSH tools plus the orchestrator policy and deterministic call
 * guards.  A second AgentFactory is not required and must not replace the SDK
 * Agent.  The model remains the text orchestrator; therefore the checks below
 * require the model's real tool calls to pass through the plugin's validation
 * and repetition/budget control, to append real textual observations to the
 * next request, and to end the turn with a final answer grounded in them.
 */
import { randomUUID } from 'node:crypto'

const PAPER_TOOLS = Object.freeze({
  view_full_video: ['question'],
  crop_video: ['startSec', 'endSec'],
  select_video_frame: ['atSec'],
  crop_video_frame: ['atSec', 'x1', 'y1', 'x2', 'y2'],
  search_surgical_kb: ['query'],
})

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!block || typeof block !== 'object') return ''
      if (typeof block.text === 'string') return block.text
      if (typeof block.content === 'string') return block.content
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/** Only the model-visible text blocks of one real request (never source metadata). */
function requestText(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages.map((message) => textOf(message?.content)).join('\n')
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0
  let count = 0
  let at = 0
  while ((at = haystack.indexOf(needle, at)) !== -1) {
    count += 1
    at += needle.length
  }
  return count
}

function markerFrom(text) {
  const line = String(text)
    .split('\n')
    .find((candidate) => /RELEVANT_WINDOW/i.test(candidate))
  const marker = (line ?? String(text)).replace(/\s+/g, ' ').trim()
  return marker.slice(0, 96)
}

function readService(ctx, assert) {
  let service
  try {
    service = ctx.reflect.get('medclawOrchestrator')
  } catch (error) {
    assert.fail(`medclawOrchestrator must be registered as a real DSH service: ${error?.message ?? error}`)
  }
  assert.ok(
    service && typeof service === 'object',
    'medclawOrchestrator must be a real service value, not a placeholder',
  )
  return service
}

function assertToolContract(ctx, assert, agent) {
  const definitions = ctx.tools.definitions(agent)
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'the real agent must see registered tools')
  const byName = new Map(definitions.map((definition) => [definition.name, definition]))
  for (const [name, requiredArgs] of Object.entries(PAPER_TOOLS)) {
    const definition = byName.get(name)
    assert.ok(definition, `paper tool ${name} must be registered as a real DSH tool`)
    assert.equal(typeof definition.description, 'string', `${name} needs a model-visible description`)
    assert.ok(definition.description.trim().length > 0, `${name} description must not be empty`)
    const properties = definition.parameters?.properties
    assert.ok(properties && typeof properties === 'object', `${name} must declare an object parameter schema`)
    for (const argument of requiredArgs) {
      assert.ok(properties[argument], `${name} must declare typed argument "${argument}"`)
    }
  }
  return byName
}

async function invoke(ctx, agent, name, args) {
  const batch = await ctx.tools.execute({
    calls: [
      {
        type: 'tool-call',
        id: `accept-${name}-${randomUUID()}`,
        name,
        arguments: JSON.stringify(args),
      },
    ],
    signal: new AbortController().signal,
    agent,
  })
  const outcome = batch?.results?.[0]?.result
  return {
    isError: outcome?.isError === true,
    text: textOf(outcome?.content),
    concluded: batch?.concluded === true,
  }
}

/** Runtime: the five paper tools exist as real DSH tools and produce textual observations. */
export async function runtimeCheck(ctx, assert, { role }) {
  // The installation native-contract probe does not always forward the manifest
  // role; entryId already binds this check to the Entry and harness.role is a
  // manifest fact. Only reject a contradictory role, never fail on omission.
  assert.ok(
    role === undefined || role === 'orchestration',
    `this entry must be checked in the orchestration role, got ${String(role)}`,
  )
  readService(ctx, assert)

  const assembled = await ctx.systemPrompt.assemble({})
  const policyText = (assembled.sections ?? []).map((section) => String(section.text ?? '')).join('\n')
  assert.ok(policyText.length > 0, 'the orchestrator policy must be part of the assembled system prompt')
  for (const name of Object.keys(PAPER_TOOLS)) {
    assert.ok(policyText.includes(name), `assembled prompt must expose paper tool ${name} to the orchestrator`)
  }
  assert.match(policyText, /\bSTOP\b/, 'assembled prompt must define the STOP condition')
  assert.match(
    policyText,
    /(adjacent|preceding|following|re-look|relook)/i,
    'assembled prompt must carry the directed re-look / adjacent-window rule',
  )

  const handle = await ctx.agents.create({
    sessionId: randomUUID(),
    meta: { cwd: process.cwd() },
  })
  try {
    assert.ok(handle?.agent, 'the native agent factory must still return a real agent handle')
    assert.equal(handle.agent.session?.id, handle.agent.id, 'the agent must own a real session')
    for (const method of ['cancel', 'whenIdle', 'runMaintenance', 'send', 'followup', 'steer', 'inject']) {
      assert.equal(
        typeof handle.agent[method],
        'function',
        `the native Agent SDK surface must remain intact (missing ${method})`,
      )
    }

    assertToolContract(ctx, assert, handle.agent)

    // Coarse-to-fine full-video read: Stage 1 timeline + Stage 2 tight window.
    const full = await invoke(ctx, handle.agent, 'view_full_video', {
      question: 'What was done right before the coagulated vessel was cut with curved scissors?',
    })
    assert.equal(full.isError, false, 'view_full_video must execute, not fail as an unknown or dead tool')
    assert.match(
      full.text,
      /RELEVANT_WINDOW\s*:\s*[0-9:.]+\s*[-–]\s*[0-9:.]+/i,
      'view_full_video must return the tight sub-window produced by the coarse-to-fine pass',
    )
    assert.ok(full.text.length > 20, 'view_full_video must return a textual timeline observation')

    // Directed re-look: the window adjacent to the localized event is readable.
    const before = await invoke(ctx, handle.agent, 'crop_video', {
      startSec: 10,
      endSec: 20,
      question: 'preceding window',
    })
    assert.equal(before.isError, false, 'crop_video must execute for the adjacent (preceding) window')
    assert.ok(before.text.length > 0, 'crop_video must return a textual observation')
    assert.notEqual(
      before.text,
      full.text,
      'changing the tool and its window must change the observation returned to the orchestrator',
    )

    const frame = await invoke(ctx, handle.agent, 'select_video_frame', {
      atSec: 12,
      question: 'which instrument is visible at this instant?',
    })
    assert.equal(frame.isError, false, 'select_video_frame must execute as a real DSH tool')
    assert.ok(frame.text.length > 0, 'select_video_frame must return a textual observation')

    const cropFrame = await invoke(ctx, handle.agent, 'crop_video_frame', {
      atSec: 12,
      x1: 0.1,
      y1: 0.2,
      x2: 0.5,
      y2: 0.6,
      question: 'describe the instrument tip in this region',
    })
    assert.equal(cropFrame.isError, false, 'crop_video_frame must execute as a real DSH tool')
    assert.ok(cropFrame.text.length > 0, 'crop_video_frame must return a textual observation')

    const kb = await invoke(ctx, handle.agent, 'search_surgical_kb', {
      query: 'bipolar coagulation before vessel division',
      type: 'procedure',
      k: 2,
    })
    assert.equal(kb.isError, false, 'search_surgical_kb must execute as a real DSH tool')
    assert.ok(kb.text.length > 0, 'search_surgical_kb must return a textual observation')
  } finally {
    await handle.dispose()
  }
}

/** Integration: a real deterministic agent turn is driven through the paper tool loop. */
export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  // The installation native-contract probe does not always forward the manifest
  // role; entryId already binds this check to the Entry and harness.role is a
  // manifest fact. Only reject a contradictory role, never fail on omission.
  assert.ok(
    role === undefined || role === 'orchestration',
    `this entry must be checked in the orchestration role, got ${String(role)}`,
  )
  assert.ok(entryId, 'the host must supply the current entry id')

  const validCrop = {
    startSec: 10,
    endSec: 20,
    question: 'What happened immediately before the vessel was divided?',
  }

  const responses = [
    {
      tool: 'view_full_video',
      arguments: { question: 'What was done right before the coagulated vessel was cut with curved scissors?' },
    },
    // Invalid typed argument: endSec <= startSec must be rejected by the real call path.
    { tool: 'crop_video', arguments: { startSec: 40, endSec: 20 } },
    // Valid adjacent-window re-look, then repeated identical calls to exercise the
    // deterministic repetition/budget guard in real DSH execution.
    { tool: 'crop_video', arguments: validCrop },
    { tool: 'crop_video', arguments: validCrop },
    { tool: 'crop_video', arguments: validCrop },
    { tool: 'crop_video', arguments: validCrop },
    'The vessel was coagulated with bipolar forceps immediately before it was cut with curved scissors.',
  ]

  const result = await runTask({
    prompt:
      'Answer from the surgical video: what was done right before the coagulated vessel was cut with curved scissors?',
    responses,
    before: async (agent) => {
      readService(ctx, assert)
      assertToolContract(ctx, assert, agent)
      assert.ok(agent?.session?.id, 'before() must receive the real task agent')
    },
    after: async (agent, { requests, events }) => {
      assert.ok(Array.isArray(requests) && requests.length >= 2, 'the task must issue more than one real model request')
      assert.ok(Array.isArray(events) && events.length > 0, 'the task must return real session events')

      // Policy is model-visible in the real request, not just registered somewhere.
      const firstRequest = requestText(requests[0])
      assert.ok(firstRequest.includes('view_full_video'), 'the orchestrator policy must reach the model request')
      assert.ok(firstRequest.includes('crop_video'), 'the orchestrator policy must reach the model request')
      assert.match(firstRequest, /\bSTOP\b/, 'the STOP condition must be visible to the orchestrator')

      const calls = events.filter((event) => event.type === 'tool/call')
      const results = events.filter((event) => event.type === 'tool/result')
      assert.equal(calls.length, 6, 'all six declared tool calls must reach the real tool pipeline')
      assert.deepEqual(
        calls.map((event) => event.data.name),
        ['view_full_video', 'crop_video', 'crop_video', 'crop_video', 'crop_video', 'crop_video'],
        'tool calls must be executed in the declared order',
      )

      const resultByCallId = new Map(
        results.map((event) => [event.data.message?.toolCallId, event.data]),
      )
      const outcomeFor = (call) => resultByCallId.get(call.data.callId)
      const viewOutcome = outcomeFor(calls[0])
      assert.ok(viewOutcome, 'view_full_video must have a real tool/result')
      assert.notEqual(viewOutcome.message?.isError, true, 'view_full_video must not fail in the real turn')
      const viewText = textOf(viewOutcome.message?.content)
      assert.match(
        viewText,
        /RELEVANT_WINDOW\s*:\s*[0-9:.]+\s*[-–]\s*[0-9:.]+/i,
        'the coarse-to-fine observation must return a tight RELEVANT_WINDOW to the orchestrator',
      )

      // Negative case: reversed time range is rejected by the plugin, not executed.
      const invalidOutcome = outcomeFor(calls[1])
      assert.ok(invalidOutcome, 'the invalid crop_video call must return a result')
      assert.equal(invalidOutcome.message?.isError, true, 'endSec <= startSec must be rejected')
      assert.match(
        textOf(invalidOutcome.message?.content),
        /(time|order|end|start|window|invalid|argument)/i,
        'the rejection must explain the invalid typed argument',
      )

      // Valid adjacent re-look executes; repeated identical calls hit the guard.
      const validOutcomes = calls.slice(2).map((call) => {
        const outcome = outcomeFor(call)
        assert.ok(outcome, 'every crop_video call must return a result')
        return outcome
      })
      const successfulCrops = validOutcomes.filter((outcome) => outcome.message?.isError !== true)
      assert.ok(successfulCrops.length >= 1, 'the adjacent-window crop_video must actually execute')
      const guarded = validOutcomes.some(
        (outcome) =>
          outcome.message?.isError === true ||
          /(repeat|duplicate|skip|budget|limit)/i.test(textOf(outcome.message?.content)),
      )
      assert.ok(
        guarded,
        'repeated identical calls must change real DSH execution (repetition/budget control), not only logs',
      )

      // Context c_t: the real observation is appended once to the next request body.
      const viewMarker = markerFrom(viewText)
      const secondRequest = requestText(requests[1])
      assert.ok(secondRequest.includes(viewMarker), 'the view_full_video observation must enter the next request')
      assert.equal(
        countOccurrences(secondRequest, viewMarker),
        1,
        'the same observation must not be injected twice into one request body',
      )

      const cropText = textOf(successfulCrops[0].message?.content)
      const cropMarker = markerFrom(cropText)
      const carryingRequest = requests.slice(1).find((request) => requestText(request).includes(cropMarker))
      assert.ok(carryingRequest, 'the crop_video observation must enter a later model request')
      assert.equal(
        countOccurrences(requestText(carryingRequest), cropMarker),
        1,
        'the crop observation must appear once per request body',
      )

      // STOP: the turn ends with the final assistant answer, with no tool call after it.
      const assistantEvents = events.filter((event) => event.type === 'assistant/message')
      assert.ok(assistantEvents.length >= 1, 'the turn must persist a real assistant message')
      const finalAssistant = assistantEvents[assistantEvents.length - 1]
      assert.match(
        textOf(finalAssistant.data.message?.content),
        /coagulat/i,
        'the final answer must be present in the persisted assistant message',
      )
      const callsAfterFinal = calls.filter((call) => call.seq > finalAssistant.seq)
      assert.equal(callsAfterFinal.length, 0, 'no tool call may follow the final STOP answer')
      assert.ok(
        events.some((event) => event.type === 'turn/end'),
        'the real turn must close after STOP',
      )
    },
  })

  assert.ok(Array.isArray(result.requests) && result.requests.length >= 2, 'runTask must return real model requests')
  assert.ok(Array.isArray(result.events) && result.events.length > 0, 'runTask must return real session events')
}