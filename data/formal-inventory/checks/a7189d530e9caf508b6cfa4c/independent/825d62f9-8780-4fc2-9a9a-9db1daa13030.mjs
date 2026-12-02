// LOCKED: false
/**
 * Independent acceptance check for the context/memory plugin.
 *
 * The important correction over the previous check is the lineage-line
 * semantics: `[id]` is the record header, while `parents=id` is a reference
 * from a child record. An ancestor therefore legitimately occurs twice in the
 * whole block (once as its own header, once in its child's parents field).
 * Duplicate-record detection must count headers only; parent references are
 * checked separately.
 *
 * Calibration (`calibrateFitness`) is a pure helper in this Entry. The public
 * store service does not expose it, so the runtime branch below exercises it
 * only when a `calibrate` function is present. The a/b contract is otherwise
 * covered by the installation self-tests and by the independently calculated
 * fixture precheck recorded in review.json; no fake service is invented here.
 */
import { randomUUID } from 'node:crypto'

const SERVICE_NAME = 'hypoevolveLineageStore'
const CONTEXT_NAME = 'hypoevolveLineagePopulation'
const RECORD_RE = /^- \[([^\]]+)\] gen=(\d+) op=(\S+) fit=(\S+) parents=(\S*) :: (.*)$/
const HEADER_COUNT_RE = /Hypothesis lineage memory \((\d+) records\):/

function parseRecord (line) {
  const match = RECORD_RE.exec(line)
  if (!match) return null
  return {
    id: match[1],
    generation: Number(match[2]),
    operator: match[3],
    fitness: match[4],
    parents: match[5] === 'none' ? [] : match[5].split(','),
    title: match[6]
  }
}

function extractBlock (text) {
  if (typeof text !== 'string') return null
  const at = text.lastIndexOf('Hypothesis lineage memory')
  if (at < 0) return null
  const lines = text.slice(at).split('\n')
  const header = lines[0]
  const body = []
  for (let index = 1; index < lines.length; index++) {
    if (RECORD_RE.test(lines[index])) body.push(lines[index])
    else break
  }
  return {
    header,
    body,
    records: body.map(parseRecord).filter(Boolean),
    raw: [header, ...body].join('\n')
  }
}

function headerCount (block) {
  if (!block) return -1
  const match = HEADER_COUNT_RE.exec(block.header)
  return match ? Number(match[1]) : 0
}

function headerOccurrences (block, id) {
  return block.records.filter((record) => record.id === id).length
}

function parentRefs (block, id) {
  return block.records.reduce(
    (count, record) => count + record.parents.filter((parent) => parent === id).length,
    0
  )
}

function idOccurrences (block, id) {
  return headerOccurrences(block, id) + parentRefs(block, id)
}

function rawIdOccurrences (block, id) {
  return block.raw.split(id).length - 1
}

function messageTexts (request) {
  const out = []
  for (const message of request?.messages ?? []) {
    const content = message?.content
    if (typeof content === 'string') {
      out.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'text' && typeof block.text === 'string') out.push(block.text)
      }
    } else if (content && typeof content === 'object' && content.type === 'text' && typeof content.text === 'string') {
      out.push(content.text)
    }
  }
  return out
}

function latestBlock (request) {
  let found = null
  for (const text of messageTexts(request)) {
    const block = extractBlock(text)
    if (block) found = block
  }
  return found
}

function requireService (ctx, assert) {
  let service
  try {
    service = ctx.reflect.get(SERVICE_NAME)
  } catch (error) {
    assert.fail(`ctx.reflect.get('${SERVICE_NAME}') 必须成功: ${error?.message ?? error}`)
  }
  assert.ok(service && typeof service === 'object', `上下文必须注册 ${SERVICE_NAME} 服务`)
  for (const method of ['add', 'get', 'all', 'byGeneration', 'lineage', 'size', 'top', 'summarize']) {
    assert.equal(typeof service[method], 'function', `${SERVICE_NAME}.${method} 必须可调用`)
  }
  return service
}

async function assembly (ctx, assert) {
  const value = await ctx.systemPrompt.assemble({})
  assert.ok(value && typeof value === 'object', 'systemPrompt.assemble({}) 必须返回对象')
  assert.ok(Array.isArray(value.contexts), 'systemPrompt.assemble({}) 必须返回 contexts 数组')
  const found = value.contexts.filter((context) => context && context.name === CONTEXT_NAME)
  assert.equal(found.length, 1, `contexts 中必须恰好注册一个 ${CONTEXT_NAME}`)
  assert.equal(typeof found[0].text, 'string', `${CONTEXT_NAME}.text 必须是字符串`)
  return found[0].text
}

export async function runtimeCheck (ctx, assert, { role } = {}) {
  assert.equal(role, 'contextMemory', 'Entry role 必须是 contextMemory')

  const service = requireService(ctx, assert)
  const tag = `lin-${randomUUID().slice(0, 8)}`
  const aId = `${tag}-a`
  const bId = `${tag}-b`
  const cId = `${tag}-c`
  const dId = `${tag}-d`
  const notAddedId = `${tag}-not-added`

  // 1. Empty population is rendered as such.
  const emptyText = await assembly(ctx, assert)
  assert.equal(service.size(), 0, '独立 Profile 必须从空谱系开始')
  assert.match(emptyText, /Hypothesis lineage memory: empty population\./, '空谱系必须有明确占位文本')
  const emptyBlock = extractBlock(emptyText)
  assert.ok(emptyBlock, '空谱系也必须产生可定位的上下文块')
  assert.equal(headerCount(emptyBlock), 0, '空谱系 header 记录数必须是 0')
  assert.equal(emptyBlock.records.length, 0, '空谱系不得有记录行')

  // 2. Record creation, validation and immutable snapshot.
  const sharedText = {
    title: 'Shared mechanism',
    summary: '同一段结构化文本',
    hypothesis: '同一假设',
    rationale: '同一理由'
  }
  const aInput = {
    id: aId,
    text: { ...sharedText },
    parents: [],
    operator: 'initial',
    generation: 0,
    fitness: 12
  }
  const aReturned = service.add(aInput)
  assert.ok(aReturned && typeof aReturned === 'object', 'service.add 必须返回记录对象')
  const a = service.get(aId)
  assert.ok(a, 'service.get 必须返回已加入记录')
  aInput.text.title = 'MUTATED'
  aInput.text.summary = 'MUTATED'
  aInput.parents.push('ghost')
  aInput.operator = 'bogus'
  aInput.generation = 99
  aInput.fitness = 999
  assert.equal(a.text.title, 'Shared mechanism', 'add 必须快照 title，不能引用调用者对象')
  assert.equal(a.text.summary, '同一段结构化文本', 'add 必须快照 summary')
  assert.equal(a.text.hypothesis, '同一假设', 'add 必须快照 hypothesis')
  assert.equal(a.text.rationale, '同一理由', 'add 必须快照 rationale')
  assert.deepEqual(a.parents, [], 'add 必须快照 parents 数组')
  assert.equal(a.operator, 'initial', 'add 后调用者改 operator 不得污染记录')
  assert.equal(a.generation, 0, 'add 后调用者改 generation 不得污染记录')
  assert.equal(a.fitness, 12, 'add 后调用者改 fitness 不得污染记录')
  assert.ok(Object.isFrozen(a), '存储记录必须冻结')
  assert.ok(Object.isFrozen(a.text), '结构化文本必须冻结')
  assert.ok(Object.isFrozen(a.parents), 'parents 必须冻结')
  assert.throws(() => { a.text.title = 'x' }, TypeError, '冻结记录文本不得被原地修改')
  assert.throws(() => { a.parents.push('x') }, TypeError, '冻结 parents 不得被原地修改')

  // 3. Invalid inputs are rejected before insertion.
  assert.throws(() => service.add({}), /id required/, '缺 id 必须拒绝')
  assert.throws(() => service.add({ id: aId }), /duplicate record id/, '重复 id 必须拒绝')
  assert.throws(() => service.add({ id: `${tag}-bad-op`, operator: 'bogus' }), /unknown operator/, '未知算子必须拒绝')
  assert.throws(() => service.add({ id: `${tag}-bad-gen`, generation: -1 }), /non-negative/, '负代际必须拒绝')
  assert.throws(() => service.add({ id: `${tag}-bad-text`, text: { title: 7 } }), /text\.title must be a string/, '非字符串 title 必须拒绝')
  assert.throws(() => service.add({ id: `${tag}-bad-fit`, fitness: Number.NaN }), /finite number/, 'NaN 适应度必须拒绝')
  assert.throws(() => service.add({ id: `${tag}-bad-parents`, parents: 'nope' }), /parents must be an array/, '非数组 parents 必须拒绝')
  assert.throws(() => service.add({ id: `${tag}-bad-parent`, parents: [''] }), /parent id must be a non-empty string/, '空 parent id 必须拒绝')
  assert.equal(service.size(), 1, '非法输入不得写入谱系')

  // 4. Same text, different id: both records stay distinct.
  service.add({
    id: bId,
    text: { ...sharedText },
    parents: [aId],
    operator: 'crossover:combination',
    generation: 1,
    fitness: 24
  })
  const b = service.get(bId)
  assert.ok(b, '同文不同 id 的第二条记录必须存在')
  assert.equal(b.text.title, a.text.title, '同文不同 id 必须允许 title 相同')
  assert.equal(b.text.summary, a.text.summary, '同文不同 id 必须允许 summary 相同')
  assert.notEqual(b.id, a.id, '同文不同 id 必须是不同记录')
  assert.deepEqual(b.parents, [aId], 'b 的父代必须是 a')
  assert.equal(b.operator, 'crossover:combination', 'b 的算子必须保留')
  assert.equal(b.generation, 1, 'b 的代际必须保留')
  assert.equal(b.fitness, 24, 'b 的适应度必须保留')
  assert.equal(service.size(), 2, '同文不同 id 必须计入两条记录')
  assert.deepEqual(service.all().map((record) => record.id).sort(), [aId, bId].sort())

  // 5. Child, crossover and unscored carried-forward record.
  service.add({
    id: cId,
    text: { title: 'Child mechanism', summary: 'c', hypothesis: 'c', rationale: 'c' },
    parents: [bId],
    operator: 'mutation:out-of-box',
    generation: 2,
    fitness: 41
  })
  const c = service.get(cId)
  assert.ok(c, '子代记录必须存在')
  assert.deepEqual(c.parents, [bId], 'c 的父代必须是 b')
  assert.equal(c.operator, 'mutation:out-of-box', 'c 的算子必须保留')
  assert.equal(c.generation, 2, 'c 的代际必须保留')
  assert.equal(c.fitness, 41, 'c 的适应度必须保留')
  service.add({
    id: dId,
    text: { title: 'Carried copy', summary: 'd', hypothesis: 'd', rationale: 'd' },
    parents: [cId],
    operator: 'carried-forward',
    generation: 3
  })
  const d = service.get(dId)
  assert.ok(d, 'carried-forward 记录必须存在')
  assert.equal(d.fitness, null, '未评分记录 fitness 必须是 null')
  assert.equal(d.operator, 'carried-forward', 'carried-forward 算子必须保留')
  assert.deepEqual(d.parents, [cId], 'd 的父代必须是 c')
  assert.equal(service.size(), 4, '四条记录必须全部计入')

  // 6. Lineage traversal.
  const chain = service.lineage(cId)
  assert.ok(Array.isArray(chain), 'lineage 必须返回数组')
  assert.deepEqual(chain, [cId, bId, aId], 'lineage(c) 必须按 c -> b -> a 返回')
  assert.equal(new Set(chain).size, 3, 'lineage 不得重复记录')
  assert.ok(chain.includes(cId), 'lineage 必须包含起点')
  assert.ok(chain.includes(bId), 'lineage 必须包含父代')
  assert.ok(chain.includes(aId), 'lineage 必须包含祖先')
  assert.equal(chain.includes(dId), false, 'lineage 不得包含非祖先 d')
  assert.equal(chain.includes(notAddedId), false, 'lineage 不得包含未加入记录')
  assert.deepEqual(service.lineage(aId), [aId], '根记录 lineage 只含自身')
  assert.deepEqual(service.lineage(dId), [dId, cId, bId, aId], 'd 的 lineage 必须完整')
  assert.deepEqual(service.lineage(`${tag}-missing`), [], '未知 id 的 lineage 必须为空')
  assert.throws(() => service.lineage(''), /non-empty/, '空 lineage id 必须拒绝')

  // 7. Generation index.
  assert.deepEqual(service.byGeneration(0).map((record) => record.id), [aId])
  assert.deepEqual(service.byGeneration(1).map((record) => record.id), [bId])
  assert.deepEqual(service.byGeneration(2).map((record) => record.id), [cId])
  assert.deepEqual(service.byGeneration(3).map((record) => record.id), [dId])
  assert.deepEqual(service.byGeneration(9), [])
  assert.equal(service.all().length, 4)
  assert.equal(service.get(`${tag}-missing`), undefined)

  // 8. Descending fitness, no unscored record in top, capacity boundary.
  assert.deepEqual(service.top(2).map((record) => record.id), [cId, bId], 'top(2) 必须按 fitness 降序')
  assert.deepEqual(service.top(3).map((record) => record.id), [cId, bId, aId], 'top(3) 必须按 fitness 降序')
  assert.equal(service.top(10).length, 3, 'top 不得包含未评分记录')
  assert.deepEqual(service.top(0), [], 'top(0) 必须为空')
  assert.throws(() => service.top(-1), /non-negative/, '负 top 参数必须拒绝')
  assert.equal(service.top(2)[0].id, cId, 'top 首位必须是最高 fitness')

  // 9. Structured lineage block: headers vs parent references.
  const s1 = service.summarize()
  assert.equal(typeof s1, 'string', 'summarize 必须返回字符串')
  const block1 = extractBlock(`Hypothesis lineage memory (4 records):\n${s1}`)
  assert.ok(block1, 'summarize 必须产生可解析的记录行')
  assert.equal(headerCount(block1), 4, 'header 必须报告 4 条记录')
  assert.equal(block1.records.length, 4, '默认 maxItems 下必须渲染全部 4 条')
  assert.deepEqual(block1.records.map((record) => record.id), [cId, bId, aId, dId], '谱系行必须按 fitness 降序，未评分最后')
  assert.equal(headerOccurrences(block1, aId), 1, 'a 的记录头必须恰好一次')
  assert.equal(headerOccurrences(block1, bId), 1, 'b 的记录头必须恰好一次')
  assert.equal(headerOccurrences(block1, cId), 1, 'c 的记录头必须恰好一次')
  assert.equal(headerOccurrences(block1, dId), 1, 'd 的记录头必须恰好一次')
  assert.equal(new Set(block1.records.map((record) => record.id)).size, 4, '不得出现重复记录行')
  assert.equal(headerOccurrences(block1, notAddedId), 0, '不得渲染未加入记录')
  assert.equal(rawIdOccurrences(block1, notAddedId), 0, '未加入 id 不得出现在原文')
  const cLine = block1.records.find((record) => record.id === cId)
  const bLine = block1.records.find((record) => record.id === bId)
  const aLine = block1.records.find((record) => record.id === aId)
  const dLine = block1.records.find((record) => record.id === dId)
  assert.equal(cLine.fitness, '41.00', 'c 的 fit 必须格式化为两位小数')
  assert.equal(cLine.generation, 2, 'c 的 gen 必须渲染')
  assert.equal(cLine.operator, 'mutation:out-of-box', 'c 的算子必须渲染')
  assert.deepEqual(cLine.parents, [bId], 'c 的 parents 必须渲染为 b')
  assert.equal(cLine.title, 'Child mechanism', 'c 的 title 必须渲染')
  assert.equal(bLine.fitness, '24.00', 'b 的 fit 必须格式化')
  assert.deepEqual(bLine.parents, [aId], 'b 的 parents 必须渲染为 a')
  assert.equal(bLine.generation, 1, 'b 的 gen 必须渲染')
  assert.equal(bLine.operator, 'crossover:combination', 'b 的算子必须渲染')
  assert.equal(aLine.fitness, '12.00', 'a 的 fit 必须格式化')
  assert.deepEqual(aLine.parents, [], 'a 没有父代')
  assert.equal(aLine.generation, 0, 'a 的 gen 必须渲染')
  assert.equal(aLine.operator, 'initial', 'a 的算子必须渲染')
  assert.equal(dLine.fitness, 'n/a', '未评分必须显示 n/a')
  assert.deepEqual(dLine.parents, [cId], 'd 的 parents 必须渲染为 c')
  assert.equal(dLine.generation, 3, 'd 的 gen 必须渲染')
  assert.equal(dLine.operator, 'carried-forward', 'd 的算子必须渲染')
  assert.equal(s1.split('\n').length, 4, 'summarize 必须输出 4 行')
  assert.equal(parentRefs(block1, aId), 1, 'a 必须被 b 的 parents 引用一次')
  assert.equal(parentRefs(block1, bId), 1, 'b 必须被 c 的 parents 引用一次')
  assert.equal(parentRefs(block1, cId), 1, 'c 必须被 d 的 parents 引用一次')
  assert.equal(parentRefs(block1, dId), 0, 'd 不得被引用')
  assert.equal(idOccurrences(block1, aId), 2, 'a 在整块中出现两次：记录头一次 + 子代 parents 一次')
  assert.equal(idOccurrences(block1, bId), 2, 'b 在整块中出现两次：记录头一次 + 子代 parents 一次')
  assert.equal(idOccurrences(block1, cId), 2, 'c 在整块中出现两次：记录头一次 + 子代 parents 一次')
  assert.equal(idOccurrences(block1, dId), 1, 'd 只有记录头一次')
  assert.equal(rawIdOccurrences(block1, aId), 2, '原文 a 出现两次是头 + 父代引用，不是重复记录')
  assert.equal(rawIdOccurrences(block1, bId), 2, '原文 b 出现两次是头 + 父代引用，不是重复记录')
  assert.equal(rawIdOccurrences(block1, cId), 2, '原文 c 出现两次是头 + 父代引用，不是重复记录')
  assert.equal(rawIdOccurrences(block1, dId), 1, '原文 d 只出现一次')

  // 10. The real assembled context is the same block; header count is not record-row count.
  const text4 = await assembly(ctx, assert)
  const block4 = extractBlock(text4)
  assert.ok(block4, '真实上下文必须包含谱系块')
  assert.equal(headerCount(block4), 4, '真实上下文 header 必须报告 4 条记录')
  assert.equal(block4.records.length, 4, '真实上下文必须渲染 4 行')
  assert.equal(block4.raw, `Hypothesis lineage memory (4 records):\n${s1}`, '真实上下文块必须与 summarize 一致')
  assert.ok(text4.includes(block4.raw), '上下文文本必须包含该块')

  // 11. Default capacity: header counts all records, body is capped at 12.
  const extra = []
  for (let index = 0; index < 12; index++) {
    const id = `cap-${tag}-${index}`
    const returned = service.add({
      id,
      text: { title: `Capacity ${index}`, summary: 'e', hypothesis: 'e', rationale: 'e' },
      parents: [],
      operator: 'carried-forward',
      generation: 3,
      fitness: 100 + index
    })
    assert.ok(returned, `容量夹具 ${id} 必须加入成功`)
    extra.push(id)
  }
  assert.equal(service.size(), 16, '4 条基础记录 + 12 条容量记录必须为 16')
  const s16 = service.summarize()
  const block16 = extractBlock(`Hypothesis lineage memory (16 records):\n${s16}`)
  assert.ok(block16, '16 条记录必须产生可解析块')
  assert.equal(headerCount(block16), 16, 'header 必须报告全部 16 条')
  assert.equal(block16.records.length, 12, '默认 maxItems 必须把记录行截到 12 条')
  assert.equal(new Set(block16.records.map((record) => record.id)).size, 12, '截断后不得重复')
  for (const id of extra) {
    assert.equal(headerOccurrences(block16, id), 1, `${id} 的记录头必须恰好一次`)
  }
  assert.deepEqual(block16.records.map((record) => record.id), [...extra].reverse(), 'top-12 必须按 fitness 降序')
  for (const id of [aId, bId, cId, dId]) {
    assert.equal(headerOccurrences(block16, id), 0, `${id} 不得进入 top-12`)
    assert.equal(rawIdOccurrences(block16, id), 0, `${id} 不得出现在截断块`)
  }
  assert.equal(headerOccurrences(block16, notAddedId), 0, '截断块不得包含未加入记录')

  // 12. Add the 13th capacity record: header 17, body still 12.
  const extraId = `cap-${tag}-12`
  service.add({
    id: extraId,
    text: { title: 'Capacity 12', summary: 'e', hypothesis: 'e', rationale: 'e' },
    parents: [],
    operator: 'carried-forward',
    generation: 3,
    fitness: 112
  })
  assert.equal(service.size(), 17, '再加一条必须为 17')
  const s17 = service.summarize()
  const block17 = extractBlock(`Hypothesis lineage memory (17 records):\n${s17}`)
  assert.ok(block17, '17 条记录必须产生可解析块')
  assert.equal(headerCount(block17), 17, 'header 必须报告全部 17 条')
  assert.equal(block17.records.length, 12, '记录行仍必须截到 12 条')
  assert.deepEqual(block17.records.map((record) => record.id), [extraId, ...extra.slice(1).reverse()], '新最高分进入 top-12，最低分被挤出')
  assert.equal(headerOccurrences(block17, extraId), 1, '新记录头必须恰好一次')
  assert.equal(headerOccurrences(block17, extra[0]), 0, '最低分必须被挤出')
  assert.equal(rawIdOccurrences(block17, extra[0]), 0, '被挤出记录不得出现在块中')
  assert.equal(headerOccurrences(block17, aId), 0, '基础记录不得进入 top-12')
  assert.equal(new Set(block17.records.map((record) => record.id)).size, 12, '截断后仍不得重复')
  const text17 = await assembly(ctx, assert)
  const block17Context = extractBlock(text17)
  assert.ok(block17Context, '17 条记录的真实上下文必须包含块')
  assert.equal(headerCount(block17Context), 17, '真实上下文 header 必须报告 17 条')
  assert.equal(block17Context.records.length, 12, '真实上下文必须截到 12 行')
  assert.notEqual(text17, text4, '新增记录必须改变真实上下文')
  assert.ok(text17.includes(extraId), '真实上下文必须包含新记录')
  assert.equal(text17.includes(aId), false, '真实上下文不得包含被挤出的记录')
  assert.equal(block17Context.raw, `Hypothesis lineage memory (17 records):\n${s17}`, '真实上下文块必须与 summarize 一致')

  // 13. Calibration contract. Only exercised when the service exposes it; the
  // pure helper is otherwise covered by the installation self-tests and the
  // independent fixture precheck. No service method is invented here.
  if (typeof service.calibrate === 'function') {
    const expectedSd = Math.sqrt(17.5 / 6)
    const expectedA = 60 / expectedSd
    const expectedB0 = 50 - expectedA * 3.5
    const first = service.calibrate({ strengths: [1, 2, 3, 4, 5, 6] })
    assert.ok(first && typeof first === 'object', 'calibrate 必须返回对象')
    assert.ok(Math.abs(first.initialSd - expectedSd) < 1e-12, '初始 sd 必须正确')
    assert.ok(Math.abs(first.a - expectedA) < 1e-9, '初始 a 必须等于 60/sd')
    assert.ok(Math.abs(first.b - expectedB0) < 1e-9, '初始 b 必须让均值落在 50')
    const firstScores = [1, 2, 3, 4, 5, 6].map((strength) => first.a * strength + first.b)
    const firstMean = firstScores.reduce((sum, score) => sum + score, 0) / firstScores.length
    const firstSd = Math.sqrt(firstScores.reduce((sum, score) => sum + (score - firstMean) ** 2, 0) / firstScores.length)
    assert.ok(Math.abs(firstMean - 50) < 1e-9, '初始标定后均值必须是 50')
    assert.ok(Math.abs(firstSd - 60) < 1e-9, '初始标定后 spread 必须是 60')
    const second = service.calibrate({
      strengths: [10, 20, 30],
      previousScores: [50, 60],
      initialSd: first.initialSd
    })
    assert.ok(Math.abs(second.a - first.a) < 1e-12, '后续标定必须保留初始 a')
    assert.ok(Math.abs(second.b - (55 - expectedA * 20)) < 1e-9, '后续标定只更新 b 到幸存者均值')
    const wrongA = 60 / Math.sqrt(200 / 3)
    assert.ok(Math.abs(second.a - wrongA) > 1e-6, '后续标定不得用当代 sd 重算 a')
    const secondScores = [10, 20, 30].map((strength) => second.a * strength + second.b)
    assert.ok(Math.abs(secondScores.reduce((sum, score) => sum + score, 0) / 3 - 55) < 1e-9, '后续标定后均值必须跟随幸存者')
    const viaStrengths = service.calibrate({
      strengths: [10, 20, 30],
      previousScores: [50, 60],
      initialStrengths: [1, 2, 3, 4, 5, 6]
    })
    assert.ok(Math.abs(viaStrengths.a - first.a) < 1e-12, 'initialStrengths 路径必须保留 a')
    assert.ok(Math.abs(viaStrengths.b - second.b) < 1e-9, 'initialStrengths 路径的 b 必须一致')
    assert.throws(() => service.calibrate({ strengths: [1, 2, 3], previousScores: [50] }), /initialSd or initialStrengths/, '缺初始尺度必须拒绝')
    assert.throws(() => service.calibrate({ strengths: [] }), /non-empty array/, '空 strengths 必须拒绝')
    assert.throws(() => service.calibrate({ strengths: [1, Number.NaN] }), /finite number/, '非有限 strengths 必须拒绝')
    assert.throws(() => service.calibrate({ strengths: [1, 2], initialSpread: 0 }), /positive/, '非正 initialSpread 必须拒绝')
    assert.throws(() => service.calibrate({ strengths: [1, 2], previousScores: [50], initialSd: -1 }), /non-negative/, '负 initialSd 必须拒绝')
    const constant = service.calibrate({ strengths: [7, 7, 7] })
    assert.equal(constant.a, 0, '零方差时 a 必须是 0')
    assert.ok(Math.abs(constant.b - 50) < 1e-9, '零方差时 b 必须让分数保持 50')
  } else {
    console.log('DSH_LINEAGE_CALIBRATION:not-exposed; pure calibrateFitness is covered by installation self-tests and the fixture precheck')
  }
}

export async function integrationCheck (ctx, assert, { role, runTask } = {}) {
  assert.equal(role, 'contextMemory', 'Entry role 必须是 contextMemory')
  const service = requireService(ctx, assert)
  const tag = `int-${randomUUID().slice(0, 8)}`
  const aId = `${tag}-a`
  const bId = `${tag}-b`
  const cId = `${tag}-c`
  const notAddedId = `${tag}-not-added`
  const sharedText = {
    title: 'Shared mechanism',
    summary: '同一段结构化文本',
    hypothesis: '同一假设',
    rationale: '同一理由'
  }
  let firstBlock = null

  // Turn 1: seed a and b before the real model request, then inspect the
  // request that the live agent actually sent.
  const first = await runTask({
    prompt: '报告第一代假设谱系记忆。',
    responses: ['第一代谱系记忆已读取。'],
    before (agent) {
      assert.equal(service.size(), 0, '集成 Profile 必须从空谱系开始')
      assert.equal(typeof agent.session?.header?.cwd, 'string', '真实 Agent 必须有会话工作目录')
      service.add({
        id: aId,
        text: { ...sharedText },
        parents: [],
        operator: 'initial',
        generation: 0,
        fitness: 12
      })
      service.add({
        id: bId,
        text: { ...sharedText },
        parents: [aId],
        operator: 'crossover:combination',
        generation: 1,
        fitness: 24
      })
      assert.equal(service.size(), 2, '第一回合前必须加入两条记录')
    },
    after (agent, { requests, events }) {
      assert.ok(agent && agent.id, 'after 必须收到真实 Agent')
      assert.ok(requests.length >= 1, '第一回合必须产生真实模型请求')
      assert.ok(events.some((event) => event.type === 'turn/start'), '第一回合必须有 turn/start')
      assert.ok(events.some((event) => event.type === 'turn/end'), '第一回合必须有 turn/end')
      assert.ok(events.some((event) => event.type === 'user/message' && event.data?.source?.kind === 'user'), '第一回合必须有真实用户消息')
      assert.ok(events.some((event) => event.type === 'assistant/message'), '第一回合必须有真实助手消息')
      const block = latestBlock(requests[requests.length - 1])
      assert.ok(block, '第一回合的模型请求必须包含谱系上下文块')
      assert.equal(headerCount(block), 2, '第一回合 header 必须报告 2 条记录')
      assert.equal(service.size(), 2, '第一回合真实服务必须仍是 2 条')
      assert.equal(block.records.length, 2, '第一回合必须渲染 2 行')
      assert.equal(new Set(block.records.map((record) => record.id)).size, 2, '第一回合不得出现重复记录行')
      assert.equal(headerOccurrences(block, aId), 1, '第一回合 a 的记录头必须恰好一次')
      assert.equal(headerOccurrences(block, bId), 1, '第一回合 b 的记录头必须恰好一次')
      assert.equal(parentRefs(block, aId), 1, '第一回合 a 必须被 b 的 parents 引用一次')
      assert.equal(parentRefs(block, bId), 0, '第一回合 b 不得被引用')
      assert.equal(idOccurrences(block, aId), 2, '第一回合 a 是记录头 + 父代引用，共两次，不是重复记录')
      assert.equal(idOccurrences(block, bId), 1, '第一回合 b 只有记录头')
      assert.equal(rawIdOccurrences(block, aId), 2, '第一回合原文 a 出现两次是头 + parents 引用')
      assert.equal(rawIdOccurrences(block, bId), 1, '第一回合原文 b 只出现一次')
      const aLine = block.records.find((record) => record.id === aId)
      const bLine = block.records.find((record) => record.id === bId)
      assert.ok(aLine && bLine, '第一回合必须包含 a 和 b 的记录行')
      assert.equal(aLine.generation, 0, '第一回合 a 的 gen 必须渲染')
      assert.equal(aLine.operator, 'initial', '第一回合 a 的算子必须渲染')
      assert.equal(aLine.fitness, '12.00', '第一回合 a 的 fit 必须渲染')
      assert.deepEqual(aLine.parents, [], '第一回合 a 没有父代')
      assert.equal(bLine.generation, 1, '第一回合 b 的 gen 必须渲染')
      assert.equal(bLine.operator, 'crossover:combination', '第一回合 b 的算子必须渲染')
      assert.equal(bLine.fitness, '24.00', '第一回合 b 的 fit 必须渲染')
      assert.deepEqual(bLine.parents, [aId], '第一回合 b 的 parents 必须是 a')
      assert.ok(block.records.findIndex((record) => record.id === bId) < block.records.findIndex((record) => record.id === aId), '第一回合必须按 fitness 降序：b 在 a 前')
      assert.equal(block.raw.split('Shared mechanism').length - 1, 2, '同文不同 id 的两条记录都必须渲染')
      assert.equal(headerOccurrences(block, notAddedId), 0, '第一回合不得包含未加入记录')
      const promptText = messageTexts(requests[requests.length - 1]).join('\n')
      assert.ok(promptText.includes('报告第一代假设谱系记忆。'), '第一回合模型请求必须保留真实用户提示')
      firstBlock = block.raw
    }
  })
  assert.ok(first && Array.isArray(first.requests) && first.requests.length >= 1, 'runTask 第一回合必须返回真实请求')
  assert.ok(first && Array.isArray(first.events), 'runTask 第一回合必须返回真实事件')
  assert.ok(firstBlock, '第一回合必须已经捕获上下文块')
  assert.equal(service.size(), 2, '第一回合结束后真实服务必须仍是 2 条')

  // Turn 2: a new real agent turn sees the mutation made after turn 1.
  const second = await runTask({
    prompt: '报告加入子代后的谱系记忆。',
    responses: ['谱系记忆已更新。'],
    before (agent) {
      assert.equal(typeof agent.session?.header?.cwd, 'string', '第二回合必须是真实 Agent')
      service.add({
        id: cId,
        text: { title: 'Child mechanism', summary: 'c', hypothesis: 'c', rationale: 'c' },
        parents: [bId],
        operator: 'mutation:out-of-box',
        generation: 2,
        fitness: 41
      })
      assert.equal(service.size(), 3, '第二回合前必须加入子代 c')
      assert.deepEqual(service.lineage(cId), [cId, bId, aId], '第二回合前真实谱系必须是 c -> b -> a')
    },
    after (agent, { requests, events }) {
      assert.ok(agent && agent.id, '第二回合 after 必须收到真实 Agent')
      assert.ok(requests.length >= 1, '第二回合必须产生真实模型请求')
      assert.ok(events.some((event) => event.type === 'turn/start'), '第二回合必须有 turn/start')
      assert.ok(events.some((event) => event.type === 'turn/end'), '第二回合必须有 turn/end')
      const block = latestBlock(requests[requests.length - 1])
      assert.ok(block, '第二回合的模型请求必须包含谱系上下文块')
      assert.equal(headerCount(block), 3, '第二回合 header 必须报告 3 条记录')
      assert.equal(service.size(), 3, '第二回合真实服务必须仍是 3 条')
      assert.equal(block.records.length, 3, '第二回合必须渲染 3 行')
      assert.equal(new Set(block.records.map((record) => record.id)).size, 3, '第二回合不得出现重复记录行')
      for (const id of [aId, bId, cId]) {
        assert.equal(headerOccurrences(block, id), 1, `第二回合 ${id} 的记录头必须恰好一次`)
      }
      assert.deepEqual(block.records.map((record) => record.id), [cId, bId, aId], '第二回合必须按 fitness 降序：c、b、a')
      assert.equal(parentRefs(block, aId), 1, '第二回合 a 必须被 b 引用一次')
      assert.equal(parentRefs(block, bId), 1, '第二回合 b 必须被 c 引用一次')
      assert.equal(parentRefs(block, cId), 0, '第二回合 c 不得被引用')
      assert.equal(idOccurrences(block, aId), 2, '第二回合 a 是头 + 父代引用，共两次')
      assert.equal(idOccurrences(block, bId), 2, '第二回合 b 是头 + 父代引用，共两次')
      assert.equal(idOccurrences(block, cId), 1, '第二回合 c 只有头')
      const cLine = block.records.find((record) => record.id === cId)
      assert.ok(cLine, '第二回合必须包含 c 的记录行')
      assert.equal(cLine.generation, 2, '第二回合 c 的 gen 必须渲染')
      assert.equal(cLine.operator, 'mutation:out-of-box', '第二回合 c 的算子必须渲染')
      assert.equal(cLine.fitness, '41.00', '第二回合 c 的 fit 必须渲染')
      assert.deepEqual(cLine.parents, [bId], '第二回合 c 的 parents 必须是 b')
      assert.ok(block.raw.includes('Child mechanism'), '第二回合必须渲染 c 的 title')
      assert.notEqual(block.raw, firstBlock, '加入子代后真实上下文必须变化')
      assert.equal(firstBlock.includes(cId), false, '第一回合上下文不得预知子代')
      assert.equal(headerOccurrences(block, notAddedId), 0, '第二回合不得包含未加入记录')
      const promptText = messageTexts(requests[requests.length - 1]).join('\n')
      assert.ok(promptText.includes('报告加入子代后的谱系记忆。'), '第二回合模型请求必须保留真实用户提示')
    }
  })
  assert.ok(second && Array.isArray(second.requests) && second.requests.length >= 1, 'runTask 第二回合必须返回真实请求')
  assert.ok(second && Array.isArray(second.events), 'runTask 第二回合必须返回真实事件')
  assert.equal(service.size(), 3, '第二回合结束后真实服务必须仍是 3 条')

  // The direct asynchronous assembly must agree with the request-visible block.
  const assembledText = await assembly(ctx, assert)
  const assembledBlock = extractBlock(assembledText)
  assert.ok(assembledBlock, '真实 systemPrompt.assemble 必须包含谱系块')
  assert.equal(headerCount(assembledBlock), 3, 'assemble header 必须报告 3 条记录')
  assert.equal(assembledBlock.records.length, 3, 'assemble 必须渲染 3 行')
}