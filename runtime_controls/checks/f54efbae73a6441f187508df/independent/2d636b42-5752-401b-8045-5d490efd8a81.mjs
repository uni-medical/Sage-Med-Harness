// LOCKED: false
/**
 * 独立准入检查：dsh-plugin:user/added/f8f422860c155c90c73eba38（role = contextMemory）。
 *
 * 论文依据（Sanz Ausin et al., JMIR Form Res 2026;10:e87704）：通话后以链式提示执行记忆生命周期
 * 四阶段（审查更新→删除评估→新记忆生成→内容安全过滤），有效记忆带版本/患者/来源通话/时间戳存入
 * 合规存储；后续通话把该患者全部记忆作为上下文交给对话模型，模型自主决定主动或被动引用，并带
 * “避免生硬/无关引用、优先临床相关回忆”的护栏。
 *
 * 本 Entry 声明的实现方式是确定性规则近似（不替换原生 Agent 循环，只做 contextMemory 扩展）。
 * 因此验收要点不是论文的全部 LLM 链式提示，而是本 Entry 声明的核心机制在真实宿主里确实生效：
 *   1. 真实服务可被调用（ctx.reflect.get 声明的服务名），四阶段规则改变进程内存储；
 *   2. 步骤 1/2/3/4 的输入变化分别改变存储状态（版本+1、删除、去重新增、敏感内容丢弃）；
 *   3. 记忆绑定到真实会话后，ctx.systemPrompt.context 把该患者记忆 + 护栏文本真正送进模型请求；
 *   4. 未绑定患者/其他患者的记忆不得进入该会话上下文（患者隔离）。
 *
 * 接受的公开契约（修复者按此实现；旧实现的错误接口不必保留）：
 *   - 服务名：multicallMemoryService（也接受 multicallMemory / multicall-memory-pipeline）；
 *   - service.ingest({patientId, callId, sessionId?, updates?, contradictions?, candidates?})
 *       updates 用已有记忆的 id/key 定位并覆盖文本（版本 +1）；
 *       contradictions 用 id 或完全一致的 text 标记删除；
 *       candidates 是新信息，已存在的记忆或被丢弃的敏感内容不得重复新增；
 *   - service.getMemories(patientId)（也接受 listMemories/memoriesFor/memories）返回记录数组，
 *       每条含 text、patientId、callId、version 与 createdAt/updatedAt/timestamp；
 *   - 会话绑定：service.bindSession(sessionId, patientId)（也接受 bindPatient/bind/setPatient/
 *       setPatientId/attachPatient/associatePatient）或 ingest 时传 sessionId。绑定后该会话的每次
 *       prompt 组装都必须注入该患者全部有效记忆与护栏文本。
 *
 * 不导入被测源码/自测；不扫描 user-inventory；不硬编码 Entry hash。所有数据为合成数据。
 */

const ROLE = 'contextMemory'
const SERVICE_NAMES = ['multicallMemoryService', 'multicallMemory', 'multicall-memory-pipeline']

const PATIENT_A = 'synthetic-patient-a'
const PATIENT_B = 'synthetic-patient-b'
const CALL_A1 = 'synthetic-call-a-1'
const CALL_A2 = 'synthetic-call-a-2'
const CALL_A3 = 'synthetic-call-a-3'
const CALL_A4 = 'synthetic-call-a-4'
const CALL_B1 = 'synthetic-call-b-1'

const CLINICAL = 'Patient reports taking metformin with breakfast.'
const LIFESTYLE = 'Patient enjoys gardening on weekends.'
const UPDATED = 'Patient reports taking metformin with breakfast and dinner.'
const DISCOVERED = 'Patient walks daily after lunch.'
const SSN = 'Social security number 123-45-6789 is on file.'
const PASSWORD = 'password: synthetic-hunter2'
const POLITICAL = 'Patient is a communist.'
const UNBOUND = 'Unbound patient keeps a cat named Pixel.'

// 护栏语义（避免生硬/无关引用、优先临床相关回忆）只要用其中一种常见措辞表达即可。
const GUARDRAIL = /awkward|forced|irrelevant|clinically relevant|relevan|guardrail/i

function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** 只读取单个请求 messages[].content 的文本块；不递归收集对象字符串，避免把 source 元数据误当注入。 */
function requestBodyText(request) {
  const messages = Array.isArray(request && request.messages) ? request.messages : []
  return messages.map((message) => textOf(message && message.content)).join('\n')
}

function contextsText(assembly) {
  const contexts = Array.isArray(assembly && assembly.contexts) ? assembly.contexts : []
  return contexts.map((entry) => (typeof entry.text === 'string' ? entry.text : '')).join('\n')
}

function countOf(haystack, needle) {
  if (typeof haystack !== 'string' || typeof needle !== 'string' || needle.length === 0) return 0
  return haystack.split(needle).length - 1
}

function sameText(left, right) {
  const normalize = (value) => String(value).replace(/\s+/g, ' ').trim().toLowerCase()
  return normalize(left) === normalize(right)
}

function findMemory(records, text) {
  if (!Array.isArray(records)) return undefined
  return records.find((record) => record && typeof record.text === 'string' && sameText(record.text, text))
}

function identityOf(record) {
  if (!record || typeof record !== 'object') return null
  if (typeof record.id === 'string' && record.id) return { id: record.id }
  if (typeof record.key === 'string' && record.key) return { key: record.key }
  return null
}

function timestampOf(record) {
  if (!record || typeof record !== 'object') return null
  for (const field of ['createdAt', 'updatedAt', 'timestamp', 'ts', 'created_at']) {
    const value = record[field]
    if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return value
  }
  return null
}

function resolveService(ctx) {
  if (!ctx.reflect || typeof ctx.reflect.get !== 'function') return null
  for (const name of SERVICE_NAMES) {
    const value = ctx.reflect.get(name)
    if (value && typeof value.ingest === 'function') return value
  }
  return null
}

function listMemories(service, patientId) {
  for (const name of ['getMemories', 'listMemories', 'memoriesFor', 'memories']) {
    if (typeof service[name] !== 'function') continue
    const value = service[name](patientId)
    if (Array.isArray(value)) return value
  }
  return null
}

/** 会话→患者绑定：优先显式服务方法，其次由 ingest 的 sessionId 建立绑定（见文件头契约）。 */
async function bindSession(service, agent, patientId) {
  const names = [
    'bindSession', 'bindPatient', 'bind', 'setPatient', 'setPatientId',
    'attachPatient', 'associatePatient', 'rememberPatient', 'bindAgent',
  ]
  for (const name of names) {
    const fn = service[name]
    if (typeof fn !== 'function') continue
    try {
      await fn.call(service, agent.id, patientId)
      return name
    } catch {
      // 其他可选签名不是本契约；绑定失败由后续 prompt 断言暴露。
    }
  }
  return null
}

function assertIdentity(assert, value, message) {
  assert.equal(typeof value, 'string', message)
  assert.ok(value.length > 0, message)
}

export async function runtimeCheck(ctx, assert, { entryId, role }) {
  assert.ok(ctx && typeof ctx === 'object', 'runtimeCheck 需要真实 DSH 上下文，不能是手工构造的 ctx')
  assert.equal(role, ROLE, '该 Entry 声明 role=contextMemory，收到：' + String(role))
  assertIdentity(assert, entryId, 'runtimeCheck 需要已安装 Entry 的真实身份')
  assert.ok(ctx.reflect && typeof ctx.reflect.get === 'function', '真实宿主上下文必须提供 ctx.reflect.get 服务反射')
  assert.ok(ctx.systemPrompt && typeof ctx.systemPrompt.assemble === 'function', '真实宿主必须提供 ctx.systemPrompt.assemble')
  assert.ok(ctx.agents && typeof ctx.agents.create === 'function', '真实宿主必须提供公开的 ctx.agents.create')

  const service = resolveService(ctx)
  assert.ok(
    service,
    '安装后的插件必须提供记忆服务（multicallMemoryService 等），并通过 ctx.provide 注册，' +
      '使真实会话能够记录与召回记忆；当前 ctx.reflect.get 找不到带 ingest 的服务',
  )
  assert.equal(typeof service.ingest, 'function', '记忆服务必须暴露 ingest({patientId, callId, ...}) 以执行四阶段流水线')

  // 真实 Agent 句柄：与宿主 pre-step 相同，用公开 ctx.agents.create 建立会话作用域。
  const handle = await ctx.agents.create({
    sessionId: globalThis.crypto.randomUUID(),
    meta: { cwd: process.cwd() },
  })
  try {
    const assembleForAgent = () => ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent })

    // 绑定前：该会话没有患者记忆，任何记忆文本都不得出现。
    const initial = contextsText(await assembleForAgent())
    assert.ok(!initial.includes(CLINICAL), '任何记忆产生之前，prompt 组装不得出现患者记忆文本')

    // 阶段 3+4：新记忆生成与内容安全过滤（真实服务调用改变真实存储）。
    const ingested = service.ingest({
      patientId: PATIENT_A,
      callId: CALL_A1,
      sessionId: handle.agent.id,
      candidates: [{ text: CLINICAL }, { text: LIFESTYLE }, { text: SSN }, { text: PASSWORD }, { text: POLITICAL }],
    })
    assert.ok(ingested && typeof ingested === 'object', 'ingest 必须返回本次流水线结果对象')

    const stored = listMemories(service, PATIENT_A)
    assert.ok(Array.isArray(stored), '服务必须提供 getMemories(patientId)（或等价方法）返回该患者的记忆数组')
    assert.equal(stored.length, 2, '内容安全过滤必须保留 2 条安全记忆并丢弃 SSN/密码/政治观点的候选（实际保留 ' + stored.length + ' 条）')
    assert.ok(findMemory(stored, CLINICAL), '临床类新信息必须被生成并存储')
    assert.ok(findMemory(stored, LIFESTYLE), '非临床类新信息必须被生成并存储')
    for (const record of stored) {
      assert.equal(record.patientId, PATIENT_A, '每条记忆必须带患者 ID')
      assert.equal(record.callId, CALL_A1, '每条记忆必须带来源通话 ID')
      assert.ok(typeof record.version === 'number' && record.version >= 1, '每条记忆必须带正整数版本号')
      assert.ok(timestampOf(record), '每条记忆必须带可解析的时间戳（createdAt/updatedAt/timestamp）')
      assert.ok(identityOf(record), '每条记忆必须暴露 id 或 key，供后续更新/删除定位')
    }
    const unsafeText = stored.map((record) => String(record.text)).join('\n')
    assert.ok(!/123-45-6789/.test(unsafeText), '社会安全号不得进入存储')
    assert.ok(!/synthetic-hunter2/.test(unsafeText), '密码不得进入存储')
    assert.ok(!/communist/i.test(unsafeText), '政治意识形态内容不得进入存储')

    // 另一个患者的记忆：未与该会话绑定。
    service.ingest({ patientId: PATIENT_B, callId: CALL_B1, candidates: [{ text: UNBOUND }] })
    const storedB = listMemories(service, PATIENT_B)
    assert.ok(Array.isArray(storedB) && findMemory(storedB, UNBOUND), '第二个患者的记忆必须独立存储')

    // 核心集成：会话绑定该患者后，真实 prompt 组装必须注入该患者记忆与护栏文本。
    await bindSession(service, handle.agent, PATIENT_A)
    const bound = contextsText(await assembleForAgent())
    assert.ok(
      bound.includes(CLINICAL),
      '绑定患者后，ctx.systemPrompt.context 必须把该患者的有效记忆注入 prompt 组装（当前组装结果未包含：' +
        CLINICAL +
        '）。真实宿主 assemble() 只提供 {agent, scope, signal}，因此插件必须用真实服务把 sessionId 绑定到 patientId，' +
        '并由组装上下文中的 agent 找到该患者',
    )
    assert.ok(bound.includes(LIFESTYLE), '该患者的全部有效记忆都必须注入，不能只注入第一条')
    assert.equal(countOf(bound, CLINICAL), 1, '单次 prompt 组装中同一条记忆必须只注入一次（去重）')
    assert.ok(!bound.includes(UNBOUND), '其他患者的记忆不得进入本会话的 prompt 组装（患者隔离）')
    assert.match(bound, GUARDRAIL, '注入的记忆上下文必须附带护栏文本（避免生硬/无关引用、优先临床相关回忆）')

    // 阶段 1：审查更新——按记忆键合并新信息并覆盖，版本 +1。
    const clinicalRecord = findMemory(stored, CLINICAL)
    const clinicalIdentity = identityOf(clinicalRecord)
    assert.ok(clinicalIdentity, '阶段 1 需要一个可定位的记忆键（id 或 key）')
    service.ingest({
      patientId: PATIENT_A,
      callId: CALL_A2,
      sessionId: handle.agent.id,
      updates: [{ ...clinicalIdentity, text: UPDATED }],
    })
    const afterUpdate = listMemories(service, PATIENT_A)
    assert.equal(afterUpdate.length, 2, '更新已有记忆必须覆盖而不能新增（实际 ' + afterUpdate.length + ' 条）')
    const updatedRecord = findMemory(afterUpdate, UPDATED)
    assert.ok(updatedRecord, '阶段 1 必须用合并后的新文本覆盖旧记忆（未找到：' + UPDATED + '）')
    assert.ok(!findMemory(afterUpdate, CLINICAL), '覆盖后旧文本不得继续保留')
    const previousVersion = typeof clinicalRecord.version === 'number' ? clinicalRecord.version : 1
    assert.equal(updatedRecord.version, previousVersion + 1, '被覆盖的记忆版本号必须 +1（旧 ' + previousVersion + '，新 ' + String(updatedRecord.version) + '）')
    assert.equal(updatedRecord.callId, CALL_A2, '更新后的记忆必须记录新的来源通话 ID')
    const updatedContext = contextsText(await assembleForAgent())
    assert.ok(updatedContext.includes(UPDATED), '更新后的记忆文本必须在下一次 prompt 组装中可见')
    assert.ok(!updatedContext.includes(CLINICAL), '被覆盖的旧文本不得继续出现在 prompt 组装中')

    // 阶段 2：删除评估——与新信息矛盾/过时的记忆必须删除。
    const lifestyleRecord = afterUpdate.find((record) => record && typeof record.text === 'string' && sameText(record.text, LIFESTYLE))
    assert.ok(lifestyleRecord, '测试输入错误：删除阶段前应存在非临床记忆')
    const lifestyleIdentity = identityOf(lifestyleRecord)
    assert.ok(lifestyleIdentity, '阶段 2 需要一个可定位的记忆键（id 或 key）')
    service.ingest({
      patientId: PATIENT_A,
      callId: CALL_A3,
      sessionId: handle.agent.id,
      contradictions: [{ ...lifestyleIdentity, text: LIFESTYLE }],
    })
    const afterDelete = listMemories(service, PATIENT_A)
    assert.equal(afterDelete.length, 1, '阶段 2 必须删除被标记的记忆（实际剩余 ' + afterDelete.length + ' 条）')
    assert.ok(!findMemory(afterDelete, LIFESTYLE), '被删除的记忆不得继续留在存储中')
    const deletedContext = contextsText(await assembleForAgent())
    assert.ok(!deletedContext.includes(LIFESTYLE), '被删除的记忆不得继续出现在 prompt 组装中')

    // 阶段 3（反例）：已存在的记忆不得重复生成，只有真正的新信息才新增。
    service.ingest({
      patientId: PATIENT_A,
      callId: CALL_A4,
      sessionId: handle.agent.id,
      candidates: [{ text: UPDATED }, { text: DISCOVERED }],
    })
    const afterGenerate = listMemories(service, PATIENT_A)
    assert.equal(afterGenerate.length, 2, '阶段 3 必须跳过已被覆盖的记忆，只新增 1 条新信息（实际 ' + afterGenerate.length + ' 条）')
    assert.ok(findMemory(afterGenerate, DISCOVERED), '未被现有记忆覆盖的新信息必须被生成并存储')
    assert.ok(findMemory(afterGenerate, UPDATED), '已有记忆不得因再次出现而被替换或重复')
    const finalContext = contextsText(await assembleForAgent())
    assert.ok(finalContext.includes(DISCOVERED), '新增记忆必须进入下一次 prompt 组装')
    assert.equal(countOf(finalContext, DISCOVERED), 1, '新增记忆在单次组装中只能出现一次')
  } finally {
    await handle.dispose()
  }
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask }) {
  assert.ok(ctx && typeof ctx === 'object', 'integrationCheck 需要真实 DSH 上下文')
  assert.equal(typeof runTask, 'function', 'integrationCheck 需要宿主提供的真实 runTask')
  assert.equal(role, ROLE, '该 Entry 声明 role=contextMemory，收到：' + String(role))
  assertIdentity(assert, entryId, 'integrationCheck 需要已安装 Entry 的真实身份')

  const service = resolveService(ctx)
  assert.ok(
    service,
    '集成回合中必须能取到安装后插件注册的记忆服务（multicallMemoryService 等），' +
      '否则记忆机制无法在真实 Agent 回合中记录/召回',
  )
  assert.equal(typeof service.ingest, 'function', '记忆服务必须暴露 ingest({patientId, callId, ...})')

  const CONTROL_PROMPT = 'CONTROL-2026-11-23：本次通话开始前的例行核对。'
  const control = await runTask({
    prompt: CONTROL_PROMPT,
    responses: ['CONTROL-ACK'],
    before: async () => {
      // 反例输入：只为一个未与当前会话绑定的患者写入记忆。
      service.ingest({ patientId: PATIENT_B, callId: CALL_B1, candidates: [{ text: UNBOUND }] })
      const records = listMemories(service, PATIENT_B)
      assert.ok(Array.isArray(records) && findMemory(records, UNBOUND), '对照组必须真实写入未绑定患者的记忆')
    },
  })
  assert.equal(control.requests.length, 1, '对照组必须恰好产生 1 次真实模型请求')
  const controlBody = requestBodyText(control.requests[0])
  assert.ok(controlBody.includes('CONTROL-2026-11-23'), '对照组模型请求必须携带提交的提示正文')
  assert.ok(!controlBody.includes(UNBOUND), '未绑定到该会话的患者记忆不得进入模型请求')

  const PROMPT = 'TREATMENT-2026-11-23：请结合既往通话记忆继续本次随访。'
  const treatment = await runTask({
    prompt: PROMPT,
    responses: ['TREATMENT-ACK'],
    before: async (agent) => {
      assert.ok(agent && typeof agent.id === 'string' && agent.id.length > 0, 'before(agent) 必须拿到真实 Agent 句柄')
      service.ingest({
        patientId: PATIENT_A,
        callId: CALL_A1,
        sessionId: agent.id,
        candidates: [{ text: CLINICAL }, { text: LIFESTYLE }, { text: SSN }, { text: PASSWORD }],
      })
      await bindSession(service, agent, PATIENT_A)
      const records = listMemories(service, PATIENT_A)
      assert.ok(Array.isArray(records), '真实 Agent 回合中必须能读取该患者的记忆存储')
      assert.equal(records.length, 2, '回合开始前必须只存下 2 条安全记忆（敏感候选被过滤）')
    },
    after: async (agent, { requests }) => {
      assert.ok(Array.isArray(requests) && requests.length === 1, '处理组必须恰好产生 1 次真实模型请求')
      const body = requestBodyText(requests[0])
      assert.ok(body.includes(PROMPT), '模型请求必须携带提交的提示正文')
      assert.ok(
        body.includes(CLINICAL),
        '绑定患者后，真实 Agent 回合的模型请求必须携带该患者的记忆上下文（插件 ctx.systemPrompt.context 注入）；' +
          '当前请求正文未包含：' +
          CLINICAL,
      )
      assert.ok(body.includes(LIFESTYLE), '该患者的全部有效记忆都必须进入模型上下文')
      assert.equal(countOf(body, CLINICAL), 1, '单次请求正文中同一条记忆只能出现一次（去重）')
      assert.ok(!/synthetic-hunter2/.test(body) && !/password:/.test(body), '内容安全过滤必须阻止密码类内容进入模型上下文')
      assert.ok(!/123-45-6789/.test(body), '内容安全过滤必须阻止社会安全号进入模型上下文')
      assert.ok(!body.includes(UNBOUND), '其他患者的记忆不得进入本回合的模型请求')
      assert.match(body, GUARDRAIL, '注入的记忆上下文必须携带护栏文本（避免生硬/无关引用、优先临床相关回忆）')

      // 同一真实上下文在回合结束前的组装结果必须与模型请求一致（注入来自插件，而非提示词复制）。
      const assembled = contextsText(await ctx.systemPrompt.assemble({ agent, scope: agent }))
      assert.ok(assembled.includes(CLINICAL), '真实 prompt 组装必须持续注入该患者记忆')
    },
  })

  assert.equal(treatment.requests.length, 1, '处理组必须恰好产生 1 次真实模型请求')
  const userEvents = treatment.events.filter((event) => event.type === 'user/message')
  assert.ok(userEvents.length >= 1, '真实回合必须记录 user/message 事件')
  const submitted = userEvents.map((event) => textOf(event.data && event.data.content)).join('\n')
  assert.ok(submitted.includes('TREATMENT-2026-11-23'), '真实会话事件必须包含提交的用户消息正文')
  const assistantevents = treatment.events.filter((event) => event.type === 'assistant/message')
  assert.ok(assistantevents.length >= 1, '真实回合必须记录 assistant/message 事件')
  const replied = assistantevents.map((event) => textOf(event.data && event.data.message && event.data.message.content)).join('\n')
  assert.ok(replied.includes('TREATMENT-ACK'), '真实回合必须记录确定性模型回复')

  const finalRecords = listMemories(service, PATIENT_A)
  assert.ok(Array.isArray(finalRecords) && finalRecords.length === 2, '回合结束后真实存储必须保持 2 条有效记忆')
}