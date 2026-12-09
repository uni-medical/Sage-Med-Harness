// Independent admission check for the ASD strategy evaluation / feedback Entry.
//
// Frozen contract (derived from the paper's Correct module and the Entry
// capability text, not from the old implementation):
//   * service `asdStrategyEval` is readable with ctx.reflect.get and exposes
//     correct / evaluateStrategies / evaluateJudges / stats;
//   * three model-visible tools expose the same deterministic mechanisms so a
//     real Agent turn actually executes them (not a service that is never run);
//   * real tool/session results are recorded exactly once in the feedback
//     statistics (no double counting), and the tool results travel back to the
//     next model request.
//
// No imports: the DSH probe injects the real ctx, a counting assert, and
// runTask. Fixtures are synthetic and every expected number is independently
// derived below.

const SERVICE_NAME = 'asdStrategyEval'
const ROLE = 'evaluationFeedback'
const TOLERANCE = 1e-9

const SELECTED = 'Instruction'

const SEG = {
  r1: {text: '感谢您的配合。', strategy: 'Reinforcement'},
  i1: {text: '请告诉我疼痛评分。', strategy: 'Instruction'},
  r2: {text: '我们会继续观察。', strategy: 'Reinforcement'},
  i2: {text: '请深呼吸。', strategy: 'Instruction'},
}

function mixedSegments() {
  return [
    {...SEG.r1},
    {...SEG.i1},
    {...SEG.r2},
  ]
}

function allMatchSegments() {
  return [{...SEG.i1}, {...SEG.i2}]
}

function noneMatchSegments() {
  return [{...SEG.r1}, {...SEG.r2}]
}

// Four independent Correct cases. `corrected` is true iff at least one segment
// was removed; the kept text is the exact concatenation of kept segments.
function correctCases() {
  return {
    mixed: {
      segments: mixedSegments(),
      expected: {
        text: SEG.i1.text,
        keptTexts: [SEG.i1.text],
        removedTexts: [SEG.r1.text, SEG.r2.text],
        corrected: true,
      },
    },
    allMatch: {
      segments: allMatchSegments(),
      expected: {
        text: SEG.i1.text + SEG.i2.text,
        keptTexts: [SEG.i1.text, SEG.i2.text],
        removedTexts: [],
        corrected: false,
      },
    },
    noneMatch: {
      segments: noneMatchSegments(),
      expected: {
        text: '',
        keptTexts: [],
        removedTexts: [SEG.r1.text, SEG.r2.text],
        corrected: true,
      },
    },
    empty: {
      segments: [],
      expected: {
        text: '',
        keptTexts: [],
        removedTexts: [],
        corrected: false,
      },
    },
  }
}

// Multiset and LCS expectations.
//
// reordered: pred [R, I, Q], ref [I, R, Q]
//   multiset counts are identical -> overlap 3, precision 1, recall 1, F1 1.
//   LCS is length 2 (R,Q or I,Q) -> precision 2/3, recall 2/3, F1 2/3.
// partial: pred [I], ref [I, I, R]
//   multiset overlap 1 -> precision 1, recall 1/3, F1 1/2.
//   LCS match 1 -> precision 1, recall 1/3, F1 1/2.
function strategyCases() {
  return {
    reordered: {
      pred: ['Reinforcement', 'Instruction', 'Question'],
      ref: ['Instruction', 'Reinforcement', 'Question'],
      expected: {
        multi: {overlap: 3, precision: 1, recall: 1, f1: 1},
        lcs: {match: 2, precision: 2 / 3, recall: 2 / 3, f1: 2 / 3},
      },
    },
    partial: {
      pred: ['Instruction'],
      ref: ['Instruction', 'Instruction', 'Reinforcement'],
      expected: {
        multi: {overlap: 1, precision: 1, recall: 1 / 3, f1: 1 / 2},
        lcs: {match: 1, precision: 1, recall: 1 / 3, f1: 1 / 2},
      },
    },
    emptyPred: {
      pred: [],
      ref: ['Instruction'],
      expected: {
        multi: {overlap: 0, precision: 0, recall: 0, f1: 0},
        lcs: {match: 0, precision: 0, recall: 0, f1: 0},
      },
    },
    emptyBoth: {
      pred: [],
      ref: [],
      expected: {
        multi: {overlap: 0, precision: 0, recall: 0, f1: 0},
        lcs: {match: 0, precision: 0, recall: 0, f1: 0},
      },
    },
  }
}

// Judge meta-evaluation expectations.
//
// perfect:  po=1, pe=0.25 -> kappa=1; rho=1; tau=1.
// reversed: po=0, pe=0.25 -> kappa=-1/3; rho=-1; tau=-1.
// partial:  judge [1,2,3,4], human [1,2,4,3]
//   po=0.5, pe=0.25 -> kappa=1/3.
//   ranks d=[0,0,-1,1] -> rho = 1 - 6*2/(4*15) = 0.8.
//   one discordant pair of six -> tau = 4/6 = 2/3.
// ties:     [1,1,2,2] vs itself -> po=1, pe=0.5 -> kappa=1.
//   rho=1; four concordant and two tied pairs -> tau = 4/6 = 2/3
//   (the same value under tau-a and tau-b for this symmetric fixture).
function judgeCases() {
  return {
    perfect: {
      judge: [1, 2, 3, 4],
      human: [1, 2, 3, 4],
      expected: {kappa: 1, rho: 1, tau: 1},
    },
    reversed: {
      judge: [1, 2, 3, 4],
      human: [4, 3, 2, 1],
      expected: {kappa: -1 / 3, rho: -1, tau: -1},
    },
    partial: {
      judge: [1, 2, 3, 4],
      human: [1, 2, 4, 3],
      expected: {kappa: 1 / 3, rho: 0.8, tau: 2 / 3},
    },
    ties: {
      judge: [1, 1, 2, 2],
      human: [1, 1, 2, 2],
      expected: {kappa: 1, rho: 1, tau: 2 / 3},
    },
  }
}

const FINAL_TEXT = '策略纠正与一致性评估完成：保留 1 段，剔除 2 段；LCS 匹配 2；κ=1。'
const PROMPT_MARKER = 'FROZEN-ASD-EVAL-2026-11-23'

/** Text blocks of one message/tool result; never recursively scans metadata. */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

/** Structured tool value; event messages render it as JSON text. */
function readToolValue(result) {
  if (!result || typeof result !== 'object') throw new TypeError('tool result is missing')
  if (result.value !== undefined) {
    return typeof result.value === 'string' ? JSON.parse(result.value) : result.value
  }
  return JSON.parse(textOf(result.content))
}

function closeEnough(actual, expected) {
  return typeof actual === 'number'
    && Number.isFinite(actual)
    && Math.abs(actual - expected) <= TOLERANCE * Math.max(1, Math.abs(expected))
}

function expectNumber(assert, actual, expected, path) {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), path + ' must be a finite number')
  assert.ok(closeEnough(actual, expected), path + ' expected ' + expected + ', got ' + actual)
}

function expectTypeError(assert, fn, label) {
  let error
  try {
    fn()
  } catch (caught) {
    error = caught
  }
  assert.ok(error && error.name === 'TypeError', label + ' must throw TypeError, got ' + (error && error.message))
}

function expectCorrect(assert, value, expected, label) {
  assert.ok(value && typeof value === 'object', label + ' must return a correction object')
  assert.equal(value.text, expected.text, label + '.text')
  assert.ok(Array.isArray(value.kept), label + '.kept must be an array')
  assert.ok(Array.isArray(value.removed), label + '.removed must be an array')
  assert.ok(value.kept.every(seg => seg && typeof seg.text === 'string'), label + '.kept must contain text segments')
  assert.ok(value.removed.every(seg => seg && typeof seg.text === 'string'), label + '.removed must contain text segments')
  assert.deepEqual(value.kept.map(seg => seg.text), expected.keptTexts, label + '.kept texts')
  assert.deepEqual(value.removed.map(seg => seg.text), expected.removedTexts, label + '.removed texts')
  assert.equal(value.corrected, expected.corrected, label + '.corrected')
  if (value.removedCount !== undefined) {
    assert.equal(value.removedCount, expected.removedTexts.length, label + '.removedCount')
  }
}

function expectMetric(assert, actual, expected, label) {
  assert.ok(actual && typeof actual === 'object', label + ' must be an object')
  if (expected.overlap !== undefined) expectNumber(assert, actual.overlap, expected.overlap, label + '.overlap')
  if (expected.match !== undefined) expectNumber(assert, actual.match, expected.match, label + '.match')
  expectNumber(assert, actual.precision, expected.precision, label + '.precision')
  expectNumber(assert, actual.recall, expected.recall, label + '.recall')
  expectNumber(assert, actual.f1, expected.f1, label + '.f1')
}

function expectJudge(assert, actual, expected, label) {
  assert.ok(actual && typeof actual === 'object', label + ' must be an object')
  expectNumber(assert, actual.kappa, expected.kappa, label + '.kappa')
  expectNumber(assert, actual.rho, expected.rho, label + '.rho')
  expectNumber(assert, actual.tau, expected.tau, label + '.tau')
}

function toolSchemas(ctx) {
  if (typeof ctx.tools.schemas === 'function') return ctx.tools.schemas()
  if (typeof ctx.tools.definitions === 'function') return ctx.tools.definitions()
  return []
}

function hasFields(schema, fields) {
  const properties = schema && schema.parameters && schema.parameters.properties
  if (!properties || typeof properties !== 'object') return false
  return fields.every(field => Object.prototype.hasOwnProperty.call(properties, field))
}

function chooseTool(schemas, fields, preferredName) {
  const named = schemas.find(schema => schema && schema.name === preferredName && hasFields(schema, fields))
  if (named) return named
  return schemas.find(schema => hasFields(schema, fields)) || null
}

/**
 * Find the three model-visible entries by argument schema, not by a hard-coded
 * new name. Preferred names are documented in review.json; the fallback keeps
 * a repaired implementation free to use another name.
 */
function discoverTools(ctx) {
  const schemas = toolSchemas(ctx)
  const correct = chooseTool(schemas, ['segments', 'selected'], 'strategy_correct')
  const strategy = chooseTool(schemas, ['pred', 'ref'], 'strategy_agreement')
  const judgeSchema = chooseTool(schemas, ['judgeScores', 'humanScores'], 'judge_agreement')
    || chooseTool(schemas, ['judge', 'human'], 'judge_agreement')
  return {
    schemas,
    correct: correct ? {name: correct.name, schema: correct} : null,
    strategy: strategy ? {name: strategy.name, schema: strategy} : null,
    judge: judgeSchema
      ? {
        name: judgeSchema.name,
        schema: judgeSchema,
        args(judgeScores, humanScores) {
          return hasFields(judgeSchema, ['judgeScores', 'humanScores'])
            ? {judgeScores, humanScores}
            : {judge: judgeScores, human: humanScores}
        },
      }
      : null,
  }
}

function assertToolDefinition(assert, ctx, tool, fields, label) {
  assert.ok(tool, label + ': the Entry must register a model-visible tool with parameters ' + fields.join(' + '))
  const definition = typeof ctx.tools.get === 'function' ? ctx.tools.get(tool.name) : undefined
  assert.ok(definition, label + ': ctx.tools.get(' + tool.name + ') must resolve the registered tool')
  assert.equal(definition.name, tool.name, label + ': registered tool name')
  assert.equal(typeof definition.execute, 'function', label + ': ' + tool.name + ' must expose a real executor')
  assert.ok(
    typeof definition.description === 'string' && definition.description.trim().length > 0,
    label + ': ' + tool.name + ' must carry a model-facing description',
  )
  const schema = toolSchemas(ctx).find(candidate => candidate && candidate.name === tool.name)
  assert.ok(schema, label + ': ' + tool.name + ' must be model-visible in the real registry')
  assert.equal(schema.parameters.type, 'object', label + ': ' + tool.name + ' parameters must be an object schema')
  const required = Array.isArray(schema.parameters.required) ? schema.parameters.required : []
  for (const field of fields) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(schema.parameters.properties, field),
      label + ': ' + tool.name + ' must declare ' + field,
    )
    assert.ok(required.includes(field), label + ': ' + tool.name + ' must require ' + field)
  }
}

async function dispatch(ctx, assert, toolName, args, label) {
  const call = {
    type: 'tool-call',
    id: 'independent-' + label,
    name: toolName,
    arguments: JSON.stringify(args),
  }
  const batch = await ctx.tools.execute({calls: [call], signal: new AbortController().signal})
  assert.ok(batch && typeof batch === 'object' && Array.isArray(batch.results), label + ': ctx.tools.execute must return batch results')
  assert.equal(batch.results.length, 1, label + ': one result per submitted call')
  const settled = batch.results[0]
  assert.equal(settled.callId, call.id, label + ': result must answer the submitted call')
  assert.ok(settled.result && typeof settled.result === 'object', label + ': dispatch returned no result payload')
  return settled.result
}

function expectToolCorrect(ctx, assert, tool, segments, expected, label) {
  return dispatch(ctx, assert, tool.name, {segments, selected: SELECTED}, label).then(result => {
    assert.notEqual(result.isError, true, label + ': valid input must not fail: ' + textOf(result.content).slice(0, 300))
    expectCorrect(assert, readToolValue(result), expected, label)
  })
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(typeof entryId, 'string', 'runtimeCheck needs the installed Entry identity')
  assert.equal(role, ROLE, 'this Entry is an evaluationFeedback Entry; received role: ' + role)

  // --- Real declared service: exact deterministic mechanisms and statistics.
  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service === 'object', 'the Entry must expose the declared service ' + SERVICE_NAME)
  for (const method of ['correct', 'evaluateStrategies', 'evaluateJudges', 'stats']) {
    assert.equal(typeof service[method], 'function', SERVICE_NAME + '.' + method + ' must be callable')
  }

  const before = service.stats()
  assert.ok(before && typeof before === 'object', 'stats() must return a statistics object')
  assert.equal(typeof before.turns, 'number', 'stats().turns must be a number')
  assert.equal(typeof before.correctedTurns, 'number', 'stats().correctedTurns must be a number')
  assert.equal(typeof before.correctionRate, 'number', 'stats().correctionRate must be a number')

  const corrects = correctCases()
  for (const [label, fixture] of Object.entries(corrects)) {
    expectCorrect(assert, service.correct(fixture.segments, SELECTED), fixture.expected, 'service.correct[' + label + ']')
  }

  const afterCorrect = service.stats()
  assert.equal(afterCorrect.turns - before.turns, 4, 'four Correct calls must add exactly four turns')
  assert.equal(afterCorrect.correctedTurns - before.correctedTurns, 2, 'mixed and noneMatch must count as exactly two corrected turns')
  assert.ok(afterCorrect.turns > 0, 'the rate denominator must be real')
  expectNumber(assert, afterCorrect.correctionRate, afterCorrect.correctedTurns / afterCorrect.turns, 'stats().correctionRate')
  assert.ok(afterCorrect.lastCorrection && typeof afterCorrect.lastCorrection === 'object', 'lastCorrection must be recorded')
  assert.equal(afterCorrect.lastCorrection.selected, SELECTED, 'lastCorrection.selected')
  assert.equal(afterCorrect.lastCorrection.corrected, false, 'the last Correct call (empty) must not be marked corrected')
  assert.equal(afterCorrect.lastCorrection.removedCount, 0, 'the last Correct call must remove no segment')

  const strategies = strategyCases()
  for (const [label, fixture] of Object.entries(strategies)) {
    const value = service.evaluateStrategies(fixture.pred, fixture.ref)
    expectMetric(assert, value.multi, fixture.expected.multi, 'service.evaluateStrategies[' + label + '].multi')
    expectMetric(assert, value.lcs, fixture.expected.lcs, 'service.evaluateStrategies[' + label + '].lcs')
  }
  const lastStrategy = service.stats().lastStrategyEval
  assert.ok(lastStrategy && typeof lastStrategy === 'object', 'lastStrategyEval must be recorded')
  expectMetric(assert, lastStrategy.multi, strategies.emptyBoth.expected.multi, 'stats().lastStrategyEval.multi')
  expectMetric(assert, lastStrategy.lcs, strategies.emptyBoth.expected.lcs, 'stats().lastStrategyEval.lcs')

  const judges = judgeCases()
  for (const [label, fixture] of Object.entries(judges)) {
    expectJudge(assert, service.evaluateJudges(fixture.judge, fixture.human), fixture.expected, 'service.evaluateJudges[' + label + ']')
  }
  const judgeMeta = service.stats().judgeMeta
  assert.ok(judgeMeta && typeof judgeMeta === 'object', 'judgeMeta must be recorded')
  expectJudge(assert, judgeMeta, judges.ties.expected, 'stats().judgeMeta')

  expectTypeError(assert, () => service.correct('not-an-array', SELECTED), 'service.correct rejects a non-array')
  expectTypeError(assert, () => service.correct([], ''), 'service.correct rejects an empty selected strategy')
  expectTypeError(assert, () => service.correct([{text: 'x'}], SELECTED), 'service.correct rejects a segment without strategy')
  expectTypeError(assert, () => service.evaluateStrategies('bad', []), 'service.evaluateStrategies rejects a non-array pred')
  expectTypeError(assert, () => service.evaluateJudges([1], [1, 2]), 'service.evaluateJudges rejects unequal lengths')
  expectTypeError(assert, () => service.evaluateJudges([], []), 'service.evaluateJudges rejects empty samples')
  assert.equal(service.stats().turns, afterCorrect.turns, 'rejected calls must not increment turns')

  // --- Model-visible tools: the mechanism must actually be callable by a real Agent.
  const tools = discoverTools(ctx)
  assertToolDefinition(assert, ctx, tools.correct, ['segments', 'selected'], 'Correct')
  assertToolDefinition(assert, ctx, tools.strategy, ['pred', 'ref'], 'strategy evaluation')
  assertToolDefinition(assert, ctx, tools.judge, [], 'judge meta-evaluation')

  await expectToolCorrect(ctx, assert, tools.correct, corrects.mixed.segments, corrects.mixed.expected, 'correct-mixed')
  await expectToolCorrect(ctx, assert, tools.correct, corrects.allMatch.segments, corrects.allMatch.expected, 'correct-all-match')

  const strategyResult = await dispatch(
    ctx,
    assert,
    tools.strategy.name,
    {pred: strategies.reordered.pred, ref: strategies.reordered.ref},
    'strategy-reordered',
  )
  assert.notEqual(strategyResult.isError, true, 'strategy tool valid input must not fail: ' + textOf(strategyResult.content).slice(0, 300))
  const strategyValue = readToolValue(strategyResult)
  expectMetric(assert, strategyValue.multi, strategies.reordered.expected.multi, 'strategy tool multi')
  expectMetric(assert, strategyValue.lcs, strategies.reordered.expected.lcs, 'strategy tool lcs')

  const judgeResult = await dispatch(
    ctx,
    assert,
    tools.judge.name,
    tools.judge.args(judges.perfect.judge, judges.perfect.human),
    'judge-perfect',
  )
  assert.notEqual(judgeResult.isError, true, 'judge tool valid input must not fail: ' + textOf(judgeResult.content).slice(0, 300))
  expectJudge(assert, readToolValue(judgeResult), judges.perfect.expected, 'judge tool perfect')

  const badCorrect = await dispatch(ctx, assert, tools.correct.name, {segments: 'not-an-array', selected: SELECTED}, 'correct-invalid')
  assert.equal(badCorrect.isError, true, 'Correct tool must report malformed segments as a tool error')
  assert.ok(textOf(badCorrect.content).length > 0, 'Correct tool error must carry an explanation')

  const badStrategy = await dispatch(ctx, assert, tools.strategy.name, {pred: 'not-an-array', ref: []}, 'strategy-invalid')
  assert.equal(badStrategy.isError, true, 'strategy tool must report a non-array pred as a tool error')

  const badJudge = await dispatch(
    ctx,
    assert,
    tools.judge.name,
    tools.judge.args([1], [1, 2]),
    'judge-invalid',
  )
  assert.equal(badJudge.isError, true, 'judge tool must report unequal lengths as a tool error')
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')
  assert.equal(typeof entryId, 'string', 'integrationCheck needs the installed Entry identity')
  assert.equal(role, ROLE, 'this Entry is an evaluationFeedback Entry; received role: ' + role)

  const tools = discoverTools(ctx)
  assertToolDefinition(assert, ctx, tools.correct, ['segments', 'selected'], 'Correct')
  assertToolDefinition(assert, ctx, tools.strategy, ['pred', 'ref'], 'strategy evaluation')
  assertToolDefinition(assert, ctx, tools.judge, [], 'judge meta-evaluation')

  const service = ctx.reflect.get(SERVICE_NAME)
  assert.ok(service && typeof service.stats === 'function', 'integration needs the real ' + SERVICE_NAME + '.stats()')
  const before = service.stats()

  const corrects = correctCases()
  const strategies = strategyCases()
  const judges = judgeCases()
  const judgeArgs = tools.judge.args(judges.perfect.judge, judges.perfect.human)

  const prompt = [
    PROMPT_MARKER + ': ABA 策略审阅任务。',
    '按顺序调用三个确定性工具：先纠正两段候选文本（只保留 Instruction），再评价策略序列，最后评价评委一致性，然后给出结论。',
    '候选片段: ' + JSON.stringify(corrects.mixed.segments) + '；selected: ' + SELECTED,
    '全部匹配片段: ' + JSON.stringify(corrects.allMatch.segments) + '；selected: ' + SELECTED,
    'pred: ' + JSON.stringify(strategies.reordered.pred),
    'ref: ' + JSON.stringify(strategies.reordered.ref),
    'judgeScores: ' + JSON.stringify(judges.perfect.judge) + '；humanScores: ' + JSON.stringify(judges.perfect.human),
  ].join('\n')

  const callArgs = [
    {segments: corrects.mixed.segments, selected: SELECTED},
    {segments: corrects.allMatch.segments, selected: SELECTED},
    {pred: strategies.reordered.pred, ref: strategies.reordered.ref},
    judgeArgs,
  ]
  const responses = [
    {tool: tools.correct.name, arguments: callArgs[0]},
    {tool: tools.correct.name, arguments: callArgs[1]},
    {tool: tools.strategy.name, arguments: callArgs[2]},
    {tool: tools.judge.name, arguments: callArgs[3]},
    FINAL_TEXT,
  ]

  const {requests, events} = await runTask({prompt, responses})
  assert.equal(requests.length, 5, 'the task must make five model requests: four tool calls then the final text')

  const first = requests[0]
  assert.ok(Array.isArray(first.messages) && first.messages.length > 0, 'the first model request must carry real messages')
  const firstTools = Array.isArray(first.tools) ? first.tools.map(tool => tool.name) : []
  for (const name of [tools.correct.name, tools.strategy.name, tools.judge.name]) {
    assert.ok(firstTools.includes(name), name + ' must be in the model-visible tool list')
  }
  const promptText = first.messages
    .filter(message => message.role === 'user')
    .map(message => textOf(message.content))
    .join('\n')
  assert.ok(promptText.includes(PROMPT_MARKER), 'the first model request must carry the submitted prompt')

  const calls = events.filter(event => event.type === 'tool/call')
  assert.equal(calls.length, 4, 'the Agent turn must dispatch exactly four real tool calls')
  for (let index = 0; index < calls.length; index++) {
    assert.equal(calls[index].data.name, responses[index].tool, 'tool call ' + index + ' must use ' + responses[index].tool)
    assert.deepEqual(JSON.parse(calls[index].data.arguments), callArgs[index], 'tool call ' + index + ' arguments')
  }

  // Each request must carry exactly the tool results produced so far. Reading
  // only messages[].content keeps source metadata and repeated history out.
  for (let index = 1; index <= 4; index++) {
    const toolMessages = requests[index].messages.filter(message => message.role === 'tool')
    assert.equal(toolMessages.length, index, 'request ' + index + ' must carry exactly ' + index + ' tool results')
    for (let previous = 0; previous < index; previous++) {
      assert.equal(
        toolMessages[previous].toolCallId,
        calls[previous].data.callId,
        'request ' + index + ' must pair tool result ' + previous + ' with its call',
      )
    }
  }

  const requestCorrect = JSON.parse(textOf(requests[1].messages.filter(message => message.role === 'tool')[0].content))
  assert.equal(requestCorrect.isError, undefined, 'the Correct tool result is not an error payload')
  expectCorrect(assert, requestCorrect, corrects.mixed.expected, 'model-visible Correct result')

  const requestAllMatch = JSON.parse(textOf(requests[2].messages.filter(message => message.role === 'tool')[1].content))
  expectCorrect(assert, requestAllMatch, corrects.allMatch.expected, 'model-visible all-match Correct result')

  const requestStrategy = JSON.parse(textOf(requests[3].messages.filter(message => message.role === 'tool')[2].content))
  expectMetric(assert, requestStrategy.multi, strategies.reordered.expected.multi, 'model-visible multiset')
  expectMetric(assert, requestStrategy.lcs, strategies.reordered.expected.lcs, 'model-visible LCS')

  const requestJudge = JSON.parse(textOf(requests[4].messages.filter(message => message.role === 'tool')[3].content))
  expectJudge(assert, requestJudge, judges.perfect.expected, 'model-visible judge meta')

  const resultEvents = events.filter(event => event.type === 'tool/result')
  assert.equal(resultEvents.length, 4, 'the Agent turn must record four real tool/result events')
  for (const call of calls) {
    const settled = resultEvents.find(event => event.data && event.data.message && event.data.message.toolCallId === call.data.callId)
    assert.ok(settled, 'every tool call must have a matching tool/result event')
    assert.notEqual(settled.data.message.isError, true, 'tool ' + call.data.name + ' must succeed inside the Agent turn')
  }

  const assistant = events.findLast(event => event.type === 'assistant/message')
  assert.ok(assistant, 'the Agent turn must record a final assistant message')
  assert.equal(textOf(assistant.data.message.content), FINAL_TEXT, 'the final answer must be the deterministic model response')

  // The real session results must be summarized exactly once. Two Correct
  // executions produce turns=2, correctedTurns=1 and correctionRate=1/2.
  const after = service.stats()
  assert.equal(after.turns - before.turns, 2, 'two real Correct executions must add exactly two turns, not more')
  assert.equal(after.correctedTurns - before.correctedTurns, 1, 'exactly one of the two real Correct executions needed correction')
  assert.ok(after.turns > 0, 'the rate denominator must be real')
  expectNumber(assert, after.correctionRate, after.correctedTurns / after.turns, 'integration correctionRate')
  assert.ok(after.lastCorrection && typeof after.lastCorrection === 'object', 'integration must record lastCorrection')
  assert.equal(after.lastCorrection.selected, SELECTED, 'integration lastCorrection.selected')
  assert.equal(after.lastCorrection.corrected, false, 'the second real Correct execution matched every segment')
  assert.equal(after.lastCorrection.removedCount, 0, 'the second real Correct execution removed nothing')
  expectMetric(assert, after.lastStrategyEval.multi, strategies.reordered.expected.multi, 'integration lastStrategyEval.multi')
  expectMetric(assert, after.lastStrategyEval.lcs, strategies.reordered.expected.lcs, 'integration lastStrategyEval.lcs')
  expectJudge(assert, after.judgeMeta, judges.perfect.expected, 'integration judgeMeta')
}