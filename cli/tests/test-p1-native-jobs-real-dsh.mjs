import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import fsSync from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { createInstallationJobs } from '../../integrations/shusheng-qingnang/lib/creator/installation-jobs.js'
import { scopedExecution } from '../../integrations/shusheng-qingnang/lib/creator/tools.js'

const execFileP = promisify(execFile)
const THIS_FILE = fileURLToPath(import.meta.url)
const DSH_DESKTOP_EXE = process.env.DSH_DESKTOP_EXE || 'C:\\Program Files\\DSH Desktop\\DSH Desktop.exe'
const DSH_ASAR_ROOT = process.env.DSH_ASAR_ROOT || 'C:/Program Files/DSH Desktop/resources/app.asar'

const isRunningUnderElectronNode = Boolean(process.versions.electron)

async function loadRealDshModules() {
  const pkgPath = `${DSH_ASAR_ROOT}/node_modules/@deepseek-ai/dsh/package.json`
  const jobsPkgPath = `${DSH_ASAR_ROOT}/node_modules/@deepseek-ai/dsh-jobs-local/package.json`
  const toolJobsPkgPath = `${DSH_ASAR_ROOT}/node_modules/@deepseek-ai/dsh-tool-jobs/package.json`
  const dshVersion = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8')).version
  const jobsLocalVersion = JSON.parse(fsSync.readFileSync(jobsPkgPath, 'utf8')).version
  const toolJobsVersion = JSON.parse(fsSync.readFileSync(toolJobsPkgPath, 'utf8')).version

  const modUrl = rel => pathToFileURL(`${DSH_ASAR_ROOT}/${rel}`).href
  const { Context } = await import(modUrl('node_modules/@deepseek-ai/cordis/lib/index.js'))
  const { LocalJobRegistry } = await import(modUrl('node_modules/@deepseek-ai/dsh-jobs-local/lib/index.js'))
  const toolJobs = await import(modUrl('node_modules/@deepseek-ai/dsh-tool-jobs/lib/index.js'))
  const { LocalFileSystem } = await import(modUrl('node_modules/@deepseek-ai/dsh-fs-local/lib/index.js'))
  return { dshVersion, jobsLocalVersion, toolJobsVersion, Context, LocalJobRegistry, toolJobs, LocalFileSystem }
}

async function createRealJobsHost({ Context, LocalJobRegistry, toolJobs, maxConcurrentJobsPerOwner = 4, attachToolJobs = true, eventLogPath }) {
  const ctx = new Context()
  const registeredTools = new Map()
  const agentsMap = new Map()
  const sessionEvents = []

  ctx.provide('logger')
  ctx.logger = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} }
  ctx.provide('agents')
  ctx.agents = { get: id => agentsMap.get(id) }
  ctx.provide('tools')
  ctx.tools = {
    register(def) {
      registeredTools.set(def.name, def)
      return () => registeredTools.delete(def.name)
    },
  }
  ctx.provide('systemPrompt')
  ctx.systemPrompt = {
    getSectionOrder: () => 50,
    section: () => () => {},
  }

  const fibers = []
  fibers.push(ctx.plugin(LocalJobRegistry, {
    maxConcurrentJobsPerOwner,
    retainBytes: 256 * 1024,
    settledRetainBytes: 256 * 1024,
    pumpPollMs: 50,
  }))
  if (attachToolJobs) {
    fibers.push(ctx.plugin(toolJobs, {
      waitTimeoutMs: 5000,
      maxWaitTimeoutMs: 15000,
      completionDelivery: 'quiet',
      inlineOutputBytes: 0,
    }))
  }
  await Promise.all(fibers.map(f => f.await()))
  const stop = async () => {
    for (const f of [...fibers].reverse()) {
      await (f.dispose?.() ?? f._unload?.())
    }
  }

  let seq = 1
  const createLiveAgent = sessionId => {
    const agentCtx = ctx.extend({})
    const inbox = { nextStep: [], remove: () => {}, push: () => {} }
    const session = {
      id: sessionId,
      append(type, data) {
        const record = { seq: seq++, ts: new Date().toISOString(), sessionId, type, data }
        sessionEvents.push(record)
        if (eventLogPath) {
          fsSync.appendFileSync(eventLogPath, JSON.stringify(record) + '\n', 'utf8')
        }
      },
    }
    const agent = {
      id: sessionId,
      session,
      ctx: agentCtx,
      status: 'busy',
      inbox,
      followup: () => {},
    }
    agentsMap.set(sessionId, agent)
    return agent
  }

  return { ctx, stop, registeredTools, agentsMap, sessionEvents, createLiveAgent }
}

if (!isRunningUnderElectronNode) {
  test('P1-3 (Real Desktop 0.13.2 / Harness 0.2.2-alpha.2 delegate): run native job ownership & admission suite under Electron-as-Node', async t => {
    if (!fsSync.existsSync(DSH_DESKTOP_EXE)) {
      t.skip(`DSH Desktop not found at ${DSH_DESKTOP_EXE}`)
      return
    }
    const childEnv = { ...process.env, ELECTRON_RUN_AS_NODE: '1', P1_REAL_DSH_DIRECT: '1' }
    delete childEnv.NODE_TEST_CONTEXT
    const { stdout, stderr } = await execFileP(
      DSH_DESKTOP_EXE,
      [THIS_FILE],
      {
        env: childEnv,
        windowsHide: true,
        timeout: 60000,
      },
    )
    assert.match(stdout, /P1-3_REAL_DSH_OK/, `Real DSH native jobs test failed:\n${stdout}\n${stderr}`)
  })
} else if (process.env.P1_REAL_DSH_DIRECT === '1') {
  runRealDshNativeJobsSuite()
    .then(() => { console.log('P1-3_REAL_DSH_OK') })
    .catch(err => { console.error(err); process.exit(1) })
} else {
  test('P1-3: Real Desktop 0.13.2 LocalJobRegistry & dsh-tool-jobs enforce session ownership, post-admission JobSpec.run, matching job_output & raw events, cancellation consistency, and zero dispatch on rejection', runRealDshNativeJobsSuite)
}

async function runRealDshNativeJobsSuite() {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p1-item3-real-dsh-'))
    const eventLogPath = process.env.P1_REAL_DSH_EVENT_LOG || path.join(tmp, 'real-dsh-jobs.events.jsonl')
    await fs.mkdir(path.dirname(eventLogPath), { recursive: true })
    await fs.writeFile(eventLogPath, '', 'utf8')
    try {
      const mods = await loadRealDshModules()
      assert.equal(mods.dshVersion, '0.2.2-alpha.2')
      assert.equal(mods.jobsLocalVersion, '0.2.2-alpha.2')
      assert.equal(mods.toolJobsVersion, '0.2.2-alpha.2')

      // --- Part A: Admitted install, job_output receipt consistency, raw job/registered & job/settled events, cross-session isolation, and both cancellation paths ---
      const host = await createRealJobsHost({ ...mods, maxConcurrentJobsPerOwner: 1, attachToolJobs: true, eventLogPath })
      const ownerSessionId = 'sess-p1-real-owner'
      const otherSessionId = 'sess-p1-other-session'
      const ownerAgent = host.createLiveAgent(ownerSessionId)
      const otherAgent = host.createLiveAgent(otherSessionId)

      await fs.mkdir(path.join(tmp, 'ecosystem-state'), { recursive: true })
      const readOptional = async p => { try { return JSON.parse(await fs.readFile(p, 'utf8')) } catch { return null } }
      const atomic = async (p, v) => { await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, JSON.stringify(v, null, 2)) }

      let dispatchedCount = 0
      const pendingResolvers = new Map()
      const abortedSignals = new Map()

      const jobs = createInstallationJobs({
        root: tmp,
        prepare: async () => {},
        readOptional,
        atomic,
        parseYaml: async t => JSON.parse(t),
        run: async (args, execOpts) => {
          dispatchedCount++
          const entryId = args.args[2]
          execOpts.onPhase?.('downloading')
          execOpts.onOutput?.(`preparing ${entryId}\n`)
          return await new Promise((resolve, reject) => {
            const onAbort = () => {
              abortedSignals.set(entryId, true)
              reject(execOpts.signal.reason ?? new Error('aborted'))
            }
            if (execOpts.signal?.aborted) { onAbort(); return }
            execOpts.signal?.addEventListener?.('abort', onAbort, { once: true })
            pendingResolvers.set(entryId, outcome => {
              execOpts.signal?.removeEventListener?.('abort', onAbort)
              resolve(outcome)
            })
          })
        },
        plan: async () => ({ status: 'planned', plan: {} }),
      })

      const makeExec = (agent, callId) => ({
        agent,
        callId,
        rootCallId: callId,
        nativeJobs: host.ctx.jobs,
        signal: new AbortController().signal,
      })

      // 1. Start install #1 (admitted by real LocalJobRegistry with maxConcurrentJobsPerOwner=1)
      const ack1 = await jobs.start(
        { args: ['metaharness', 'install', 'mcp:synth/org/tool_alpha', '--json'] },
        makeExec(ownerAgent, 'tc-install-alpha'),
      )
      assert.equal(ack1.status, 'running')
      assert.match(ack1.nativeJobId, /^med-install-[a-f0-9]{16}$/, 'Real LocalJobRegistry must issue med-install-<16hex> nativeJobId')
      assert.equal(ack1.ownerSessionId, ownerSessionId)
      assert.equal(dispatchedCount, 1)

      // 2. Native admission REJECTION while maxConcurrentJobsPerOwner=1 is occupied: ZERO install work dispatched!
      const dispatchedBeforeReject = dispatchedCount
      await assert.rejects(
        () => jobs.start(
          { args: ['metaharness', 'install', 'mcp:synth/org/tool_beta_rejected', '--json'] },
          makeExec(ownerAgent, 'tc-install-beta-rejected'),
        ),
        /background job limit reached/i,
      )
      assert.equal(dispatchedCount, dispatchedBeforeReject, 'Native admission rejection MUST NOT dispatch install work')
      const jobFilesAfterReject = await fs.readdir(path.join(tmp, 'ecosystem-state', 'jobs'))
      assert.equal(jobFilesAfterReject.length, 1, 'Rejected install must not persist a running job record')

      // 3. Cross-session isolation enforced by real dsh-tool-jobs + LocalJobRegistry
      const jobOutputTool = host.registeredTools.get('job_output')
      const jobKillTool = host.registeredTools.get('job_kill')
      assert.ok(jobOutputTool && jobKillTool, 'Real dsh-tool-jobs must register job_output and job_kill')
      await assert.rejects(
        () => jobOutputTool.execute({ job_id: ack1.nativeJobId, wait: false }, { agent: otherAgent, signal: new AbortController().signal }),
        /belongs to another session/i,
      )

      // 4. Complete install #1 and collect via REAL job_output(wait: true)
      const outputPromise = jobOutputTool.execute(
        { job_id: ack1.nativeJobId, wait: true, timeout_ms: 5000 },
        { agent: ownerAgent, signal: new AbortController().signal },
      )
      pendingResolvers.get('mcp:synth/org/tool_alpha')({
        status: 'completed',
        exitCode: 0,
        operationPerformed: true,
        executable: true,
        runtimeVerified: false,
        next: 'done',
      })
      const output1 = await outputPromise
      assert.equal(output1.job.id, ack1.nativeJobId)
      assert.equal(output1.job.status, 'completed')
      assert.ok(output1.job.detail.includes(`operationId=${ack1.operationId}`), 'job_output detail must match operationId')
      const parsedReceipt1 = JSON.parse(output1.text)
      assert.equal(parsedReceipt1.operationId, ack1.operationId, 'job_output receipt JSON operationId must match install operationId')
      assert.equal(parsedReceipt1.nativeJobId, ack1.nativeJobId)
      assert.equal(parsedReceipt1.status, 'completed')

      // Verify raw session events job/registered and job/settled match nativeJobId, owner, toolCall, and operationId
      const reg1 = host.sessionEvents.find(e => e.type === 'job/registered' && e.data.jobId === ack1.nativeJobId)
      const set1 = host.sessionEvents.find(e => e.type === 'job/settled' && e.data.jobId === ack1.nativeJobId)
      assert.ok(reg1, 'Raw job/registered event must be recorded on owner session')
      assert.ok(set1, 'Raw job/settled event must be recorded on owner session')
      assert.equal(reg1.data.owner, ownerSessionId)
      assert.equal(reg1.data.toolCall.callId, 'tc-install-alpha')
      assert.ok(reg1.data.label.includes(`operationId=${ack1.operationId}`))
      assert.equal(set1.data.owner, ownerSessionId)
      assert.equal(set1.data.status, 'completed')
      assert.ok(set1.data.detail.includes(`operationId=${ack1.operationId}`))

      // 5. Cancellation via REAL job_kill tool cancels exact same install and settles matching operationId
      const ack2 = await jobs.start(
        { args: ['metaharness', 'install', 'mcp:synth/org/tool_gamma_kill', '--json'] },
        makeExec(ownerAgent, 'tc-install-gamma'),
      )
      assert.equal(dispatchedCount, 2)
      const killRes = await jobKillTool.execute(
        { job_id: ack2.nativeJobId, reason: 'user-cancelled-via-job-kill' },
        { agent: ownerAgent, signal: new AbortController().signal },
      )
      assert.equal(killRes.outcome, 'cancellation-requested')
      const out2 = await jobOutputTool.execute(
        { job_id: ack2.nativeJobId, wait: true, timeout_ms: 5000 },
        { agent: ownerAgent, signal: new AbortController().signal },
      )
      assert.equal(abortedSignals.get('mcp:synth/org/tool_gamma_kill'), true, 'job_kill must abort the exact same installation signal')
      assert.equal(out2.job.status, 'killed')
      assert.ok(out2.job.detail.includes(`operationId=${ack2.operationId}`))
      const parsedReceipt2 = JSON.parse(out2.text)
      assert.equal(parsedReceipt2.operationId, ack2.operationId)
      assert.equal(parsedReceipt2.nativeJobId, ack2.nativeJobId)
      const set2 = host.sessionEvents.find(e => e.type === 'job/settled' && e.data.jobId === ack2.nativeJobId)
      assert.equal(set2.data.status, 'killed')
      assert.equal(set2.data.cause, 'kill')
      assert.ok(set2.data.detail.includes(`operationId=${ack2.operationId}`))

      // 6. Cancellation via med_cli control({action:'cancel'}) routes cleanly through the exact same native job!
      const ack3 = await jobs.start(
        { args: ['metaharness', 'install', 'mcp:synth/org/tool_delta_cancel', '--json'] },
        makeExec(ownerAgent, 'tc-install-delta'),
      )
      assert.equal(dispatchedCount, 3)
      const cancel3 = await jobs.control({ action: 'cancel', id: ack3.operationId }, makeExec(ownerAgent, 'tc-cancel-delta'))
      assert.equal(cancel3.cancellationRequested, true)
      assert.equal(abortedSignals.get('mcp:synth/org/tool_delta_cancel'), true)
      const out3 = await jobOutputTool.execute(
        { job_id: ack3.nativeJobId, wait: true, timeout_ms: 5000 },
        { agent: ownerAgent, signal: new AbortController().signal },
      )
      assert.equal(out3.job.status, 'killed')
      assert.equal(JSON.parse(out3.text).operationId, ack3.operationId)

      await jobs.dispose()
      await host.stop()

      // --- Part B: Native rejection when NO job controller serves owner OR owner is not a live session ---
      const hostNoCtrl = await createRealJobsHost({ ...mods, maxConcurrentJobsPerOwner: 4, attachToolJobs: false })
      const unservedAgent = hostNoCtrl.createLiveAgent('sess-no-ctrl')
      let noCtrlDispatched = 0
      const jobsNoCtrl = createInstallationJobs({
        root: path.join(tmp, 'no-ctrl'),
        prepare: async () => {},
        readOptional,
        atomic,
        parseYaml: async t => JSON.parse(t),
        run: async () => { noCtrlDispatched++; return { status: 'completed' } },
        plan: async () => ({ status: 'planned', plan: {} }),
      })
      await assert.rejects(
        () => jobsNoCtrl.start(
          { args: ['metaharness', 'install', 'mcp:synth/org/tool_noctrl', '--json'] },
          { agent: unservedAgent, nativeJobs: hostNoCtrl.ctx.jobs },
        ),
        /no job controller serves this agent/i,
      )
      await assert.rejects(
        () => jobsNoCtrl.start(
          { args: ['metaharness', 'install', 'mcp:synth/org/tool_ghost', '--json'] },
          { agent: { id: 'sess-not-live', session: { id: 'sess-not-live' } }, nativeJobs: hostNoCtrl.ctx.jobs },
        ),
        /has no live agent/i,
      )
      assert.equal(noCtrlDispatched, 0, 'Missing controller or non-live owner must dispatch ZERO install work')
      await jobsNoCtrl.dispose()
      await hostNoCtrl.stop()

      // --- Part C: Real Desktop 0.13.2 LocalFileSystem (@deepseek-ai/dsh-fs-local@0.2.2-alpha.2) session-cwd pool read ---
      const fsCtx = new mods.Context()
      fsCtx.provide('logger')
      fsCtx.logger = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {} }
      const fsFiber = fsCtx.plugin(mods.LocalFileSystem)
      await fsFiber.await()
      const wsA = path.join(tmp, 'real-fs-ws-A')
      const wsB = path.join(tmp, 'real-fs-ws-B')
      await fs.mkdir(path.join(wsA, 'validation-pool'), { recursive: true })
      await fs.mkdir(path.join(wsB, 'validation-pool'), { recursive: true })
      await fs.writeFile(path.join(wsA, 'validation-pool', 'only-a.json'), '[]', 'utf8')
      await fs.writeFile(path.join(wsB, 'validation-pool', 'only-b.json'), '[{"id":"b"}]', 'utf8')
      fsCtx.workingDirectory = { ensure: async agent => (agent?.session?.id === 'sess-real-B' ? wsB : wsA) }
      const scopedB = scopedExecution(fsCtx, { agent: { id: 'sess-real-B', session: { id: 'sess-real-B' } }, signal: new AbortController().signal })
      assert.equal(typeof scopedB.readSessionValidationPoolFiles, 'function')
      const readB = await scopedB.readSessionValidationPoolFiles(1024 * 1024)
      assert.deepEqual(readB.files.map(f => f.name), ['only-b.json'], 'Real LocalFileSystem must read only session B validation-pool')
      await (fsFiber.dispose?.() ?? fsFiber._unload?.())
    } finally {
      await fs.rm(tmp, { recursive: true, force: true })
    }
}
