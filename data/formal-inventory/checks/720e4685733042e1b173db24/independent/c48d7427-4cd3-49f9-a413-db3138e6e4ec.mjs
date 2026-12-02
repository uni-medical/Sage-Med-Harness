// LOCKED: false
// Independent admission check for the CARE evidence-context plugin
// (data/user-inventory/plugins/613de0466aa403b467787071/...).
//
// Mechanism under test (CARE, ICLR 2026, Sec. 3.2/3.3): a contextMemory plugin
// converts ROI-mask probability maps into injectable evidence context before
// VQA:
//   - per-mask confidence C = 1 - Entropy(Mp) / log(2) (per-pixel binary entropy
//     in nats, normalised by log 2), reported as a percentage;
//   - masks with C < tauC are dropped (declared default tauC = 0.70);
//   - kept masks are rendered for the requested view: zoom_in crop box (needs
//     width/height), binary mask, or all-ones global mask;
//   - the retained clues are appended after the original image: an extra-image
//     descriptor list plus the metadata line
//     `<image> (instance: {NAME}, confidence: {CONFIDENCE}%)`;
//   - no mask above tauC falls back to the ROI-free global view;
//   - the plugin registers a plugin-prefixed system-prompt section whose text is
//     the current evidence context, so a prepared update shows up immediately in
//     the real assembly result;
//   - request validation is strict (probabilities in [0,1], valid view type,
//     integer dimensions for zoom_in).
//
// Both phases drive the real host context provided by the DSH probe. runtimeCheck
// uses `ctx.systemPrompt.assemble` and the service the plugin registers through
// `ctx.provide`; integrationCheck additionally runs real Agent turns with the
// host `runTask` helper and a deterministic adapter, then inspects only the text
// blocks the model actually received. Expected numbers are computed by hand from
// the paper formula, not copied from the plugin's own tests.

const SERVICE = 'careEvidenceContext'
const SECTION_PATTERN = /care[-_]evidence[-_]context/i
// C([0.99,0.99,0.99,0.99]) = 1 - H(0.99)/ln2 = 0.9192068641040888 -> 91.92%
const CONFIDENCE_099 = 0.9192068641040888
// C([0.95,0.95]) = 1 - H(0.95)/ln2 = 0.7136030428840436 -> 71.36%
const CONFIDENCE_095 = 0.7136030428840436
// C([0.94,0.94]) = 1 - H(0.94)/ln2 = 0.6725550808455236 -> 67.26%
const CONFIDENCE_094 = 0.6725550808455236
const EPSILON = 1e-9

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

function textOfRequest(request) {
  const messages = Array.isArray(request?.messages) ? request.messages : []
  return messages.map(message => textOfContent(message?.content)).join('\n\n')
}

function occurrences(text, needle) {
  let count = 0
  let from = 0
  while (needle.length > 0) {
    const at = text.indexOf(needle, from)
    if (at === -1) break
    count += 1
    from = at + needle.length
  }
  return count
}

function evidenceSection(assembly, assert, label) {
  const sections = Array.isArray(assembly?.sections) ? assembly.sections : []
  const matches = sections.filter(section => SECTION_PATTERN.test(String(section?.name ?? '')))
  assert.equal(matches.length, 1, label + ': exactly one plugin-prefixed evidence section must be assembled, got ' + JSON.stringify(sections.map(section => section?.name)))
  const section = matches[0]
  assert.equal(typeof section.text, 'string', label + ': the evidence section must render string text')
  return section
}

function near(assert, actual, expected, label) {
  assert.equal(typeof actual, 'number', label + ': confidence must be a number')
  assert.ok(Math.abs(actual - expected) < EPSILON, label + ': confidence ' + actual + ' must equal ' + expected)
}

async function sectionText(ctx, assert, label) {
  return evidenceSection(await ctx.systemPrompt.assemble({}), assert, label).text
}

export async function runtimeCheck(ctx, assert, {entryId, role}) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck needs the real DSH context, not a stub')
  assert.equal(role, 'contextMemory', 'this entry must be admitted in the contextMemory role')
  assert.equal(typeof entryId, 'string', 'the probe must pass the real entry id')
  assert.ok(entryId.length > 0, 'the probe must pass a non-empty entry id')
  assert.equal(typeof ctx.systemPrompt?.assemble, 'function', 'the host must expose a real systemPrompt service')
  assert.equal(typeof ctx.reflect?.get, 'function', 'the host must expose the real reflection layer')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service === 'object', 'the plugin must register its "' + SERVICE + '" service through the host context')
  assert.equal(typeof service.prepare, 'function', SERVICE + '.prepare must be callable through the registered host service')

  // ---------------------------------------------------------------------------
  // 1. Section wiring: the installed plugin contributes exactly one prefixed
  // section, and its text is the current evidence context (empty -> fallback).
  // ---------------------------------------------------------------------------
  const empty = service.prepare({masks: [], viewType: 'global'})
  assert.equal(empty.viewType, 'global', 'an empty mask list must resolve to the global view')
  assert.equal(empty.metadataLines.length, 0, 'no metadata line may be emitted without retained masks')
  assert.equal(empty.imageDescriptors.length, 1, 'the global view must add exactly one extra image descriptor')
  const emptyText = await sectionText(ctx, assert, 'empty preparation')
  assert.equal(emptyText, empty.promptText, 'assembly must render exactly the prepared evidence context')
  assert.ok(/no mask passed|global/i.test(emptyText), 'the empty preparation must describe the ROI-free/global context')

  // ---------------------------------------------------------------------------
  // 2. Confidence + threshold + drop + mask rendering + metadata, on a real
  // assembled section. [0.99]*4 -> 91.92%; [0.9]*4 -> 53.10% (< 0.70).
  // ---------------------------------------------------------------------------
  const mixed = service.prepare({
    masks: [
      {name: 'left lung', probabilities: [0.99, 0.99, 0.99, 0.99]},
      {name: 'artifact', probabilities: [0.9, 0.9, 0.9, 0.9]},
    ],
    viewType: 'mask',
  })
  assert.deepEqual(mixed.kept.map(record => record.name), ['left lung'], 'only the mask above tauC may be retained')
  assert.deepEqual(mixed.dropped.map(record => record.name), ['artifact'], 'the mask below tauC must be dropped')
  near(assert, mixed.kept[0].confidence, CONFIDENCE_099, 'confidence of [0.99]*4')
  near(assert, mixed.dropped[0].confidence, 0.5310044064107189, 'confidence of [0.9]*4')
  assert.equal(mixed.metadataLines.length, 1, 'exactly one metadata line per retained mask')
  assert.equal(mixed.metadataLines[0], '<image> (instance: left lung, confidence: 91.92%)', 'metadata must carry the declared confidence percentage')
  assert.equal(mixed.imageDescriptors.length, 1, 'mask view must add one extra image per retained mask')
  assert.ok(mixed.imageDescriptors[0].includes('1111'), 'mask view must render the retained mask as binary 1/1/1/1, got ' + mixed.imageDescriptors[0])

  const mixedText = await sectionText(ctx, assert, 'mixed preparation')
  assert.notEqual(mixedText, emptyText, 'a prepared clue must change the assembled context text')
  assert.match(mixedText, /Selected clue type: mask/, 'the assembled context must name the requested clue type')
  assert.equal(occurrences(mixedText, '(instance:'), 1, 'the assembled context must contain exactly one instance line for the single retained mask')
  assert.equal(occurrences(mixedText, 'instance: left lung'), 1, 'the retained mask name must appear exactly once in one assembled body')
  assert.ok(!mixedText.includes('instance: artifact'), 'the dropped mask must not leak into the assembled context')
  assert.equal(occurrences(mixedText, '91.92%'), 1, 'the retained confidence must appear exactly once in one assembled body')

  // ---------------------------------------------------------------------------
  // 3. Declared default threshold (0.70) brackets 71.36% / 67.26% without an
  // explicit override: 67.26% drops, 71.36% is retained.
  // ---------------------------------------------------------------------------
  const nearBoundaryKeep = service.prepare({
    masks: [{name: 'kept by default', probabilities: [0.95, 0.95]}],
    viewType: 'mask',
  })
  assert.deepEqual(nearBoundaryKeep.kept.map(record => record.name), ['kept by default'], 'the declared default tauC must retain a 71.36% mask')
  near(assert, nearBoundaryKeep.kept[0].confidence, CONFIDENCE_095, 'confidence of [0.95,0.95]')
  const nearBoundaryDrop = service.prepare({
    masks: [{name: 'dropped by default', probabilities: [0.94, 0.94]}],
    viewType: 'mask',
  })
  assert.deepEqual(nearBoundaryDrop.dropped.map(record => record.name), ['dropped by default'], 'the declared default tauC must drop a 67.26% mask')
  near(assert, nearBoundaryDrop.dropped[0].confidence, CONFIDENCE_094, 'confidence of [0.94,0.94]')

  // ---------------------------------------------------------------------------
  // 4. An explicit threshold overrides the default in both directions.
  // ---------------------------------------------------------------------------
  const strict = service.prepare({
    masks: [{name: 'left lung', probabilities: [0.99, 0.99, 0.99, 0.99]}],
    viewType: 'mask',
    confidenceThreshold: 0.95,
  })
  assert.equal(strict.kept.length, 0, 'a 91.92% mask must drop at tauC = 0.95')
  assert.equal(strict.fallback, true, 'dropping every mask must report the fallback')
  assert.equal(strict.viewType, 'global', 'dropping every mask must fall back to the global view')
  assert.equal(strict.metadataLines.length, 0, 'a fallback must not emit mask metadata lines')
  const strictText = await sectionText(ctx, assert, 'strict threshold')
  assert.match(strictText, /Selected clue type: global/, 'the fallback must switch the clue type to global')
  assert.match(strictText, /falling back to ROI-free global context/i, 'the fallback must state that no mask was usable')
  assert.equal(occurrences(strictText, '(instance:'), 0, 'the fallback must not expose a dropped instance')

  const lenient = service.prepare({
    masks: [{name: 'gray zone', probabilities: [0.94, 0.94]}],
    viewType: 'mask',
    confidenceThreshold: 0.6,
  })
  assert.deepEqual(lenient.kept.map(record => record.name), ['gray zone'], 'a 67.26% mask must be retained at tauC = 0.6')
  const lenientText = await sectionText(ctx, assert, 'lenient threshold')
  assert.equal(occurrences(lenientText, '<image> (instance: gray zone, confidence: 67.26%)'), 1, 'the retained gray-zone metadata must be assembled')

  // ---------------------------------------------------------------------------
  // 5. Fallback from a non-global request, global view is not requested here.
  // ---------------------------------------------------------------------------
  const fallback = service.prepare({
    masks: [{name: 'noise', probabilities: [0.5, 0.5]}],
    viewType: 'zoom_in',
    width: 2,
    height: 1,
  })
  assert.equal(fallback.fallback, true, 'the 0% mask must trigger the fallback')
  assert.equal(fallback.viewType, 'global', 'the fallback must be ROI-free even when zoom_in was requested')
  assert.equal(fallback.imageDescriptors.length, 1, 'the fallback must add the all-ones global image')
  assert.ok(/global|all.?ones/i.test(fallback.imageDescriptors[0]), 'the fallback descriptor must be the global mask, got ' + fallback.imageDescriptors[0])
  const fallbackText = await sectionText(ctx, assert, 'fallback')
  assert.equal(fallbackText, fallback.promptText, 'assembly must render the fallback context')
  assert.equal(occurrences(fallbackText, '(instance:'), 0, 'the fallback must not expose the 0% mask')

  // ---------------------------------------------------------------------------
  // 6. zoom_in crop box: binary 4x2 mask with one active pixel at (3,1).
  // ---------------------------------------------------------------------------
  const zoom = service.prepare({
    masks: [{name: 'lesion', probabilities: [0, 0, 0, 0, 0, 0, 0, 1]}],
    viewType: 'zoom_in',
    width: 4,
    height: 2,
  })
  assert.equal(zoom.viewType, 'zoom_in', 'a retained mask must keep the requested zoom_in view')
  assert.equal(zoom.kept.length, 1, 'the binary mask must be retained with 100% confidence')
  assert.equal(zoom.kept[0].confidence, 1, 'a hard 0/1 mask must yield exactly 100% confidence')
  assert.equal(zoom.imageDescriptors.length, 1, 'zoom_in must add one crop descriptor per retained mask')
  assert.match(zoom.imageDescriptors[0], /3\D{1,8}1\D{1,8}1\D{1,8}1/, 'the crop box for pixel (3,1) must be x=3,y=1,w=1,h=1, got ' + zoom.imageDescriptors[0])
  const zoomText = await sectionText(ctx, assert, 'zoom_in')
  assert.equal(zoomText, zoom.promptText, 'assembly must render the zoom_in context')
  assert.equal(occurrences(zoomText, '<image> (instance: lesion, confidence: 100.00%)'), 1, 'the zoom_in metadata must be assembled')

  // ---------------------------------------------------------------------------
  // 7. Rejected inputs: bad probabilities, bad view, missing dimensions, bad
  // threshold, malformed mask entry.
  // ---------------------------------------------------------------------------
  assert.throws(() => service.prepare({masks: [{name: 'bad', probabilities: [1.5]}], viewType: 'mask'}), RangeError, 'a probability above 1 must be rejected')
  assert.throws(() => service.prepare({masks: [{name: 'bad', probabilities: [-0.1]}], viewType: 'mask'}), RangeError, 'a negative probability must be rejected')
  assert.throws(() => service.prepare({masks: [{name: 'bad', probabilities: [0.5]}], viewType: 'overlay'}), RangeError, 'an unknown view type must be rejected')
  assert.throws(() => service.prepare({masks: [{name: 'lesion', probabilities: [1, 0, 0, 0]}], viewType: 'zoom_in'}), RangeError, 'zoom_in without integer dimensions must be rejected')
  assert.throws(() => service.prepare({masks: [{name: 'lesion', probabilities: [1, 0, 0, 0]}], viewType: 'zoom_in', width: 2.5, height: 2}), RangeError, 'non-integer zoom_in dimensions must be rejected')
  assert.throws(() => service.prepare({masks: [{name: 'ok', probabilities: [0.5]}], viewType: 'mask', confidenceThreshold: 1.5}), RangeError, 'a threshold outside [0,1] must be rejected')
  assert.throws(() => service.prepare({masks: [{name: '', probabilities: [0.5]}], viewType: 'mask'}), TypeError, 'a mask without a non-empty name must be rejected')

  return {verified: ['section wiring', 'confidence', 'threshold', 'fallback', 'mask view', 'zoom_in box', 'metadata', 'input validation']}
}

export async function integrationCheck(ctx, assert, {entryId, role, runTask}) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck needs the real DSH context, not a stub')
  assert.equal(role, 'contextMemory', 'this entry must be admitted in the contextMemory role')
  assert.equal(typeof entryId, 'string', 'the probe must pass the real entry id')
  assert.equal(typeof runTask, 'function', 'integrationCheck needs the host runTask helper')

  const service = ctx.reflect.get(SERVICE)
  assert.ok(service && typeof service.prepare === 'function', 'the plugin must register a callable "' + SERVICE + '" service in the real Profile')
  const prepared = {}

  const ready = await runTask({
    prompt: '结合区域证据回答：左肺是否存在局灶性密度增高？',
    responses: ['左肺可见局灶性密度增高，提示浸润。'],
    before(agent) {
      const scoped = agent?.ctx?.reflect?.get?.(SERVICE) ?? ctx.reflect.get(SERVICE)
      assert.ok(scoped && typeof scoped.prepare === 'function', 'the Agent scope must reach the installed evidence service')
      prepared.kept = scoped.prepare({
        masks: [
          {name: 'left lung', probabilities: [0.99, 0.99, 0.99, 0.99]},
          {name: 'artifact', probabilities: [0.9, 0.9, 0.9, 0.9]},
        ],
        viewType: 'mask',
      })
      assert.equal(prepared.kept.kept.length, 1, 'the integration fixture must retain exactly one mask')
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 1, 'the integration task must make exactly the declared model request sequence (one text response)')
      const text = textOfRequest(requests[0])
      assert.ok(text.length > 0, 'the first model request must carry model-visible text')
      assert.ok(requests[0].messages.some(message => message.role === 'system'), 'the model request must carry the rendered system context')
      assert.equal(occurrences(text, '结合区域证据回答'), 1, 'the user prompt must reach the model exactly once')
      assert.match(text, /Selected clue type: mask/, 'the prepared clue type must reach the model context')
      assert.equal(occurrences(text, '<image> (instance: left lung, confidence: 91.92%)'), 1, 'the retained evidence must reach the model as exactly one metadata line')
      assert.equal(occurrences(text, '(instance:'), 1, 'the dropped mask must not reach the model context')
      assert.ok(!text.includes('artifact'), 'the dropped mask name must not be model-visible')
      const assistant = events.findLast(event => event.type === 'assistant/message')
      assert.ok(assistant, 'the real Agent turn must record the final assistant message')
      assert.equal(textOfContent(assistant.data.message.content), '左肺可见局灶性密度增高，提示浸润。', 'the final answer must be the deterministic model response')
      const end = events.findLast(event => event.type === 'turn/end')
      assert.equal(end?.data?.reason?.kind, 'completed', 'the real Agent turn must complete')
    },
  })

  // The same prepared state must still be what the host assembles, and a new
  // preparation must replace it (no stale clue from the previous turn).
  const textAfter = evidenceSection(await ctx.systemPrompt.assemble({}), assert, 'after first task').text
  assert.equal(textAfter, prepared.kept.promptText, 'the assembled context must still render the prepared evidence after the turn')

  const fallbackTask = await runTask({
    prompt: '这张影像的成像模态是什么？',
    responses: ['胸部 CT。'],
    before(agent) {
      const scoped = agent?.ctx?.reflect?.get?.(SERVICE) ?? ctx.reflect.get(SERVICE)
      prepared.fallback = scoped.prepare({masks: [{name: 'left lung', probabilities: [0.5, 0.5]}], viewType: 'zoom_in', width: 2, height: 1})
      assert.equal(prepared.fallback.fallback, true, 'the fallback fixture must drop every mask')
    },
    after(agent, {requests, events}) {
      assert.equal(requests.length, 1, 'the fallback task must make exactly the declared model request sequence (one text response)')
      const text = textOfRequest(requests[0])
      assert.match(text, /Selected clue type: global/, 'the fallback must reach the model as the global clue type')
      assert.match(text, /falling back to ROI-free global context/i, 'the model must see that no region clue was usable')
      assert.equal(occurrences(text, '(instance:'), 0, 'a new preparation must not leak the previous evidence into the next turn')
      assert.ok(!text.includes('left lung'), 'the previous mask name must not survive a new preparation')
      assert.equal(occurrences(text, '这张影像的成像模态是什么'), 1, 'the user prompt must reach the model exactly once')
      const assistant = events.findLast(event => event.type === 'assistant/message')
      assert.equal(textOfContent(assistant?.data?.message?.content), '胸部 CT。', 'the fallback turn must end with the deterministic response')
      const end = events.findLast(event => event.type === 'turn/end')
      assert.equal(end?.data?.reason?.kind, 'completed', 'the fallback turn must complete')
    },
  })

  const fallbackText = evidenceSection(await ctx.systemPrompt.assemble({}), assert, 'after second task').text
  assert.equal(fallbackText, prepared.fallback.promptText, 'the latest preparation must be the assembled context')
  assert.equal(occurrences(fallbackText, '(instance:'), 0, 'the latest fallback must remain mask-free')

  assert.ok(ready && fallbackTask, 'both real Agent tasks must return their requests and events')
  return {verified: ['model-visible evidence line', 'drop does not leak', 'fallback reaches a new turn', 'state replacement']}
}