import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {execFile} from 'node:child_process'
import {mkdir, readdir, lstat} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {promisify} from 'node:util'
import {componentHome, snapshotSkill, resolveSkillImports} from './skill-imports.js'
import {snapshotMcp, resolveMcpImports} from './mcp-imports.js'
import {snapshotCli, resolveCliImports} from './cli-imports.js'
import {guardPath} from './paths.js'

const execFileP = promisify(execFile)
const hash = value => createHash('sha256').update(value).digest('hex')
const idOf = args => hash(JSON.stringify(args))
const stamp = () => new Date().toISOString()
const copy = value => JSON.parse(JSON.stringify(value))
const safeLog = text => String(text).replace(/https?:\/\/[^\s<>"']+/g, value => {
  try {const url = new URL(value); url.username = ''; url.password = ''; url.search = ''; url.hash = ''; return url.toString()} catch {return '[url]'}
}).replace(/((?:authorization|api[_-]?key|token|password|secret)\s*[:=]\s*)[^\s,]+/gi, '$1[redacted]').slice(-6000)
const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true
  try {process.kill(pid, 0); return true} catch (error) {return error.code !== 'ESRCH'}
}

// DSH-Med installation identity, pinned to the current native install.ts.
function nativeId(plan) {
  const d = plan.details ?? {}
  return plan.type + '-' + hash(JSON.stringify([plan.type, plan.resolvedSource, plan.profile ?? null,
    plan.destination ?? null, d.packageName ?? null, d.providerKind ?? null, d.providerPath ?? null,
    d.providerId ?? null, d.serverName ?? null, d.skill ?? null, d.entrypoint ?? null,
    d.version ?? null, d.integrity ?? null, d.sha256 ?? null, d.stripComponents ?? null])).slice(0, 24)
}

const materializePlan = plan => ({...plan, details: {...plan.details,
  ...(plan.details?.launchEntrypoint ? {entrypoint: plan.details.launchEntrypoint} : {})}})
export function planIdentity(plan) {
  const d = plan.details ?? {}
  return {installationId: nativeId(materializePlan(plan)), revision: plan.revision ?? null,
    selectedTool: d.expectedTool ?? d.selectedTool ?? d.catalogMcpTool ?? null, envRefs: [...(d.envRefs ?? [])].sort(),
    requiredEnvRefs: [...(d.requiredEnvRefs ?? [])].sort(),
    requiredArgs: d.requiredArgs ?? [], headerBindings: d.headerBindings ?? [],
    verification: plan.verification ?? null, requiresAllowUnreviewed: !!plan.requiresAllowUnreviewed}
}

async function processesIn(home, readOptional) {
  const locks = []
  for(const kind of ['mcp','cli']){
    const providerDir = join(home, 'dsh-med', 'providers', kind)
    for (const name of await readdir(providerDir).catch(error => {if (error.code !== 'ENOENT') throw error; return []})) {
      if (!name.endsWith('.dsh-med.lock')) continue
      const lock = await readOptional(join(providerDir, name))
      locks.push({name, pid: lock?.pid ?? null, alive: alive(lock?.pid)})
    }
  }
  // An interrupted parent can leave pip running after its provider lock owner
  // exits. Only return process ids; command lines never enter receipts or UI.
  try {
    const result = process.platform === 'win32'
      ? await execFileP('powershell.exe', ['-NoProfile','-NonInteractive','-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress'], {windowsHide: true, timeout: 15000, maxBuffer: 4 * 1024 * 1024})
      : await execFileP('ps', ['-eo', 'pid=,args='], {timeout: 15000, maxBuffer: 4 * 1024 * 1024})
    const normalized = resolve(home).replaceAll('\\','/').toLowerCase()
    const rows = process.platform === 'win32' ? JSON.parse(result.stdout || '[]')
      : result.stdout.trim().split('\n').map(line => {const match = line.trim().match(/^(\d+)\s+(.*)$/); return {ProcessId: Number(match?.[1]), CommandLine: match?.[2]}})
    const pids = (Array.isArray(rows) ? rows : [rows]).filter(row => row.ProcessId !== process.pid &&
      String(row.CommandLine ?? '').replaceAll('\\','/').toLowerCase().includes(normalized)).map(row => row.ProcessId)
    return {checked: true, locks, pids, active: pids.length > 0 || locks.some(lock => lock.alive)}
  } catch {return {checked: false, locks, pids: [], active: true}}
}

/** Durable jobs around the original CLI. No model loop or component installer. */
export function createInstallationJobs({root, prepare, readOptional, atomic, run, plan, parseYaml, inspectProcesses = processesIn}) {
  const directory = join(root, 'ecosystem-state', 'jobs'), active = new Map(), controlling = new Set()
  const pending = new Set(), lifecycle = new AbortController()
  let closing = false, disposal
  const closed = () => Object.assign(new Error('Component preparation Host is closing or has closed. Use the current Host before preparing, recovering or retrying a component.'), {code: 'INSTALLATION_JOBS_CLOSED', status: 409})
  const assertOpen = () => {if (closing) throw closed()}
  function admit(operation) {
    assertOpen()
    const promise = Promise.resolve().then(() => {assertOpen(); return operation()})
    pending.add(promise)
    promise.then(() => pending.delete(promise), () => pending.delete(promise))
    return promise
  }
  // Abort waiting for read-only preparation/inspection, without leaving a late
  // continuation that can dispatch an installer after disposal has completed.
  function inspect(operation) {
    assertOpen()
    return new Promise((resolve, reject) => {
      const finish = (settle, value) => {lifecycle.signal.removeEventListener('abort', abort); settle(value)}
      const abort = () => finish(reject, lifecycle.signal.reason)
      lifecycle.signal.addEventListener('abort', abort, {once: true})
      try {
        Promise.resolve(operation()).then(value => {
          try {assertOpen(); finish(resolve, value)} catch (error) {finish(reject, error)}
        }, error => finish(reject, error))
      } catch (error) {finish(reject, error)}
    })
  }
  // A write already admitted to the filesystem must finish before shutdown;
  // cancellation may prevent the next write, but never abandons an in-flight
  // atomic receipt or reports it as if it had not happened.
  async function publish(operation) {assertOpen(); const value = await operation(); assertOpen(); return value}
  const pathOf = id => {assert(/^[a-f0-9]{64}$/.test(id), 'Invalid installation operation id'); return join(directory, id + '.json')}
  const receiptOf = id => join(root, 'ecosystem-state', id + '.json')
  async function setup(readOnly = false) {
    // Local history is readable without the optional installer runtime. Do
    // not initialize CLI state or hide existing receipts during UI polling.
    if (readOnly) {
      guardPath(directory,root)
      assert((await lstat(root)).isDirectory(),'Component history root is unavailable')
      return
    }
    try {await inspect(() => prepare({signal: lifecycle.signal})); await publish(() => mkdir(directory, {recursive: true}))}
    catch (error) {if (!readOnly || error.code !== 'INSTALLATION_JOBS_CLOSED') throw error}
  }
  function persist(job) {
    const snapshot = copy(job.record)
    const pending = job.writes.then(() => atomic(pathOf(snapshot.operationId), snapshot))
    // A failed progress write must not poison cancellation/final receipt writes.
    // Its caller still receives the original failure; later writes remain serial.
    job.writes = pending.catch(() => {})
    return pending
  }
  function visible(record) {
    return {...record, elapsedMs: Math.max(0, Date.parse(record.completedAt ?? stamp()) - Date.parse(record.startedAt)),
      next: record.status === 'running' ? 'Preparation continues in the background. Poll med_cli job status, or cancel it. Continue the conversation while waiting.'
        : record.status === 'completed' ? 'Use result.skillBinding, result.mcpBinding or result.cliBinding in spec.skills, spec.mcps or spec.clis. Install the bundle, then try it in this conversation.'
          : record.status === 'binding-failed' ? 'The original preparation is not verified. Restore its original files or explicitly prepare a reviewed revision; recovery cannot accept changed source bytes. No automatic retry is allowed.'
          : record.result?.next ?? 'Recover this operation to inspect native receipts/processes before an explicit retry.'}
  }
  function unavailable(record, error) {
    const {skillBinding, mcpBinding, cliBinding, ...rest} = record
    const {skillBinding: skill, mcpBinding: mcp, cliBinding: cli, ...result} = record.result ?? {}
    const message = safeLog(error.message)
    return visible({...rest, status: 'binding-failed', preparationStatus: record.status, phase: 'binding', error: message, retryAllowed: false,
      bindingVerification: {status: 'failed', basis: 'original-frozen-receipt'},
      result: {...result, status: 'binding-failed',
        next: 'The original preparation is no longer verified. Restore its original files or explicitly prepare a reviewed revision; recovery cannot accept changed source bytes.'}})
  }
  async function verified(record) {
    if (record.status !== 'completed') return visible(record)
    try {
      const receipt = await readOptional(receiptOf(record.operationId))
      assert(receipt?.status === 'completed', 'Completed job has no completed preparation receipt')
      assert(idOf(receipt.argv) === record.operationId && receipt.argv[2] === record.entryId, 'Preparation operation identity changed')
      const selection = {entryId: record.entryId, operationId: record.operationId}
      const type = record.entryId.split(':')[0]
      assert(['mcp','cli','skill'].includes(type),'Unknown prepared component type')
      const snapshotKey = type+'Snapshot', bindingKey = type+'Binding'
      assert(receipt[snapshotKey], 'Completed preparation has no accepted component snapshot')
      if (record.result?.data) assert.deepEqual(record.result.data, receipt.data, 'Job and preparation receipt data differ')
      if (record.result?.[snapshotKey]) assert.deepEqual(record.result[snapshotKey], receipt[snapshotKey], 'Job and preparation snapshot differ')
      if (record.result?.[bindingKey]) assert.deepEqual(record.result[bindingKey], selection, 'Job binding identity changed')
      if (type === 'mcp') await resolveMcpImports(root, [selection], parseYaml)
      else if (type === 'cli') await resolveCliImports(root,[selection])
      else await resolveSkillImports(root, [selection])
      return visible({...record, result: {...receipt, ...record.result, [bindingKey]: selection},
        bindingVerification: {status: 'verified', basis: 'original-frozen-receipt', latestCatalog: false}})
    } catch (error) {return unavailable(record, error)}
  }
  async function status(id, prepared = false) {
    if (!prepared) await setup(true)
    const live = active.get(id), record = live?.record ?? await readOptional(pathOf(id))
    // A terminal status is observable only after its final receipt is durable.
    if (live && record.status !== 'running') await live.promise
    if (record) {
      if (!live && record.status !== 'completed') {
        const completed = await readOptional(receiptOf(id))
        // The CLI can finish durably before the Host writes its final job
        // record. Project that receipt only after checking the same snapshot.
        if (completed?.status === 'completed') return verified({...record, status: 'completed',
          phase: 'receipt-verified', completedAt: completed.completedAt, recovery: 'receipt-verified'})
      }
      return verified(!live && record.status === 'running' ? {...record, status: 'outcome-unknown', phase: 'interrupted'} : record)
    }
    const old = await readOptional(receiptOf(id)); assert(old, 'Unknown installation operation')
    return verified({operationId: id, entryId: old.argv?.[2], status: old.status, phase: old.status,
      startedAt: old.startedAt, completedAt: old.completedAt, result: old, log: ''})
  }
  async function list() {
    await setup(true)
    const state = join(root, 'ecosystem-state')
    const names = directory => readdir(directory).catch(error => {if (error.code !== 'ENOENT') throw error; return []})
    const ids = new Set((await names(directory)).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).map(name => name.slice(0,-5)))
    for (const name of await names(state)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
      const row = await readOptional(join(state, name))
      if (row?.argv?.[0] === 'metaharness' && row.argv[1] === 'install' && !row.argv.includes('--dry-run')) ids.add(name.slice(0,-5))
    }
    const records = []
    for (const id of ids) {
      const record = await readOptional(pathOf(id)) ?? await readOptional(receiptOf(id))
      records.push({id, startedAt: record?.startedAt})
    }
    const recent = records.sort((a,b) => String(b.startedAt).localeCompare(String(a.startedAt))).slice(0,50), results = new Array(recent.length)
    let cursor = 0
    // UI polling must not hash every historical component concurrently.
    await Promise.all(Array.from({length: Math.min(2, recent.length)}, async () => {
      for (let index; (index = cursor++) < recent.length;) results[index] = await status(recent[index].id, true)
    }))
    return results
  }
  async function start(args, exec = {}, retryId) {
    await setup(); exec.signal?.throwIfAborted()
    const argv = [...args.args]; if (!argv.includes('--json')) argv.push('--json')
    const operationId = idOf(argv)
    if (active.has(operationId)) return status(operationId)
    const previousJob = await inspect(() => readOptional(pathOf(operationId))), previousReceipt = await inspect(() => readOptional(receiptOf(operationId)))
    if (active.has(operationId)) return status(operationId)
    if (retryId) assert(retryId === operationId && previousReceipt?.status === 'retry-approved', 'Retry has no reconciled receipt')
    else if (previousJob || previousReceipt) return status(operationId)
    assert(active.size === 0, 'Another component is preparing; inspect its status before starting another installation')
    const job = {controller: new AbortController(), child: null, writes: Promise.resolve(), record: {
      operationId, entryId: argv[2], ownerSessionId: exec.agent?.session?.id ?? previousJob?.ownerSessionId ?? null,
      args: {args: argv}, status: 'running', phase: 'queued', startedAt: stamp(), log: '', result: null}}
    let ready
    job.ready = new Promise(resolve => {ready = resolve})
    active.set(operationId, job)
    try {
      await persist(job); assertOpen(); exec.signal?.throwIfAborted(); job.controller.signal.throwIfAborted()
    } catch (error) {
      try {
        if (closing || job.controller.signal.aborted) {
          job.record.status = 'outcome-unknown'; job.record.phase = 'cancelled-before-dispatch'
          job.record.error = safeLog(error.message); job.record.completedAt = stamp()
          await persist(job)
        }
      } finally {active.delete(operationId); ready()}
      throw error
    }
    // The acknowledgement ends the caller's tool call. This job has its own
    // cancellation signal and is cancelled explicitly or on Host disposal.
    const acknowledgement = visible(copy(job.record))
    job.promise = (async () => {
      try {
        assertOpen(); job.controller.signal.throwIfAborted()
        const result = await run({args: argv}, {...exec, signal: job.controller.signal,
          onPhase: phase => {if (!closing && !job.controller.signal.aborted && job.record.phase !== phase) {job.record.phase = phase; void persist(job).catch(() => {})}},
          onChild: child => {job.child = child; job.record.pid = child.pid ?? null},
          onOutput: text => {job.record.log = safeLog(job.record.log + text)}})
        job.record.result = result; job.record.status = result.status
      } catch (error) {
        const beforeDispatch = job.record.phase === 'preflight'
        job.record.status = beforeDispatch ? 'failed' : 'outcome-unknown'
        job.record.error = safeLog(error.message)
        if (beforeDispatch) job.record.result = {status:'failed', stage:'preflight', operationPerformed:false,
          executable:false, runtimeVerified:false, next:'Preparation stopped before install. Review the preflight diagnostic and retry when the prerequisite is available.'}
      }
      finally {
        job.record.phase = job.controller.signal.aborted ? 'cancelled-checking' : 'finished'
        job.record.completedAt = stamp()
        try {await persist(job)} finally {active.delete(operationId)}
      }
    })().catch(error => {job.record.status = 'outcome-unknown'; job.record.phase = 'receipt-write-failed'; job.record.error = safeLog(error.message)})
    ready()
    return acknowledgement
  }
  async function recover(id) {
    assertOpen()
    if (active.has(id)) return status(id)
    await setup(); const record = await inspect(() => status(id, true)), entryId = record.entryId
    assert(/^(skill|mcp|cli):[^\s]+$/.test(entryId), 'Recovery requires a supported installation Entry')
    const previous = await inspect(() => readOptional(receiptOf(id)))
    // Recovery checks an accepted snapshot; it never accepts new bytes or
    // silently upgrades a fixed revision after the catalog changes.
    if (previous?.status === 'completed' || record.status === 'completed' || record.preparationStatus === 'completed' ||
      previous?.mcpSnapshot || previous?.skillSnapshot || previous?.cliSnapshot || record.result?.mcpSnapshot || record.result?.skillSnapshot || record.result?.cliSnapshot) {
      return {...record, recovery: record.status === 'completed' ? 'receipt-verified' : 'accepted-snapshot-changed', retryAllowed: false}
    }
    const home = componentHome(root, entryId)
    const processes = await inspect(() => inspectProcesses(home, readOptional))
    if (processes.active) return {...record, processes, recovery: 'still-running-or-unverified', retryAllowed: false}
    const expected = await inspect(() => plan(entryId, {signal: lifecycle.signal}))
    assert(expected.status === 'planned' && expected.plan, 'Recovery preflight has no native plan')
    // Native PyPI preparation replaces its discovery entrypoint with the
    // reviewed concrete console launcher before issuing the final identity.
    const materializedPlan = materializePlan(expected.plan)
    const expectedId = nativeId(materializedPlan)
    const native = await inspect(() => readOptional(join(home, 'dsh-med', 'receipts', expectedId + '.json')))
    const identity = planIdentity(expected.plan)
    const priorResult = record.result
    // Old npm MCP plans did not record the selected Entry's tool name. An
    // adapter rejection happened before any installation dispatch or receipt.
    const rejectedBeforeDispatch = !previous && !native &&
      record.status === 'requires-native-adapter' && priorResult?.status === record.status &&
      priorResult.operationPerformed === false && priorResult.executable === false && priorResult.runtimeVerified === false &&
      priorResult.adapter?.supported === false && priorResult.adapter.scope === 'plan-only' && priorResult.data?.status === 'planned' &&
      expected.plan.type === 'mcp' && expected.plan.details?.providerKind === 'npm' &&
      typeof identity.selectedTool === 'string' && identity.selectedTool === expected.plan.details.catalogMcpTool &&
      entryId.split('/').at(-1) === identity.selectedTool
    for (const known of [previous?.plan, previous?.data?.plan, priorResult?.data?.plan].filter(Boolean)) {
      const recordedIdentity = planIdentity(known)
      if (rejectedBeforeDispatch && recordedIdentity.selectedTool === null) recordedIdentity.selectedTool = identity.selectedTool
      assert.deepEqual(recordedIdentity, identity, 'Recovery plan changed from the recorded preparation plan')
    }
    if (!native) return {...record, status: record.status === 'completed' ? 'binding-failed' : record.status,
      processes, recovery: 'incomplete', retryAllowed: record.status !== 'completed'}
    assert(native.schemaVersion === 2 && native.installationId === expectedId && nativeId(native.plan) === expectedId, 'Native recovery receipt identity mismatch')
    assert(native.plan.resolvedSource === expected.plan.resolvedSource && (native.plan.type==='cli'?native.plan.destination:native.installedPath) === expected.plan.destination, 'Native recovery source/destination mismatch')
    assert.deepEqual(planIdentity(native.plan), planIdentity(expected.plan), 'Native recovery plan changed')
    const recorded = [previous?.data, record.result?.data].filter(data => data?.status === 'installed')
    for (const data of recorded) {
      assert(data.installationId === native.installationId && data.installedPath === native.installedPath && data.plan,
        'Recorded native installation identity changed')
      assert.deepEqual(planIdentity(data.plan), planIdentity(native.plan), 'Recorded native installation plan changed')
    }
    if (recorded.length > 1) assert.deepEqual(recorded[0], recorded[1], 'Recorded native installation results differ')
    // Native CLI output can carry verificationEvidence and other non-binding
    // fields absent from its on-disk receipt. Keep that checked original output.
    const data = recorded.length ? copy(recorded[0])
      : {status: 'installed', installationId: native.installationId, installedPath: native.installedPath, plan: native.plan,
        ...(native.stages ? {stages: native.stages} : {})}
    const snapshot = entryId.startsWith('mcp:') ? {mcpSnapshot: await inspect(() => snapshotMcp(root, entryId, data, parseYaml))}
      : entryId.startsWith('cli:') ? {cliSnapshot:await inspect(()=>snapshotCli(root,entryId,data))}
      : await inspect(() => snapshotSkill(root, entryId, data)).then(({contents, ...skillSnapshot}) => ({skillSnapshot}))
    const result = {status: 'completed', exitCode: 0, operationId: id, data, ...snapshot,
      ...(snapshot.mcpSnapshot ? {mcpBinding: {entryId, operationId: id}} : snapshot.cliSnapshot ? {cliBinding:{entryId,operationId:id}} : {skillBinding: {entryId, operationId: id}}), runtimeVerified: false}
    await publish(() => atomic(receiptOf(id), {...previous, ...result, argv: record.args?.args ?? previous.argv, recoveredAt: stamp()}))
    const recovered = {...record, status: 'completed', phase: 'recovered', completedAt: stamp(), result}
    await publish(() => atomic(pathOf(id), recovered))
    return {...visible(recovered), processes, recovery: 'receipt-verified', retryAllowed: false}
  }
  async function cancel(id) {
    const job = active.get(id)
    if (!job) return {...await (closing ? status(id) : admit(() => recover(id))), cancellationRequested: false}
    if (job.cancellation) return job.cancellation
    return job.cancellation = Promise.resolve().then(async () => {
    let persistenceError
    job.record.phase = 'cancelling'
    const cancellationWrite = persist(job)
    job.controller.abort(new Error('Component preparation cancelled by user'))
    try {await cancellationWrite} catch (error) {persistenceError = error}
    // Only the live child object owned by this job can be terminated. Stored
    // pids are diagnostic and never used as kill targets after a restart.
    if (process.platform === 'win32' && job.child?.pid && job.child.exitCode === null) {
      await execFileP('taskkill.exe', ['/PID', String(job.child.pid), '/T', '/F'], {windowsHide: true, timeout: 15000}).catch(() => {})
    }
    await job.ready
    await job.promise
    if (persistenceError) throw Object.assign(new Error('Cancellation was requested, but its record could not be persisted: ' + safeLog(persistenceError.message)),
      {code:'CANCELLATION_PERSISTENCE_FAILED',operationId:id,cancellationRequested:true,outcomeUnknown:true,stage:'cancellation-persistence'})
    return {...await status(id), cancellationRequested: true}
    })
  }
  async function retry(id, exec) {
    const checked = await recover(id)
    if (checked.status === 'completed') return checked
    assert(checked.retryAllowed, 'Native processes or an unverified state prevent retry')
    const previous = await inspect(() => readOptional(receiptOf(id))), job = await inspect(() => readOptional(pathOf(id)))
    const args = job?.args ?? {args: previous.argv}
    assert(idOf(args.args) === id, 'Retry arguments changed')
    const archive = join(directory, 'attempts'); await publish(() => mkdir(archive, {recursive: true}))
    await publish(() => atomic(join(archive, id + '-' + Date.now() + '.json'), {job, previous}))
    // Retain the interrupted attempt. perform() may now invoke the native
    // installer, which reclaims its own dead locks and verifies its providers.
    await publish(() => atomic(receiptOf(id), {...previous, status: 'retry-approved', retriedAt: stamp()}))
    return start(args, exec, id)
  }
  async function control(input, exec = {}) {
    assert(input && Object.keys(input).every(key => ['action','id'].includes(key)), 'Invalid installation job controls')
    if (input.action === 'list') return {jobs: await list()}
    if (input.action !== 'status' && input.action !== 'cancel') assertOpen()
    pathOf(input.id)
    const record = await status(input.id)
    assert(!exec.agent || !record.ownerSessionId || record.ownerSessionId === exec.agent.session?.id, 'Resume the owning conversation to control this installation')
    if (input.action === 'status') return record
    assert(!controlling.has(input.id), 'This installation is already being checked or controlled')
    controlling.add(input.id)
    try {
      if (input.action === 'recover') return await admit(() => recover(input.id))
      if (input.action === 'cancel') return await cancel(input.id)
      if (input.action === 'retry') return await admit(() => retry(input.id, exec))
      throw new Error('Unsupported installation job action')
    } finally {controlling.delete(input.id)}
  }
  function dispose() {
    if (disposal) return disposal
    closing = true; lifecycle.abort(closed())
    const cancellations = []
    for (const [id, job] of active) {
      if (job.promise || job.cancellation) cancellations.push(cancel(id))
      else job.controller.abort(closed())
    }
    disposal = Promise.allSettled([...pending, ...cancellations]).then(results => {
      const errors = results.filter(result => result.status === 'rejected' && result.reason?.code !== 'INSTALLATION_JOBS_CLOSED').map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Component cancellation finished with persistence or recovery errors')
    })
    return disposal
  }
  return {signal: lifecycle.signal, start: async (args, exec) => admit(() => start(args, exec)), control, list, dispose}
}
