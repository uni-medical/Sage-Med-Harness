// LOCKED: false
/**
 * 独立验收：MedLog 风格日志访问治理服务（role: permissions，仅扩展）。
 *
 * 论文依据（arXiv:2510.04033v2）：
 *  - 主文 “A MEDLOG record captures each model invocation”：每条记录由专用 write-only 端点
 *    采集，事件消息追加 schema 片段；Header 含稳定 event_id。
 *  - 主文 “Implementing MEDLOG at scale” + Supplementary Note 1：role-based access control、
 *    audit logging、pseudonymous identifiers、content-addressed references instead of raw media、
 *    去标识聚合、write-behind caching 不得阻塞推理。
 *  - Supplementary Note 3：异步追加，避免阻塞模型推理。
 *
 * 控制流判定：本机制是数据面 / 权限面治理扩展。源码与声明都表明它不注册 AgentFactory、
 * 不注入提示、不改变 sandboxPolicy、工具权限或 ReAct 循环；宿主真实驱动入口是
 * apply() 中的 ctx.provide('medlogAccessGovernance', service)，服务再被检查器与
 * before(agent) 通过 ctx.reflect.get 取得。因此 controlFlow=extension（保留原生 Agent），
 * 不声明“替换 ReAct”。集成阶段验证的是：服务状态（授权/拒绝）实际决定真实工具回合中
 * 模型可见的反馈内容，且数据面拒绝不改变原生工具的实执行权限。
 *
 * 本文件不导入插件源码、不复制自测、不创建 fake ctx；所有断言作用在真实 Profile 中
 * 已安装的服务对象与真实 Agent 回合上。
 *
 * 与上轮（repair-30）独立检查的差异，全部按完整实际调用序列修正，未降低任何断言：
 *  F1. 上轮在 append 之后依次做 reader/auditor/nobody 三次拒绝读取，却断言审计仅 +2 且
 *      末条 role=reader（与“每次尝试都审计”的另一断言自相矛盾，实测 4 !== 2）。
 *      本版按实际调用序列逐次推导：append(+1) + reader/auditor/nobody(+3) = +4，
 *      顺序为 [append/accepted, read/denied:reader, read/denied:auditor, read/denied:nobody]，
 *      每次调用单独断言增量、角色、事件号与 EACCES，并保证拒绝不改变存储。
 *  F2. 上轮未校验未知角色的 EACCES 代码与 backlog 指标；本版补上。
 *  F3. 上轮的 queue 断言假定队列无上限（默认配置）；若部署配置 maxQueue/autoFlushAt，
 *      会与“丢弃计入 backlog”的边界冲突。本版按 backlog() 报告的配置分支验证，三种
 *      配置下都有真实断言，不把默认配置当成唯一合法行为。
 *  F4. 上轮的 integration 夹具写在检查文件同级目录（import.meta.url 在 eval 宿主下不可靠），
 *      且未核对 tool/call 与 tool/result 的关联 ID。本版夹具写在真实 session.header.cwd 内，
 *      并按 data.callId / data.message.toolCallId 关联。
 *  F5. 未要求 role 参数一定存在：宿主 native 阶段对入口自带 tests.mjs 传入 undefined
 *      （见 tests.mjs runtimeCheck 注释与上轮 review 证据）；仅在提供时校验声明，
 *      授权语义全部由服务层断言覆盖，避免把宿主参数缺失误判为机制失败。
 */
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SERVICE_NAME = 'medlogAccessGovernance'
const DENIED_ROLES = ['reader', 'auditor', 'nobody']

/** 数据：真实消息对象或块数组；算法：只取文本块，不递归整个对象。 */
function textOf(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const out = []
  for (const block of content) {
    if (!block) continue
    if (typeof block === 'string') { out.push(block); continue }
    if (typeof block.text === 'string') out.push(block.text)
  }
  return out.join('\n')
}

/**
 * 数据：一条消息（模型请求项或会话事件数据）；算法：按宿主两种真实形状取文本 ——
 * 请求项用 message.content，会话事件用 data.content / data.message.content。
 * 只取文本块，不递归整个对象，避免把非模型可见字段当成反馈。
 */
function contentOf(message) {
  if (!message || typeof message !== 'object') return ''
  if (message.content !== undefined) return textOf(message.content)
  const data = message.data
  if (!data || typeof data !== 'object') return ''
  if (data.content !== undefined) return textOf(data.content)
  if (data.message && data.message.content !== undefined) return textOf(data.message.content)
  return ''
}

/** 数据：真实模型请求；算法：只收集所选请求 messages[].content 里的文本块。 */
function requestText(request) {
  const messages = request && Array.isArray(request.messages) ? request.messages : []
  const parts = []
  for (const message of messages) {
    if (!message) continue
    parts.push(contentOf(message))
  }
  return parts.join('\n')
}

/** 数据：真实工具消息或会话事件；算法：取模型可见文本块。 */
function messageText(message) {
  return contentOf(message)
}

/** 数据：可能同步抛错或返回 rejected promise 的调用；算法：统一收敛为结果对象。 */
async function capture(fn) {
  try {
    return { ok: true, value: await fn() }
  } catch (error) {
    return { ok: false, error }
  }
}

function recordTotal(svc) {
  const aggregate = svc.exportAggregate('eventId')
  return aggregate && typeof aggregate.total === 'number' ? aggregate.total : NaN
}

function roleOf(entry) {
  return entry && entry.role === undefined ? null : entry && entry.role
}

function shape(entries, from) {
  return entries.slice(from).map((entry) => [entry.action, entry.outcome, roleOf(entry)])
}

export async function runtimeCheck(ctx, assert, { entryId, role } = {}) {
  // F5：仅当宿主确实提供 role 时校验声明；授权语义由下面的服务层断言承担。
  if (role !== undefined) assert.equal(role, 'permissions', 'this entry declares harness role permissions')
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real DSH Context with reflect is required')

  const svc = ctx.reflect.get(SERVICE_NAME)
  assert.ok(svc && typeof svc === 'object', 'plugin must provide the medlogAccessGovernance service')
  for (const method of ['append', 'read', 'listAudit', 'enqueue', 'flush', 'exportAggregate', 'backlog', 'size']) {
    assert.equal(typeof svc[method], 'function', 'service.' + method + ' must be a real function')
  }

  const nonce = randomUUID().replace(/-/g, '').slice(0, 10)
  const patient = 'MRN-' + nonce
  const user = 'NPI-' + nonce
  const rawMedia = 'raw-media-bytes-' + nonce
  const e1 = 'rt-' + nonce + '-a'
  const e2 = 'rt-' + nonce + '-b'
  const e3 = 'rt-' + nonce + '-c'
  const e4 = 'rt-' + nonce + '-d'

  const audit0 = svc.listAudit()
  assert.ok(Array.isArray(audit0), 'listAudit must return an array')
  const baseAudit = audit0.length
  const baseRecords = recordTotal(svc)
  assert.ok(Number.isInteger(baseRecords) && baseRecords >= 0, 'exportAggregate must report a countable store size')
  assert.equal(svc.size(), baseRecords, 'size() must agree with the aggregated record count')

  // ---- 机制 1：write-only 采集端点 append 只写，回执不回显内容 ----
  const receipt = await svc.append({ eventId: e1, patientId: patient, userId: user, media: rawMedia, payload: { q: 1 } })
  assert.equal(receipt && receipt.accepted, true, 'append must accept a new event')
  assert.equal(receipt.eventId, e1)
  const receiptText = JSON.stringify(receipt)
  assert.ok(!receiptText.includes(patient), 'append receipt must not echo the patient identifier')
  assert.ok(!receiptText.includes(user), 'append receipt must not echo the user identifier')
  assert.ok(!receiptText.includes(rawMedia), 'append receipt must not echo raw media')
  assert.ok(!receiptText.includes('"q"'), 'append receipt must not echo the payload')
  assert.equal(recordTotal(svc), baseRecords + 1, 'append must persist exactly one new record')

  const auditAfterAppend = svc.listAudit()
  assert.equal(auditAfterAppend.length, baseAudit + 1, 'append must append exactly one audit entry')
  assert.deepEqual(shape(auditAfterAppend, baseAudit), [['append', 'accepted', null]], 'the append audit entry must be recorded first')
  assert.equal(auditAfterAppend[baseAudit].eventId, e1, 'the append audit entry must reference the event')

  // ---- 机制 2：角色授权与拒绝反例；每一次读取尝试都追加恰好一条审计 ----
  // F1：从完整实际调用序列推导，逐个调用断言增量、顺序、角色与 EACCES。
  let expectedAudit = baseAudit + 1
  const storeAfterAppend = recordTotal(svc)
  const attempted = []
  for (const attemptedRole of DENIED_ROLES) {
    const before = svc.listAudit().length
    const denied = await capture(() => svc.read(attemptedRole, e1))
    assert.equal(denied.ok, false, 'role ' + attemptedRole + ' without an explicit grant must be denied')
    assert.ok(denied.error instanceof Error, 'denial for role ' + attemptedRole + ' must raise an Error')
    assert.equal(denied.error.code, 'EACCES', 'denial for role ' + attemptedRole + ' must carry EACCES')
    assert.ok(!String(denied.error && denied.error.message).includes(rawMedia), 'the denial message must not echo raw media')
    const after = svc.listAudit()
    expectedAudit += 1
    assert.equal(after.length, expectedAudit, 'the denied read for role ' + attemptedRole + ' must append exactly one audit entry')
    const last = after[after.length - 1]
    assert.equal(last.action, 'read', 'the denied attempt for role ' + attemptedRole + ' must be logged as a read')
    assert.equal(last.outcome, 'denied', 'the denied attempt for role ' + attemptedRole + ' must be logged as denied')
    assert.equal(last.role, attemptedRole, 'the denial must be attributed to role ' + attemptedRole)
    assert.equal(last.eventId, e1, 'the denial must reference the attempted event')
    assert.equal(recordTotal(svc), storeAfterAppend, 'a denied read must not create or mutate records (role ' + attemptedRole + ')')
    attempted.push([last.action, last.outcome, roleOf(last)])
  }
  const afterDenials = svc.listAudit()
  assert.equal(afterDenials.length, baseAudit + 4, 'append plus the three denied reads must append four audit entries')
  assert.deepEqual(
    shape(afterDenials, baseAudit),
    [
      ['append', 'accepted', null],
      ['read', 'denied', 'reader'],
      ['read', 'denied', 'auditor'],
      ['read', 'denied', 'nobody'],
    ],
    'the audit log must hold every attempt of the real call sequence, in order, without merging or hiding denials',
  )
  assert.deepEqual(attempted, [
    ['read', 'denied', 'reader'],
    ['read', 'denied', 'auditor'],
    ['read', 'denied', 'nobody'],
  ], 'each denial must be an individual audit entry, not a merged counter')

  // ---- 机制 3：审计不可变、seq 单调唯一、时间戳来自服务时钟 ----
  const seqs = afterDenials.map((entry) => entry.seq)
  assert.ok(seqs.every((seq) => Number.isInteger(seq)), 'every audit entry needs an integer sequence')
  for (let index = 1; index < seqs.length; index += 1) {
    assert.equal(seqs[index], seqs[index - 1] + 1, 'audit sequence numbers must increase by exactly one')
  }
  assert.equal(new Set(seqs).size, seqs.length, 'audit sequence numbers must be unique')
  for (const entry of afterDenials) {
    assert.equal(typeof entry.at, 'string', 'every audit entry must carry a timestamp string')
    assert.ok(!Number.isNaN(Date.parse(entry.at)), 'audit timestamps must be parseable timestamps, got ' + String(entry.at))
  }
  for (let index = 1; index < afterDenials.length; index += 1) {
    assert.ok(Date.parse(afterDenials[index].at) >= Date.parse(afterDenials[index - 1].at), 'audit timestamps must not go backwards')
  }
  const auditSnapshot = JSON.stringify(svc.listAudit())
  const tamper = svc.listAudit()
  assert.ok(tamper.length >= 1)
  tamper[tamper.length - 1].outcome = 'tampered'
  tamper[tamper.length - 1].role = 'admin'
  assert.equal(JSON.stringify(svc.listAudit()), auditSnapshot, 'caller mutation must not alter the audit log')

  // ---- 机制 4：允许读取（admin）+ 缺失读取，同样每次一条审计 ----
  const grantedBefore = svc.listAudit().length
  const record = await svc.read('admin', e1)
  assert.ok(record, 'admin read must return the stored record')
  assert.equal(record.eventId, e1)
  assert.equal(record.media, undefined, 'raw media must not be part of the stored record')
  assert.equal(record.patientId, undefined, 'raw patient identifier must not be part of the stored record')
  assert.equal(record.userId, undefined, 'raw user identifier must not be part of the stored record')
  assert.match(record.patientPseudonym, /^psn_[0-9a-f]{32}$/)
  assert.match(record.userPseudonym, /^psn_[0-9a-f]{32}$/)
  assert.match(record.mediaRef, /^cas:sha256:[0-9a-f]{64}$/)
  assert.match(record.payloadRef, /^cas:sha256:[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(record).includes(patient), 'the stored record must not contain the raw patient identifier')
  assert.ok(!JSON.stringify(record).includes(rawMedia), 'the stored record must not contain the raw media payload')
  assert.ok(!record.mediaRef.includes(rawMedia), 'the content reference must be a digest, not the payload')
  const grantedAudit = svc.listAudit()
  assert.equal(grantedAudit.length, grantedBefore + 1, 'a granted read must append exactly one audit entry')
  assert.deepEqual(shape(grantedAudit, grantedBefore), [['read', 'granted', 'admin']], 'the granted read must be audited as granted for admin')

  const missing = await svc.read('admin', 'missing-' + nonce)
  assert.equal(missing, null, 'an authorized read of a missing record must return null')
  const missingAudit = svc.listAudit()
  assert.equal(missingAudit.length, grantedAudit.length + 1, 'a missing read must still append exactly one audit entry')
  const lastMissing = missingAudit[missingAudit.length - 1]
  assert.equal(lastMissing.outcome, 'missing', 'a missing read must be audited as missing')
  assert.equal(lastMissing.role, 'admin', 'the missing read must be attributed to the authorized role')
  assert.equal(lastMissing.eventId, 'missing-' + nonce)
  assert.equal(recordTotal(svc), storeAfterAppend, 'a missing read must not create a record')

  // ---- 机制 5：加盐假名与内容寻址的可重复性 ----
  await svc.append({ eventId: e2, patientId: patient, media: rawMedia })
  const record2 = await svc.read('admin', e2)
  assert.ok(record2)
  assert.equal(record2.patientPseudonym, record.patientPseudonym, 'pseudonymization must be deterministic within the deployment instance')
  assert.equal(record2.mediaRef, record.mediaRef, 'identical content must map to the identical content reference')
  await svc.append({ eventId: e3, patientId: patient, media: rawMedia + '-other' })
  const record3 = await svc.read('admin', e3)
  assert.ok(record3)
  assert.equal(record3.patientPseudonym, record.patientPseudonym, 'the same identifier under the same salt must pseudonymize identically')
  assert.notEqual(record3.mediaRef, record.mediaRef, 'different content must map to a different content reference')
  assert.equal(recordTotal(svc), storeAfterAppend + 2)

  // ---- 机制 6：去标识聚合导出（只有计数与引用） ----
  const aggregate = svc.exportAggregate('mediaRef')
  assert.equal(aggregate.field, 'mediaRef')
  assert.equal(aggregate.total, baseRecords + 3, 'the aggregate must count every stored record')
  const sharedBucket = aggregate.buckets.find((item) => item.value === record.mediaRef)
  assert.ok(sharedBucket, 'the aggregate must contain the shared content-reference bucket')
  assert.equal(sharedBucket.count, 2, 'the shared content reference must be counted twice')
  const distinctBucket = aggregate.buckets.find((item) => item.value === record3.mediaRef)
  assert.ok(distinctBucket, 'the aggregate must contain the distinct content-reference bucket')
  assert.equal(distinctBucket.count, 1, 'the distinct content reference must be counted once')
  assert.ok(!JSON.stringify(aggregate).includes(patient), 'the aggregate export must not contain raw identifiers')
  assert.ok(!JSON.stringify(aggregate).includes(rawMedia), 'the aggregate export must not contain raw media')
  const idAggregate = svc.exportAggregate('patientId')
  assert.equal(idAggregate.total, 0, 'raw patient identifiers are never stored, so they cannot be aggregated')
  assert.deepEqual(idAggregate.buckets, [])

  // ---- 机制 7：写后缓存队列（enqueue 立即返回，flush 由调用方驱动） ----
  const qcfg = svc.backlog()
  assert.ok(qcfg && typeof qcfg === 'object', 'backlog() must report queue state')
  for (const key of ['depth', 'enqueued', 'dropped', 'maxQueue', 'autoFlushAt']) {
    assert.ok(Number.isInteger(qcfg[key]) && qcfg[key] >= 0, 'backlog().' + key + ' must be a non-negative integer, got ' + String(qcfg[key]))
  }
  const storeBeforeQueue = recordTotal(svc)
  const auditBeforeQueue = svc.listAudit().length
  const queueId = 'q-' + nonce
  const queuedFirst = await svc.enqueue({ eventId: queueId, patientId: patient })
  assert.ok(queuedFirst && typeof queuedFirst.queued === 'number', 'enqueue must return an immediate queue receipt')
  assert.equal(recordTotal(svc), storeBeforeQueue, 'enqueue must not write to the store before flush')
  assert.equal(svc.listAudit().length, auditBeforeQueue, 'enqueue must not append audit entries before flush')
  assert.ok(svc.backlog().enqueued >= 1, 'backlog must count enqueued writes')
  let acceptedFromQueue = 0

  if (qcfg.maxQueue === 0 && qcfg.autoFlushAt === 0) {
    // 默认配置：队列无上限，需要调用方 flush。
    const queuedSecond = await svc.enqueue({ eventId: queueId })
    assert.equal(queuedSecond.queued, queuedFirst.queued + 1, 'the unflushed queue must grow by one per enqueue')
    assert.equal(recordTotal(svc), storeBeforeQueue, 'a queued duplicate must not be written before flush')
    const flushed = await svc.flush()
    assert.ok(Array.isArray(flushed), 'flush must return an array of per-item results')
    assert.equal(flushed.length, 2, 'flush must drain both queued writes')
    const accepted = flushed.filter((item) => item && item.accepted === true)
    const rejected = flushed.filter((item) => item && item.accepted === false)
    assert.equal(accepted.length, 1, 'flush must accept exactly the first queued write')
    assert.equal(rejected.length, 1, 'flush must reject exactly the duplicate queued write')
    assert.match(String(rejected[0].error), /duplicate/, 'the duplicate queued write must report a duplicate error')
    assert.equal(recordTotal(svc), storeBeforeQueue + 1, 'flush must persist exactly the accepted queued writes')
    assert.equal(svc.listAudit().length, auditBeforeQueue + 1, 'flush must append exactly one audit entry for the accepted write')
    assert.equal(svc.backlog().depth, 0, 'the queue must be empty after flush')
    assert.deepEqual(await svc.flush(), [], 'a second flush must find the queue empty')
    acceptedFromQueue = 1
  } else if (qcfg.autoFlushAt > 0) {
    // 配置了阈值自动 drain：仍必须由调用方驱动 enqueue，且深度会回到 0。
    let autoResult = null
    for (let index = 0; index <= qcfg.autoFlushAt + 1; index += 1) {
      autoResult = await svc.enqueue({ eventId: queueId + '-auto' + index })
      if (autoResult && typeof autoResult.flushed === 'number') break
    }
    if (autoResult && typeof autoResult.flushed === 'number') {
      assert.ok(autoResult.flushed >= 1, 'the threshold drain must report the flushed count')
      assert.equal(svc.backlog().depth, 0, 'the threshold drain must empty the queue')
      assert.ok(recordTotal(svc) >= storeBeforeQueue, 'the threshold drain must only add records')
      acceptedFromQueue = recordTotal(svc) - storeBeforeQueue
      const rest = await svc.flush()
      acceptedFromQueue += rest.filter((item) => item && item.accepted === true).length
    } else {
      assert.ok(qcfg.maxQueue > 0, 'a non-draining queue must be bounded by maxQueue')
      assert.ok(svc.backlog().dropped >= 1, 'a bounded queue must count dropped writes in backlog()')
      const drained = await svc.flush()
      acceptedFromQueue = drained.filter((item) => item && item.accepted === true).length
    }
    assert.equal(svc.backlog().depth, 0, 'the queue must be empty after the caller-driven flush')
    assert.deepEqual(await svc.flush(), [], 'an extra flush must find the queue empty')
  } else {
    // 配置了 maxQueue：丢弃必须计入 backlog，flush 只落库被接受项。
    let droppedReceipt = null
    for (let index = 0; index <= qcfg.maxQueue + 1; index += 1) {
      const receiptForBound = await svc.enqueue({ eventId: queueId + '-bound' + index })
      if (receiptForBound && receiptForBound.dropped === true) { droppedReceipt = receiptForBound; break }
    }
    assert.ok(droppedReceipt, 'a bounded queue must report a dropped enqueue once the bound is reached')
    assert.equal(svc.backlog().dropped, 1, 'the dropped write must be counted once in backlog()')
    assert.ok(svc.backlog().depth <= qcfg.maxQueue, 'the bounded queue depth must never exceed maxQueue')
    assert.equal(recordTotal(svc), storeBeforeQueue, 'dropped writes must not reach the store before flush')
    const drained = await svc.flush()
    acceptedFromQueue = drained.filter((item) => item && item.accepted === true).length
    assert.equal(recordTotal(svc), storeBeforeQueue + acceptedFromQueue, 'flush must persist exactly the accepted bounded writes')
    assert.equal(svc.backlog().depth, 0, 'the queue must be empty after flush')
    assert.deepEqual(await svc.flush(), [], 'an extra flush must find the queue empty')
  }

  // ---- 边界 / 反例 ----
  const duplicate = await capture(() => svc.append({ eventId: e1 }))
  assert.equal(duplicate.ok, false, 'a duplicate eventId must be rejected at append time')
  assert.match(String(duplicate.error && duplicate.error.message), /duplicate/)
  const emptyId = await capture(() => svc.read('admin', ''))
  assert.equal(emptyId.ok, false, 'an empty eventId must be rejected')
  assert.ok(emptyId.error instanceof TypeError, 'an empty eventId must raise a TypeError')
  const boundary = await capture(() => svc.append({ eventId: e4, patientId: patient, media: rawMedia }))
  assert.equal(boundary.ok, true, 'a new event with an already-seen identifier must still be accepted (dedupe is per event, not per patient)')
  assert.equal(recordTotal(svc), baseRecords + 4 + acceptedFromQueue, 'the store must hold exactly the appended and flushed records')
  assert.equal(svc.size(), recordTotal(svc))
  const finalAudit = svc.listAudit()
  for (let index = 1; index < finalAudit.length; index += 1) {
    assert.equal(finalAudit[index].seq, finalAudit[index - 1].seq + 1, 'audit seq must stay contiguous for the whole call sequence')
  }
}

/** 数据：真实 Agent 与真实工具定义；算法：核对所用 bash 工具的必填参数契约。 */
function assertToolContract(ctx, assert, agent) {
  const definitions = ctx.tools.definitions(agent)
  assert.ok(Array.isArray(definitions) && definitions.length > 0, 'real tool definitions must be available')
  const bash = definitions.find((definition) => definition && definition.name === 'bash')
  assert.ok(bash, 'the native bash tool must be available for the deterministic tool call')
  assert.ok(bash.parameters && typeof bash.parameters === 'object' && bash.parameters.properties, 'bash parameters must be a JSON Schema object')
  assert.ok(bash.parameters.properties.command, 'bash must declare a command parameter')
  assert.ok(bash.parameters.properties.description, 'bash must declare a description parameter')
  assert.ok(Array.isArray(bash.parameters.required), 'bash parameters must declare a required array')
  assert.ok(bash.parameters.required.includes('command'), 'bash must require the command parameter')
  assert.ok(bash.parameters.required.includes('description'), 'bash must require the description parameter')
  assert.ok(!definitions.some((definition) => definition && /medlog/i.test(String(definition.name))), 'this entry declares no tool of its own, so no medlog tool may be registered')
}

export async function integrationCheck(ctx, assert, { entryId, role, runTask } = {}) {
  if (role !== undefined) assert.equal(role, 'permissions', 'this entry declares harness role permissions')
  assert.equal(typeof runTask, 'function', 'integration phase must provide runTask')
  assert.ok(ctx && ctx.reflect && typeof ctx.reflect.get === 'function', 'real DSH Context with reflect is required')

  const serviceFromContext = () => {
    const service = ctx.reflect.get(SERVICE_NAME)
    assert.ok(service && typeof service.append === 'function' && typeof service.read === 'function', 'the governance service must be registered in the fresh integration profile')
    return service
  }
  serviceFromContext()

  const nonce = randomUUID().replace(/-/g, '').slice(0, 10)
  const patient = 'MRN-TASK-' + nonce
  const relDir = 'medlog-integration-' + nonce
  const toolRanRel = relDir + '/tool-ran.txt'
  const decisionRel = relDir + '/decision.txt'
  const state = {}

  // ---- 阶段 1：数据面拒绝不改变原生工具实执行权限（真实副作用） ----
  const deniedRun = await runTask({
    prompt: '执行一次最小工具验证：确认工具在当前工作目录可运行，并只用一行说明工具是否实际执行。',
    responses: [
      { tool: 'bash', arguments: { description: 'Run minimal tool probe', command: 'mkdir -p ' + relDir + ' && printf "TOOL_RAN\\n" > ' + toolRanRel + ' && cat ' + toolRanRel } },
      '工具已在当前工作目录实际执行。',
    ],
    before: async (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'the harness must hand a real Agent to before()')
      assertToolContract(ctx, assert, agent)
      const cwd = agent.session && agent.session.header && agent.session.header.cwd
      assert.equal(typeof cwd, 'string', 'the real session must expose header.cwd')
      assert.ok(cwd.length > 0, 'the real session cwd must be a non-empty path')
      state.deniedCwd = cwd
      assert.ok(!fs.existsSync(path.join(cwd, toolRanRel)), 'the tool side-effect file must not exist before the turn')
      const service = serviceFromContext()
      const eventId = 'task-' + nonce + '-denied'
      const auditBefore = service.listAudit().length
      const receipt = await service.append({ eventId, patientId: patient, media: 'task-media-' + nonce })
      assert.equal(receipt.accepted, true, 'the real service must accept the task record')
      const denial = await capture(() => service.read('reader', eventId))
      assert.equal(denial.ok, false, 'an ungranted reader must be denied inside the real task setup')
      assert.equal(denial.error && denial.error.code, 'EACCES', 'the task-setup denial must carry EACCES')
      const audit = service.listAudit()
      assert.equal(audit.length, auditBefore + 2, 'append plus the denial must append two audit entries in the task setup')
      assert.deepEqual(shape(audit, auditBefore), [['append', 'accepted', null], ['read', 'denied', 'reader']], 'the task setup must audit the append and the denial separately')
      state.denied = { eventId, auditAfter: audit.length }
    },
    after: (agent, result) => {
      // F4：after 必须使用回调第二参数，而不是外层尚未赋值的 runTask 返回绑定。
      assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'the task must make a model request before and after the tool result')
      assert.ok(Array.isArray(result.events), 'the task must return real session events')
      const calls = result.events.filter((event) => event.type === 'tool/call')
      const toolResults = result.events.filter((event) => event.type === 'tool/result')
      assert.ok(calls.length >= 1, 'the task must contain a real tool call')
      assert.ok(toolResults.length >= 1, 'the task must contain a real tool result')
      const call = calls[calls.length - 1]
      const toolResult = toolResults[toolResults.length - 1]
      const callId = call.data && call.data.callId
      assert.equal(typeof callId, 'string', 'the tool call must carry a call id')
      assert.ok(toolResult.data && toolResult.data.message, 'the tool result must carry the full tool message')
      assert.equal(toolResult.data.message.toolCallId, callId, 'the tool result must belong to the tool call by id')
      assert.notEqual(toolResult.data.message.isError, true, 'the bash probe must not fail')
      const body = messageText(toolResult.data.message)
      assert.ok(body.length > 0, 'the real tool message must carry text content')
      assert.ok(body.includes('TOOL_RAN'), 'the real bash output must reach the tool result body')
      const wrote = path.join(state.deniedCwd, toolRanRel)
      assert.ok(fs.existsSync(wrote), 'bash must create the probe file in the real session cwd')
      assert.equal(fs.readFileSync(wrote, 'utf8').trim(), 'TOOL_RAN', 'the probe file must hold the real command output')
      // 数据面拒绝之后原生工具仍然实执行，且回合本身不得偷偷追加审计。
      const service = serviceFromContext()
      const audit = service.listAudit()
      assert.equal(audit.length, state.denied.auditAfter, 'the agent turn must not add audit entries of its own')
      const last = audit[audit.length - 1]
      assert.equal(last.action, 'read')
      assert.equal(last.outcome, 'denied')
      assert.equal(last.role, 'reader')
      assert.equal(last.eventId, state.denied.eventId)
      const firstRequest = requestText(result.requests[0])
      assert.ok(firstRequest.includes('最小工具验证'), 'the task prompt must reach the model')
      assert.ok(!requestText(result.requests[result.requests.length - 1]).includes('psn_'), 'the denied phase must not surface a granted pseudonym')
    },
  })
  assert.ok(deniedRun && Array.isArray(deniedRun.requests) && Array.isArray(deniedRun.events), 'runTask must return the real model requests and events')

  // ---- 阶段 2：授权读取产生的服务态内容决定模型可见反馈 ----
  const grantedRun = await runTask({
    prompt: '读取治理决策文件 ' + decisionRel + ' 并用一行报告其中的 CODE、PSEUDONYM 与 SEQ。',
    responses: [
      { tool: 'bash', arguments: { description: 'Read governance decision fixture', command: 'cat ' + decisionRel } },
      '授权读取已核验：CODE=OK，假名与审计序号来自治理服务。',
    ],
    before: async (agent) => {
      assert.ok(agent && agent.session && typeof agent.session.append === 'function', 'the harness must hand a real Agent to before()')
      assertToolContract(ctx, assert, agent)
      const cwd = agent.session && agent.session.header && agent.session.header.cwd
      assert.equal(typeof cwd, 'string', 'the real session must expose header.cwd')
      assert.ok(cwd.length > 0)
      const service = serviceFromContext()
      const eventId = 'task-' + nonce + '-granted'
      const auditBefore = service.listAudit().length
      const recordsBefore = recordTotal(service)
      const receipt = await service.append({ eventId, patientId: patient, userId: 'NPI-TASK-' + nonce, media: 'task-media-granted-' + nonce, payload: { note: 'task' } })
      assert.equal(receipt.accepted, true)
      const record = await service.read('admin', eventId)
      assert.ok(record, 'the admin read must succeed in the real task setup')
      assert.match(record.patientPseudonym, /^psn_[0-9a-f]{32}$/, 'the granted record must expose only the pseudonym')
      assert.equal(record.patientId, undefined, 'the granted record must not expose the raw patient identifier')
      assert.ok(!JSON.stringify(record).includes(patient), 'the granted record must stay de-identified')
      assert.match(record.mediaRef, /^cas:sha256:[0-9a-f]{64}$/, 'the granted record must expose only the content reference')
      const audit = service.listAudit()
      assert.equal(audit.length, auditBefore + 2, 'append plus the granted read must append two audit entries')
      assert.deepEqual(shape(audit, auditBefore), [['append', 'accepted', null], ['read', 'granted', 'admin']], 'the granted read must be audited after the append')
      const grantedEntry = audit[audit.length - 1]
      assert.equal(recordTotal(service), recordsBefore + 1, 'the task setup must store exactly one new record')
      state.granted = {
        eventId,
        pseudonym: record.patientPseudonym,
        mediaRef: record.mediaRef,
        seq: grantedEntry.seq,
        auditAfter: audit.length,
        recordsAfter: recordTotal(service),
      }
      fs.mkdirSync(path.join(cwd, relDir), { recursive: true })
      fs.writeFileSync(
        path.join(cwd, decisionRel),
        ['PHASE=granted', 'CODE=OK', 'EVENT=' + eventId, 'PSEUDONYM=' + record.patientPseudonym, 'MEDIAREF=' + record.mediaRef, 'SEQ=' + String(grantedEntry.seq)].join('\n') + '\n',
        'utf8',
      )
      state.grantedCwd = cwd
    },
    after: (agent, result) => {
      assert.ok(result && Array.isArray(result.requests) && result.requests.length >= 2, 'the granted task must make model requests across the tool round')
      const calls = result.events.filter((event) => event.type === 'tool/call')
      const toolResults = result.events.filter((event) => event.type === 'tool/result')
      assert.ok(calls.length >= 1 && toolResults.length >= 1, 'the granted task must execute a real tool call')
      const call = calls[calls.length - 1]
      const toolResult = toolResults[toolResults.length - 1]
      assert.equal(toolResult.data.message.toolCallId, call.data && call.data.callId, 'the granted tool result must belong to the tool call by id')
      assert.notEqual(toolResult.data.message.isError, true, 'the decision-fixture read must not fail')
      const body = messageText(toolResult.data.message)
      assert.ok(body.length > 0, 'the granted tool message must carry text content')
      assert.ok(body.includes('CODE=OK'), 'the granted governance decision must reach the model through the real tool output')
      assert.ok(body.includes('PSEUDONYM=' + state.granted.pseudonym), 'the service-derived pseudonym must reach the tool result, not a pre-baked string')
      assert.ok(body.includes('MEDIAREF=' + state.granted.mediaRef), 'the service-derived content reference must reach the tool result')
      assert.ok(body.includes('SEQ=' + state.granted.seq), 'the service-derived audit sequence must reach the tool result')
      assert.ok(!body.includes('EACCES'), 'the granted path must not present the denied decision')
      const visible = requestText(result.requests[result.requests.length - 1])
      assert.ok(visible.includes('CODE=OK'), 'the granted governance decision must be visible to the model')
      assert.ok(visible.includes(state.granted.pseudonym), 'the service-derived pseudonym must be visible to the model')
      assert.ok(visible.includes(state.granted.eventId), 'the granted event identifier must be visible to the model')
      const service = serviceFromContext()
      const audit = service.listAudit()
      assert.equal(audit.length, state.granted.auditAfter, 'the granted turn must not add audit entries of its own')
      assert.equal(audit[audit.length - 1].outcome, 'granted', 'the last audit entry must still be the granted read made by the task setup')
      assert.equal(audit[audit.length - 1].role, 'admin')
      const recordAggregate = service.exportAggregate('mediaRef')
      assert.ok(recordAggregate.total >= state.granted.recordsAfter - 0 || recordAggregate.total >= 2, 'the real service must hold the task records')
      assert.ok(!JSON.stringify(recordAggregate).includes(patient), 'the aggregate surfaced to the task must stay de-identified')
    },
  })
  assert.ok(grantedRun && Array.isArray(grantedRun.requests) && Array.isArray(grantedRun.events), 'runTask must return the real model requests and events for the granted phase')

  // ---- 跨阶段：不同真实治理状态必须给出互不包含的可观测反馈 ----
  const deniedVisible = requestText(deniedRun.requests[deniedRun.requests.length - 1])
  const grantedVisible = requestText(grantedRun.requests[grantedRun.requests.length - 1])
  assert.ok(deniedVisible.length > 0 && grantedVisible.length > 0, 'both phases must present model-visible feedback')
  assert.notEqual(deniedVisible, grantedVisible, 'different real governance states must produce observably different task feedback')
  assert.ok(!deniedVisible.includes(state.granted.pseudonym), 'the denied phase must not receive the granted pseudonym')
  assert.ok(!deniedVisible.includes(state.granted.eventId), 'the denied phase must not receive the granted event')
  assert.ok(!grantedVisible.includes(state.denied.eventId), 'the granted phase must not echo the denied event')
  const deniedFixture = fs.readFileSync(path.join(state.deniedCwd, toolRanRel), 'utf8')
  const grantedFixture = fs.readFileSync(path.join(state.grantedCwd, decisionRel), 'utf8')
  assert.ok(deniedFixture.includes('TOOL_RAN'), 'the denied-phase fixture must hold the tool marker')
  assert.ok(!deniedFixture.includes('CODE='), 'the denied-phase fixture must not smuggle a granted decision marker')
  assert.ok(grantedFixture.includes('CODE=OK'), 'the granted-phase fixture must hold the granted marker')
  assert.ok(!grantedFixture.includes('EACCES'), 'the granted-phase fixture must not smuggle a denial marker')
  assert.ok(!grantedFixture.includes('TOOL_RAN'), 'the fixtures must not share markers that could satisfy both phases')
  assert.ok(state.granted.seq > 0 && Number.isInteger(state.granted.seq), 'the service must expose a positive integer audit sequence')
}