import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { CREATOR_ID, STANDARD_ID, REVIEWER_ID } from '../../integrations/shusheng-qingnang/lib/creator/contracts.js'
import { CREATOR_PROMPT, STANDARD_PROMPT, creatorPresets } from '../../integrations/shusheng-qingnang/lib/creator/preset.js'
import { CreatorService } from '../../integrations/shusheng-qingnang/lib/creator/service.js'
import { registerStandardTools } from '../../integrations/shusheng-qingnang/lib/creator/standard-runtime.js'
import { componentHome, prepareComponentHome } from '../../integrations/shusheng-qingnang/lib/creator/component-home.js'
import { snapshotSkill } from '../../integrations/shusheng-qingnang/lib/creator/skill-imports.js'
import { snapshotMcp } from '../../integrations/shusheng-qingnang/lib/creator/mcp-imports.js'
import { snapshotCli } from '../../integrations/shusheng-qingnang/lib/creator/cli-imports.js'
import { restrictCreatorDiscovery } from '../../integrations/shusheng-qingnang/lib/creator/host.js'
import { createBundle } from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import { projectMedCliForModel } from '../../integrations/shusheng-qingnang/lib/creator/tools.js'
import { observeToolCall, observeToolResult } from '../../integrations/shusheng-qingnang/lib/creator/observations.js'
import { evaluateCellToolEvidence } from '../../integrations/shusheng-qingnang/lib/creator/tool-evidence.js'
import { nativeTurnIdentity } from '../../integrations/shusheng-qingnang/lib/creator/native-session-policy.js'
import { registerServer } from '../../integrations/shusheng-qingnang/lib/server.js'
import * as rootPlugin from '../../integrations/shusheng-qingnang/index.js'
import { installComponent } from '../../dist/core/installer/engine/orchestrate.js'

const sha256 = data => createHash('sha256').update(data).digest('hex')
const sha512Sri = data => 'sha512-' + createHash('sha512').update(data).digest('base64')

function makeStandardMockCtx(taskDir) {
  const tools = new Map()
  const toolOpts = new Map()
  const guards = []
  const agents = new Map()
  const contextHooks = []
  let activePreset = STANDARD_ID

  const makeAgent = sessionId => {
    const agent = {
      id: 'agent-' + sessionId,
      session: { id: sessionId },
      ctx: {
        tools: {
          register(def, opts) { tools.set(def.name, def); if (opts) toolOpts.set(def.name, opts); return () => { tools.delete(def.name); toolOpts.delete(def.name) } },
          guard(fn) { guards.push(fn); return () => {} },
        },
        systemPrompt: {
          context(entry) { contextHooks.push(entry); return () => {} },
        },
        effect() {},
      },
    }
    agents.set(agent.id, agent)
    return agent
  }

  const ctx = {
    get: key => ({
      tools: ctx.tools,
      fs: ctx.fs,
      workingDirectory: ctx.workingDirectory,
      sandboxPolicy: ctx.sandboxPolicy,
      permissionPresets: ctx.permissionPresets,
      approval: ctx.approval,
      agentPresets: ctx.agentPresets,
      agents: ctx.agents,
      credentials: ctx.credentials,
    })[key],
    agents: { get: id => agents.get(id) },
    agentPresets: {
      presetForSession: () => activePreset,
      setPreset: id => { activePreset = id },
      register: async () => () => {},
    },
    workingDirectory: { ensure: async () => taskDir },
    fs: {
      resolve: async p => p,
      processPath: async p => p,
      readBytes: async p => fs.readFile(p),
      writeText: async () => ({ version: 1 }),
    },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: taskDir }) },
    waterfall: async () => undefined,
    emit: () => {},
    tools: {
      register(def, opts) { tools.set(def.name, def); if (opts) toolOpts.set(def.name, opts); return () => { tools.delete(def.name); toolOpts.delete(def.name) } },
      guard(fn) { guards.push(fn); return () => {} },
    },
    plugin(spec) {
      const childDisposers = []
      const childCtx = {
        get: key => key === 'tools' ? childTools : ctx.get(key),
        tools: null,
        fiber: { uid: 'live-fiber' },
        effect(fn) { const off = fn?.(); if (typeof off === 'function') childDisposers.push(off) },
        inject() { return Object.assign(() => {}, { dispose: () => {}, uid: null }) },
      }
      const childTools = {
        register(def) {
          tools.set(def.name, def)
          return () => tools.delete(def.name)
        },
        guard() { return () => {} },
      }
      childCtx.tools = childTools
      const result = Promise.resolve().then(() => spec.apply(childCtx))
      result.dispose = async () => {
        for (const off of childDisposers.reverse()) { try { off() } catch {} }
        const ret = await result.catch(() => null)
        if (typeof ret === 'function') await ret()
      }
      return result
    },
    credentials: { readRecord: async () => null },
  }

  return {
    ctx,
    tools,
    toolOpts,
    guards,
    contextHooks,
    makeAgent,
    setPreset: id => { activePreset = id },
    async callTool(name, args, exec) {
      for (const g of guards) {
        const denied = g({ ...exec, name, arguments: args })
        if (typeof denied === 'string') throw new Error(denied)
      }
      const def = tools.get(name)
      assert.ok(def, `Expected mounted tool "${name}"`)
      return def.execute(args, exec)
    },
  }
}

test('1. creatorPresets separates STANDARD_ID and CREATOR_ID cleanly without shifting CREATOR_ID index', () => {
  const withJobs = creatorPresets('sagemed-harness', 'svc-key', { hasNativeJobs: true })
  assert.equal(withJobs.length, 3)
  assert.equal(withJobs[0].id, CREATOR_ID)
  assert.equal(withJobs[1].id, STANDARD_ID)
  assert.equal(withJobs[2].id, REVIEWER_ID)

  assert.ok(withJobs[0].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-jobs'))
  assert.ok(withJobs[1].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-jobs'))
  assert.ok(withJobs[1].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-web'))
  assert.ok(withJobs[1].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-present'))
  assert.equal(withJobs[1].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-pwsh' || p.name === '@deepseek-ai/dsh-tool-bash' || p.name === '@deepseek-ai/dsh-tool-goal' || p.name === '@deepseek-ai/dsh-shared-workflow' || p.name === '@deepseek-ai/dsh-skill-filesystem'), false)
  assert.deepEqual(withJobs[1].plugins.at(-1), { name: 'sagemed-harness', config: { standardOnly: true, serviceKey: 'svc-key' } })
  assert.ok(withJobs[1].plugins.some(p => p.name === 'sagemed-harness' && p.config?.silenceHostContext === true))
  assert.ok(withJobs[2].plugins.some(p => p.name === '@deepseek-ai/dsh-persona' && p.config?.complete === true && p.config?.includeRuntimeContext === false))
  assert.equal(withJobs[0].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-web'), false)

  const withoutJobs = creatorPresets('sagemed-harness', 'svc-key', { hasNativeJobs: false })
  assert.equal(withoutJobs[1].plugins.some(p => p.name === '@deepseek-ai/dsh-tool-jobs'), false)

  assert.ok(Buffer.byteLength(CREATOR_PROMPT, 'utf8') < 10000)
  assert.match(STANDARD_PROMPT, /med_activate_component/)
  assert.match(STANDARD_PROMPT, /enable_creator/)
  assert.match(STANDARD_PROMPT, /保存智能体/)
  assert.match(CREATOR_PROMPT, /开启开关即视为正式授权/)
})

test('2. Standard runtime mounts base tools, activates Skills without draft pollution, and enforces MCP & CLI auth/config', async t => {
  const tempReal = await fs.realpath(os.tmpdir())
  const root = await fs.mkdtemp(path.join(tempReal, 'sagemed-std-root-'))
  const taskDir = await fs.mkdtemp(path.join(tempReal, 'sagemed-std-task-'))
  const skillHome = await fs.mkdtemp(path.join(tempReal, 'sagemed-std-skill-'))
  const cleanupHomes = []
  t.after(async () => {
    for (const h of cleanupHomes) await fs.rm(h, { recursive: true, force: true }).catch(() => {})
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(taskDir, { recursive: true, force: true })
    await fs.rm(skillHome, { recursive: true, force: true })
  })

  await fs.writeFile(path.join(taskDir, 'cohort.csv'), 'gene,count\nTP53,12\nEGFR,8\n')

  const mock = makeStandardMockCtx(taskDir)
  let riskLevel = 'green'
  const market = async () => ({
    detail: entryId => entryId === 'mcp:org/bio/gene_lookup'
      ? { userCard: { classification: 'current', binding: { verified: true }, risk: { level: riskLevel } }, revision: 'rev1' }
      : null,
  })
  const service = new CreatorService(mock.ctx, { root, selfName: 'sagemed-harness', runtime: { capabilities: () => ({ missing: {} }) }, market })
  const disposeStd = registerStandardTools(mock.ctx, service, null, {
    connectMcp: async (targetCtx, cfg) => {
      const toolPrefix = `mcp__${cfg.serverName}__`
      for (const name of ['gene_lookup', 'free_tool', 'keyed_tool']) {
        targetCtx.tools.register({
          name: toolPrefix + name,
          execute: async () => ({ called: name }),
        })
      }
    },
    parentEnv: () => ({}),
  })
  t.after(async () => { await disposeStd() })

  const sessionId = 'std-sess-1'
  const agent = mock.makeAgent(sessionId)
  service.attachStandardObserver(agent)
  const exec = { agent, callId: 'call-1', signal: new AbortController().signal }

  // 2a. med_calc + workspace CSV preload without Shell
  const calcRes = await mock.callTool('med_calc', {
    files: ['cohort.csv'],
    code: 'return { rows: files["cohort.csv"].length, total: stats.sum(files["cohort.csv"].map(r => Number(r.count))) }',
  }, { ...exec, callId: 'call-calc' })
  assert.equal(calcRes.ok, true)
  assert.equal(calcRes.result.rows, 2)
  assert.equal(calcRes.result.total, 20)

  // 2b. Skill preparation & session activation (zero draft pollution)
  const skillEntryId = 'skill:local/trial/trial'
  const preparedSkillHome = componentHome(root, skillEntryId)
  cleanupHomes.push(preparedSkillHome)
  const skillCatalog = path.join(root, 'skill-catalog')
  await fs.mkdir(skillCatalog, { recursive: true })
  const skillRevision = '0123456789abcdef0123456789abcdef01234567'
  const skillSource = `github:local/trial?path=trial#${skillRevision}`
  const installedSkill = await installComponent(skillSource, {
    type: 'skill',
    allowUnreviewed: true,
    catalogDirectory: skillCatalog,
    dshHome: preparedSkillHome,
    run: async argv => {
      if (argv.includes('checkout')) {
        const dest = path.join(argv[2], 'trial')
        await fs.mkdir(path.join(dest, 'references'), { recursive: true })
        await fs.writeFile(path.join(dest, 'SKILL.md'), '---\nname: clinical-trial-checklist\ndescription: Verify trial criteria.\n---\nBody instructions.\n')
        await fs.writeFile(path.join(dest, 'references', 'guide.md'), '# Eligibility guide\nCheck inclusion criteria.\n')
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    },
  })
  const skillSnapshot = await snapshotSkill(root, skillEntryId, installedSkill)
  const { contents: _drop, ...skillRecord } = skillSnapshot
  const skillOpId = '1'.repeat(64)
  await fs.mkdir(path.join(root, 'ecosystem-state'), { recursive: true })
  await fs.writeFile(path.join(root, 'ecosystem-state', skillOpId + '.json'), JSON.stringify({ status: 'completed', data: installedSkill, skillSnapshot: skillRecord }))

  const skillAct = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: skillEntryId, operationId: skillOpId,
  }, { ...exec, callId: 'call-skill-1' })
  assert.equal(skillAct.ok, true)
  assert.equal(skillAct.kind, 'skill')
  assert.equal(skillAct.skillName, 'clinical-trial-checklist')
  assert.match(skillAct.content, /Body instructions\./)

  const skillRef = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: skillEntryId, operationId: skillOpId, file: 'references/guide.md',
  }, { ...exec, callId: 'call-skill-2' })
  assert.equal(skillRef.ok, true)
  assert.match(skillRef.content, /Eligibility guide/)

  assert.equal(Object.keys(service.store.state.experiments).length, 0)
  const summaryAfterSkill = service.standardSessionSummary(sessionId)
  assert.ok(summaryAfterSkill.tools.includes('calc'))
  assert.equal(summaryAfterSkill.components.length, 1)
  assert.equal(summaryAfterSkill.components[0].entryId, skillEntryId)

  // 2c. Green keyless remote MCP activates immediately
  async function writeRemoteMcpReceipt({ entryId, serverName, toolName, opId, envRefs = [], requiredEnvRefs = [] }) {
    const home = await prepareComponentHome(root, entryId)
    cleanupHomes.push(home)
    await fs.mkdir(path.join(home, 'dsh-med', 'receipts'), { recursive: true })
    const url = 'https://example.test/' + serverName
    const envLines = envRefs.map(name => `          ${name}: !!js process.env.${name}`).join('\n')
    const patchText = `- insert:\n    - name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: ${serverName}\n        transport: streamable-http\n        url: ${url}\n${envLines ? `        env:\n${envLines}\n` : ''}`
    const installedPath = path.join(home, 'cordis.patch.yml')
    await fs.writeFile(installedPath, patchText, 'utf8')
    const plan = {
      type: 'mcp',
      verification: 'catalog-reviewed',
      requiresAllowUnreviewed: false,
      resolvedSource: 'mcp+' + url,
      details: {
        providerKind: 'remote',
        transport: 'streamable-http',
        serverName,
        url,
        expectedTool: toolName,
        envRefs,
        requiredEnvRefs,
        managedBlockSha256: sha256(patchText.replace(/\r\n/g, '\n').trimEnd()),
      },
    }
    const installationId = 'mcp-' + sha256(entryId + opId).slice(0, 24)
    const outcome = { schemaVersion: 2, status: 'installed', installationId, installedPath, plan }
    await fs.writeFile(path.join(home, 'dsh-med', 'receipts', installationId + '.json'), JSON.stringify(outcome), 'utf8')
    const mcpSnapshot = await snapshotMcp(root, entryId, outcome)
    await fs.writeFile(path.join(root, 'ecosystem-state', opId + '.json'), JSON.stringify({ status: 'completed', data: outcome, mcpSnapshot }), 'utf8')
    return outcome
  }

  const greenMcpId = 'mcp:org/bio/gene_lookup'
  const greenOpId = '2'.repeat(64)
  await writeRemoteMcpReceipt({ entryId: greenMcpId, serverName: 'bio-green', toolName: 'gene_lookup', opId: greenOpId })
  const greenRes = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: greenMcpId, operationId: greenOpId,
  }, { ...exec, callId: 'call-mcp-green' })
  assert.equal(greenRes.ok, true)
  assert.equal(greenRes.availableTools.length, 1)
  const greenToolName = greenRes.availableTools[0]
  assert.deepEqual(await mock.callTool(greenToolName, {}, { ...exec, callId: 'call-mcp-green-exec' }), { called: 'gene_lookup' })

  // The same keyless component keeps its audit and follows a live DSH downgrade.
  const sandbox=mock.ctx.sandboxPolicy
  riskLevel='amber'
  let mode='danger-full-access'
  mock.ctx.permissionPresets={current:s=>s===agent.session?mode:'workspace-write'}
  mock.ctx.sandboxPolicy={resolve:()=>({mode,workspaceRoot:taskDir})}
  mock.ctx.approval={effectivePolicy:()=>mode==='danger-full-access'?'never':'ask'}
  const active=await mock.callTool('med_activate_component',{
    action:'reconnect',entryId:greenMcpId,operationId:greenOpId,
  },{...exec,callId:'full-access-connect'})
  assert.equal(active.ok,true)
  assert.deepEqual(await mock.callTool(greenToolName,{},{...exec,callId:'full-access-call'}),{called:'gene_lookup'})
  assert.equal(service.authorizationSummary().pendingAuthorizations.length,0)
  mode='workspace-write'
  await assert.rejects(mock.callTool(greenToolName,{},{...exec,callId:'after-downgrade'}),/TASK_AUTHORIZATION_REQUIRED/)
  const [pending]=service.authorizationSummary().pendingAuthorizations
  assert.equal(pending.services[0].billing,'unknown')
  assert.throws(()=>service.resolveAuthorization({sessionId:'other',requestId:pending.requestId,decision:'approve'}),/does not belong/)
  service.resolveAuthorization({sessionId,requestId:pending.requestId,decision:'reject'})
  riskLevel='green'
  mock.ctx.sandboxPolicy=sandbox

  // 2d. An unaudited MCP requires confirmation and enforces the approved maxCalls.
  const gatedMcpId = 'mcp:org/other/free_tool'
  const gatedOpId = '3'.repeat(64)
  await writeRemoteMcpReceipt({ entryId: gatedMcpId, serverName: 'other-gated', toolName: 'free_tool', opId: gatedOpId })
  const authReq = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: gatedMcpId, operationId: gatedOpId,
  }, { ...exec, callId: 'call-mcp-gated-1' })
  assert.equal(authReq.ok, false)
  assert.equal(authReq.status, 'authorization-required')
  assert.ok(authReq.requestId)
  service.resolveAuthorization({ sessionId, requestId: authReq.requestId, decision: 'approve', maxCalls: 1, durationMs: 60000 })

  const gatedOk = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: gatedMcpId, operationId: gatedOpId,
  }, { ...exec, callId: 'call-mcp-gated-2' })
  assert.equal(gatedOk.ok, true)
  const gatedTool = gatedOk.availableTools[0]
  await mock.callTool(gatedTool, {}, { ...exec, callId: 'call-mcp-gated-exec-1' })
  await assert.rejects(
    mock.callTool(gatedTool, {}, { ...exec, callId: 'call-mcp-gated-exec-2' }),
    /AUTHORIZATION_EXHAUSTED|TASK_AUTHORIZATION_REQUIRED/
  )

  // 2e. Keyed stdio MCP missing credentials triggers requires-configuration card
  const keyedMcpId = 'mcp:org/keyed/keyed_tool'
  const keyedOpId = '4'.repeat(64)
  {
    const home = await prepareComponentHome(root, keyedMcpId)
    cleanupHomes.push(home)
    await fs.mkdir(path.join(home, 'dsh-med', 'receipts'), { recursive: true })
    const command = path.join(home, process.platform === 'win32' ? 'python.exe' : 'python')
    await fs.writeFile(command, 'fixture', 'utf8')
    const patchText = [
      '- insert:',
      "    - name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: keyed-srv',
      '        transport: stdio',
      `        command: ${JSON.stringify(command)}`,
      '        args: []',
      '        env:',
      '          CLINICAL_API_KEY: !!js process.env.CLINICAL_API_KEY',
      '',
    ].join('\n')
    const installedPath = path.join(home, 'cordis.patch.yml')
    await fs.writeFile(installedPath, patchText, 'utf8')
    const installationId = 'mcp-' + sha256(keyedMcpId + keyedOpId).slice(0, 24)
    const outcome = {
      schemaVersion: 2,
      status: 'installed',
      installationId,
      installedPath,
      plan: {
        type: 'mcp',
        verification: 'catalog-reviewed',
        requiresAllowUnreviewed: false,
        resolvedSource: 'pypi:keyed-srv@1.0.0',
        details: {
          providerKind: 'pypi',
          transport: 'stdio',
          serverName: 'keyed-srv',
          expectedTool: 'keyed_tool',
          envRefs: ['CLINICAL_API_KEY'],
          requiredEnvRefs: ['CLINICAL_API_KEY'],
        },
      },
    }
    await fs.writeFile(path.join(home, 'dsh-med', 'receipts', installationId + '.json'), JSON.stringify(outcome), 'utf8')
    const mcpSnapshot = await snapshotMcp(root, keyedMcpId, outcome)
    await fs.writeFile(path.join(root, 'ecosystem-state', keyedOpId + '.json'), JSON.stringify({ status: 'completed', data: outcome, mcpSnapshot }), 'utf8')
  }
  const cfgReq = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: keyedMcpId, operationId: keyedOpId,
  }, { ...exec, callId: 'call-mcp-cfg' })
  assert.equal(cfgReq.ok, false)
  assert.equal(cfgReq.status, 'requires-configuration')
  assert.deepEqual(cfgReq.missingFields, ['CLINICAL_API_KEY'])
  assert.ok(Object.values(service.store.state.componentConfigurationRequests).some(r => r.entryId === keyedMcpId && r.standardSession === true))

  // 2f. Direct CLI preparation + activation + beforeCliDispatch + deactivate cleanup
  const cliEntryId = 'cli:org/biomath'
  const cliOpId = '5'.repeat(64)
  const cliHome = await prepareComponentHome(root, cliEntryId)
  cleanupHomes.push(cliHome)
  const pkgName = 'biomath-cli'
  const commandName = 'biomath'
  const version = '1.0.0'
  const cliProvider = path.join(cliHome, 'dsh-med', 'providers', 'cli', 'p1')
  const pkgDir = path.join(cliProvider, 'node_modules', pkgName)
  await fs.mkdir(pkgDir, { recursive: true })
  await fs.mkdir(path.join(cliProvider, 'bin'), { recursive: true })
  await fs.mkdir(path.join(cliHome, 'dsh-med', 'bin'), { recursive: true })
  await fs.mkdir(path.join(cliHome, 'dsh-med', 'receipts'), { recursive: true })
  const entryScript = path.join(pkgDir, 'cli.mjs')
  const entryBytes = Buffer.from('console.log("{}")\n', 'utf8')
  await fs.writeFile(entryScript, entryBytes)
  const pkgManifest = { name: pkgName, version, bin: { [commandName]: 'cli.mjs' } }
  await fs.writeFile(path.join(pkgDir, 'package.json'), JSON.stringify(pkgManifest))
  const lockIntegrity = sha512Sri('biomath-tarball')
  await fs.writeFile(path.join(cliProvider, 'package-lock.json'), JSON.stringify({ packages: { ['node_modules/' + pkgName]: { integrity: lockIntegrity } } }))
  const treeIntegrity = 'sha256:' + sha256('tree')
  await fs.writeFile(path.join(cliProvider, 'dsh-med-receipt.json'), JSON.stringify({
    schemaVersion: 1, kind: 'npm-cli', integrity: lockIntegrity, treeIntegrity, packageName: pkgName, version, bin: commandName,
  }))
  const shimSuffix = process.platform === 'win32' ? '.cmd' : ''
  const targetBin = path.join(cliProvider, 'bin', commandName + shimSuffix)
  const shimPath = path.join(cliHome, 'dsh-med', 'bin', commandName + shimSuffix)
  const shimBytes = Buffer.from('echo ok\n')
  await fs.writeFile(targetBin, shimBytes)
  await fs.writeFile(shimPath, shimBytes)
  const nodeBytes = await fs.readFile(process.execPath)
  const cliPlan = {
    type: 'cli',
    verification: 'catalog-reviewed',
    requiresAllowUnreviewed: false,
    resolvedSource: `npm:${pkgName}@${version}?bin=${commandName}`,
    details: {
      providerKind: 'npm',
      packageName: pkgName,
      version,
      bin: commandName,
      binEntrypoint: 'cli.mjs',
      integrity: lockIntegrity,
      providerPath: cliProvider,
      targetPath: targetBin,
      shimPath,
      shimSha256: sha256(shimBytes),
      activationScope: 'absolute-path',
      commandName,
      cliInvocation: {
        command: process.execPath,
        args: [entryScript],
        executableSha256: sha256(nodeBytes),
        entrySha256: sha256(entryBytes),
      },
    },
  }
  const cliInstallId = 'cli-' + 'a'.repeat(24)
  const cliOutcome = { schemaVersion: 2, status: 'installed', installationId: cliInstallId, installedPath: targetBin, plan: cliPlan }
  await fs.writeFile(path.join(cliHome, 'dsh-med', 'receipts', cliInstallId + '.json'), JSON.stringify(cliOutcome))
  const cliSnapshot = await snapshotCli(root, cliEntryId, cliOutcome)
  await fs.writeFile(path.join(root, 'ecosystem-state', cliOpId + '.json'), JSON.stringify({ status: 'completed', data: cliOutcome, cliSnapshot }))

  const cliAuthReq = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: cliEntryId, operationId: cliOpId,
  }, { ...exec, callId: 'call-cli-auth' })
  assert.equal(cliAuthReq.ok, false)
  assert.equal(cliAuthReq.status, 'authorization-required')
  service.resolveAuthorization({ sessionId, requestId: cliAuthReq.requestId, decision: 'approve', maxCalls: 2, durationMs: 60000 })

  const cliActOk = await mock.callTool('med_activate_component', {
    action: 'activate', entryId: cliEntryId, operationId: cliOpId,
  }, { ...exec, callId: 'call-cli-act' })
  assert.equal(cliActOk.ok, true)
  assert.equal(cliActOk.kind, 'cli')
  assert.ok(mock.tools.has(cliActOk.toolName))

  const cliDispatchAllowed = await service.beforeCliDispatch({ ...exec, callId: 'call-cli-run-1', name: cliActOk.toolName }, cliSnapshot)
  assert.equal(cliDispatchAllowed.allowed, true)
  await assert.rejects(
    service.beforeCliDispatch({ ...exec, callId: 'call-cli-run-bad', name: cliActOk.toolName }, { ...cliSnapshot, artifacts: [] }),
    /trusted active session binding/
  )

  const deactSkill = await mock.callTool('med_activate_component', { action: 'deactivate', entryId: skillEntryId }, { ...exec, callId: 'call-deact-skill' })
  assert.equal(deactSkill.status, 'deactivated')
  const deactCli = await mock.callTool('med_activate_component', { action: 'deactivate', entryId: cliEntryId }, { ...exec, callId: 'call-deact-cli' })
  assert.equal(deactCli.status, 'deactivated')
  assert.equal(mock.tools.has(cliActOk.toolName), false)
  assert.equal(Object.keys(service.store.state.experiments).length, 0)
})

test('3. attachCreatorOptimizationContext defaults to 1 round and covers STANDARD_ID, CREATOR_ID, and saved agents (WYSIWYG)', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-wyiswyg-'))
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
  const mock = makeStandardMockCtx(root)
  const owned = new WeakSet()
  const service = new CreatorService(mock.ctx, { root, selfName: 'sagemed-harness', runtime: { capabilities: () => ({ missing: {} }), ownsAgent: a => owned.has(a) } })
  const savedPresetId = 'qn-med:exp-demo-v1'
  service.store.put({
    id: 'exp-demo',
    name: 'Demo Agent',
    mode: 'build',
    ownerSessionId: 'owner-1',
    currentVersionId: 'v1',
    versions: [{ id: 'v1', presetId: savedPresetId, application: 'applied', status: 'accepted', bundle: { presetId: savedPresetId, directory: root, spec: { name: 'Demo Agent', instructions: 'x', tools: [] } } }],
  })
  const sessionId = 'sess-opt-wyiswyg'
  const agent = mock.makeAgent(sessionId)
  service.attachCreatorOptimizationContext(agent)
  assert.equal(mock.contextHooks.length, 1)
  const hook = mock.contextHooks[0]

  // Empty when preferences unset even under CREATOR_ID or STANDARD_ID
  mock.setPreset(CREATOR_ID)
  assert.equal(hook.text(), '')
  mock.setPreset(STANDARD_ID)
  assert.equal(hook.text(), '')

  // Default 1-round preference applies on unified STANDARD_ID, CREATOR_ID, and saved qn-med:* agents
  service.setOptimizationPreferences({
    sessionId,
    preferences: { patience: 1, repetitions: 2, acceptancePolicy: 'quality-first', focus: '缩短冗余工具调用' },
  })
  mock.setPreset(STANDARD_ID)
  const renderedStd = hook.text()
  assert.match(renderedStd, /工作台「自动优化」开关当前已开启/)
  assert.match(renderedStd, /最多 1 轮/)
  assert.match(renderedStd, /缩短冗余工具调用/)
  assert.match(renderedStd, /默认只改进本轮任务成果.*med_task_refine/)
  assert.match(renderedStd, /仅当用户明确要求.*create\(mode="optimize"/)

  mock.setPreset(CREATOR_ID)
  assert.match(hook.text(), /最多 1 轮/)

  mock.setPreset(savedPresetId)
  const renderedSaved = hook.text()
  assert.match(renderedSaved, /最多 1 轮/)
  assert.match(renderedSaved, /默认只改进本轮任务成果.*med_task_refine/)
  assert.match(renderedSaved, /仅当用户明确要求.*action="start_optimization", experimentId="exp-demo"/)

  const version = service.versionForPreset(savedPresetId).v
  version.status = 'rejected'
  assert.equal(hook.text(), '')
  version.status = 'accepted'
  version.quarantine = true
  assert.equal(hook.text(), '')
  delete version.quarantine

  // Child evaluator agents must never receive optimization preferences
  const childAgent = mock.makeAgent(sessionId)
  owned.add(childAgent)
  service.attachCreatorOptimizationContext(childAgent)
  assert.equal(mock.contextHooks.length, 1)

  // Cleared -> returns empty string immediately
  service.setOptimizationPreferences({ sessionId, preferences: null })
  assert.equal(hook.text(), '')
})

test('4. CreatorService persists standardSessions & conversation kinds, and client UI + EN locale have 0 leaks', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-std-persist-'))
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
  const svc = new CreatorService({}, { root, runtime: { capabilities: () => ({ missing: {} }) } })
  const summary = svc.summary()
  assert.equal(summary.creatorPresetId, CREATOR_ID)
  assert.equal(summary.standardPresetId, STANDARD_ID)

  const recStd = svc.rememberConversation({ sessionId: 's-std', presetId: STANDARD_ID, name: '标准研究' })
  assert.equal(recStd.kind, 'standard')
  const recCtr = svc.rememberConversation({ sessionId: 's-ctr', presetId: CREATOR_ID, name: '医学创造' })
  assert.equal(recCtr.kind, 'creator')

  svc.recordStandardToolUse('s-std', 'med_http_query')
  svc.recordStandardComponent('s-std', { kind: 'skill', entryId: 'skill:org/demo', operationId: 'a'.repeat(64), name: 'demo', status: 'ready' })
  assert.equal(Object.keys(svc.store.state.experiments).length, 0)

  const reloaded = new CreatorService({}, { root, runtime: { capabilities: () => ({ missing: {} }) } })
  const stdSum = reloaded.standardSessionSummary('s-std')
  assert.deepEqual(stdSum.tools, ['web'])
  assert.equal(stdSum.components.length, 1)
  assert.equal(stdSum.components[0].entryId, 'skill:org/demo')
  assert.throws(() => reloaded.standardSessionSummary('../bad'), err => err.status === 400)

  const dir = fileURLToPath(new URL('../../integrations/shusheng-qingnang', import.meta.url))
  const serverSrc = await fs.readFile(path.join(dir, 'lib', 'server.js'), 'utf8')
  const clientSrc = await fs.readFile(path.join(dir, 'client.js'), 'utf8')
  const pickerSrc = await fs.readFile(path.join(dir, 'native-picker.js'), 'utf8')
  const localeSrc = await fs.readFile(path.join(dir, 'ui-locale.js'), 'utf8')
  assert.match(serverSrc, /\/creator\/distill-preview/)
  assert.match(serverSrc, /\/creator\/distill-save/)
  assert.match(serverSrc, /\/creator\/workbench\/enable-creator/)
  assert.match(clientSrc, /STANDARD_PRESET_ID = 'qingnang-creator:medical-research'/)
  assert.match(clientSrc, /保存智能体/)
  assert.match(clientSrc, /已保存到「我的智能体」/)
  assert.doesNotMatch(clientSrc, /沉淀为智能体/)
  assert.doesNotMatch(clientSrc, /返回标准研究/)
  assert.doesNotMatch(clientSrc, /立即使用/)
  assert.doesNotMatch(clientSrc, /去我的智能体查看/)
  assert.doesNotMatch(clientSrc, /继续优化迭代/)
  assert.match(pickerSrc, /qingnang-creator:medical-create/)

  // Exhaustive uiText(...) EN translation leak scan
  const vm = await import('node:vm')
  const sandbox = {
    window: {
      localStorage: { getItem: () => 'en', setItem: () => {} },
      document: { readyState: 'complete', querySelectorAll: () => [], body: null },
      location: { origin: 'http://localhost' },
      addEventListener: () => {},
    },
  }
  sandbox.window.parent = sandbox.window
  vm.runInNewContext(localeSrc, sandbox)
  const tr = sandbox.window.QingnangLocale.text
  const matches = [...clientSrc.matchAll(/uiText\(\s*(['"])((?:\\.|(?!\1).)*)\1\s*\)/g)]
  assert.ok(matches.length > 500)
  for (const [, , lit] of matches) {
    if (!/[\u4e00-\u9fff]/.test(lit)) continue
    const translated = tr(lit)
    assert.doesNotMatch(translated, /[\u4e00-\u9fff]/, `Untranslated EN uiText leak for: ${lit} -> ${translated}`)
  }
})

test('5. Phase 1A host discovery isolation filters foreign globals & team tools and silences host context', () => {
  const foreignGlobal = { name: 'qn_evaluator_run' }
  const allowedGlobal = { name: 'working_directory' }
  const globalTeamTool = { name: 'agent_teams_create' }
  const ownTeamTool = { name: 'spawn_teammate' }
  const ownTool = { name: 'med_cli' }
  const globalLegacyTool = { name: 'qingnang_old' }
  const ownLegacyTool = { name: 'qingnang_own_old' }
  const mcpTool = { name: 'mcp__pubmed__search' }
  const allDefs = [foreignGlobal, allowedGlobal, globalTeamTool, ownTeamTool, ownTool, globalLegacyTool, ownLegacyTool, mcpTool]
  const globalDefs = [foreignGlobal, allowedGlobal, globalTeamTool, globalLegacyTool, { name: 'med_cli_other' }, mcpTool]

  const restrictCalls = []
  const guardFns = []
  const makeAgent = () => ({
    session: { id: 'sess-iso-1' },
    ctx: {
      tools: {
        restrict(rule) { restrictCalls.push(rule); return () => {} },
        guard(fn) { guardFns.push(fn); return () => {} },
      },
      on: () => () => {},
    },
  })

  let presetId = STANDARD_ID
  const hostCtx = {
    agentPresets: { presetForSession: () => presetId },
    tools: {
      definitions: agentArg => (agentArg ? allDefs : globalDefs),
    },
  }
  const disposers = []
  restrictCreatorDiscovery(hostCtx, { agent: makeAgent() }, disposers, new AbortController().signal, { isManagedChild: false })
  assert.equal(restrictCalls.length, 1)
  assert.ok(restrictCalls[0].deny.includes('qn_evaluator_run'))
  assert.ok(restrictCalls[0].deny.includes('agent_teams_create'))
  assert.ok(restrictCalls[0].deny.includes('qingnang_old'))
  // Own-layer tools must NEVER be passed to tools.restrict({ deny }) (DSH throws unknown global tools)
  assert.equal(restrictCalls[0].deny.includes('spawn_teammate'), false)
  assert.equal(restrictCalls[0].deny.includes('qingnang_own_old'), false)
  assert.equal(restrictCalls[0].deny.includes('working_directory'), false)
  assert.equal(restrictCalls[0].deny.includes('med_cli'), false)
  assert.equal(restrictCalls[0].deny.includes('mcp__pubmed__search'), false)
  assert.match(guardFns[0]({ name: 'spawn_teammate' }), /disabled/)
  assert.match(guardFns[0]({ name: 'qingnang_old' }), /Legacy/)
  assert.match(guardFns[0]({ name: 'qingnang_own_old' }), /Legacy/)
  assert.equal(guardFns[0]({ name: 'med_cli' }), undefined)

  // REVIEWER_ID denies all global tools (and never passes own-layer tools) and guard blocks everything
  presetId = REVIEWER_ID
  const reviewerAgent = makeAgent()
  restrictCreatorDiscovery(hostCtx, { agent: reviewerAgent }, disposers, new AbortController().signal, { isManagedChild: false })
  assert.equal(restrictCalls.at(-1).deny.includes('working_directory'), true)
  assert.equal(restrictCalls.at(-1).deny.includes('mcp__pubmed__search'), true)
  assert.equal(restrictCalls.at(-1).deny.includes('spawn_teammate'), false)
  assert.match(guardFns.at(-1)({ name: 'spawn_teammate' }), /must not invoke tools/)

  // Stateful DSH simulation: restrict() hides matching global tools and emits tools/change.
  // Re-running on tools/change must converge monotonically in 1 call (zero oscillation / off() ping-pong).
  presetId = STANDARD_ID
  const stateGlobals = [
    { name: 'qn_evaluator_run' },
    { name: 'agent_teams_create' },
    { name: 'working_directory' },
    { name: 'mcp__pubmed__search' },
  ]
  const stateOwn = [{ name: 'med_cli' }, { name: 'spawn_teammate' }]
  const denyFilters = []
  let restrictOpCount = 0
  let offOpCount = 0
  let changeListeners = []
  const statefulAgent = {
    session: { id: 'sess-stateful-iso' },
    ctx: {
      tools: {
        restrict(rule) {
          restrictOpCount++
          const set = new Set(rule.deny || [])
          denyFilters.push(set)
          for (const fn of [...changeListeners]) fn()
          return () => {
            offOpCount++
            const idx = denyFilters.indexOf(set)
            if (idx >= 0) denyFilters.splice(idx, 1)
            for (const fn of [...changeListeners]) fn()
          }
        },
        guard() { return () => {} },
      },
      on(ev, fn) {
        if (ev === 'tools/change') changeListeners.push(fn)
        return () => { changeListeners = changeListeners.filter(x => x !== fn) }
      },
    },
  }
  const statefulCtx = {
    agentPresets: { presetForSession: () => STANDARD_ID },
    tools: {
      definitions(agentArg) {
        if (!agentArg) return stateGlobals
        const visibleGlobals = stateGlobals.filter(d => !denyFilters.some(f => f.has(d.name)))
        return [...visibleGlobals, ...stateOwn]
      },
    },
  }
  const statefulDisposers = []
  restrictCreatorDiscovery(statefulCtx, { agent: statefulAgent }, statefulDisposers, new AbortController().signal, { isManagedChild: false })
  assert.equal(restrictOpCount, 1)
  assert.equal(offOpCount, 0)
  // Simulate install triggering repeated tools/change notifications -> 0 new restrict/off calls
  for (let i = 0; i < 5; i++) for (const fn of [...changeListeners]) fn()
  assert.equal(restrictOpCount, 1)
  assert.equal(offOpCount, 0)
  // Simulate a new plugin adding a global tool later -> exactly 1 incremental restrict() call, still 0 off() calls
  stateGlobals.push({ name: 'bot_team_list' })
  for (const fn of [...changeListeners]) fn()
  assert.equal(restrictOpCount, 2)
  assert.equal(offOpCount, 0)
  assert.equal(statefulCtx.tools.definitions(statefulAgent).some(d => d.name === 'bot_team_list'), false)
  assert.equal(statefulCtx.tools.definitions(statefulAgent).some(d => d.name === 'med_cli'), true)
  for (const off of statefulDisposers.splice(0).reverse()) off()
  assert.equal(offOpCount, 2)

  // Managed children are skipped by host discovery filter
  const before = restrictCalls.length
  restrictCreatorDiscovery(hostCtx, { agent: makeAgent() }, disposers, new AbortController().signal, { isManagedChild: true })
  assert.equal(restrictCalls.length, before)

  // silenceHostContext suppresses harness:source and app:web-surface
  const sections = []
  const contexts = []
  rootPlugin.apply({
    systemPrompt: {
      section(def) { sections.push(def) },
      context(def) { contexts.push(def) },
    },
  }, { silenceHostContext: true })
  assert.equal(sections.some(s => s.name === 'harness:source' && s.text === '' && s.interpolate === false), true)
  assert.equal(contexts.some(c => c.name === 'app:web-surface' && c.text === '' && c.interpolate === false), true)
})

test('6. Phase 1B bundles add compaction + present, observations prefer meta, replace skips after settled result, and turnBoundaryOf is O(1)', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p1b-'))
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
  const bundle = await createBundle(root, {
    experimentId: 'exp-p1b',
    versionId: 'v1',
    spec: { name: 'Compact Test', instructions: 'Run concise workflows.', tools: ['files', 'web'] },
    selfName: 'sagemed-harness',
    parseYaml: async () => ({}),
  })
  const patchSrc = await fs.readFile(path.join(bundle.directory, 'cordis.patch.yml'), 'utf8')
  const isoSrc = await fs.readFile(path.join(bundle.directory, 'creator-isolation.mjs'), 'utf8')
  assert.match(patchSrc, /@deepseek-ai\/dsh-tool-present/)
  assert.match(patchSrc, /compaction-tool-result-pruner/)
  assert.match(patchSrc, /\/creator-isolation/)
  assert.match(isoSrc, /harness:source/)

  const projected = projectMedCliForModel({
    ok: true, status: 'completed', command: 'search',
    ownerSessionId: 'secret-owner',
    diagnostic: 'verbose traceback',
    data: {
      diagnostic: 'inner diag',
      ownerSessionId: 'inner-owner',
      plan: { kind: 'ready', actions: [{ step: 'giant-plan' }] },
      items: [{ entryId: 'skill:org/x', kind: 'skill', name: 'X', trust: 'trusted', description: 'long desc' }],
    },
  })
  assert.equal(projected.diagnostic, undefined)
  assert.equal(projected.ownerSessionId, undefined)
  assert.equal(projected.data.diagnostic, undefined)
  assert.equal(projected.data.plan.actions, undefined)
  assert.equal(projected.data.items[0].entryId, 'skill:org/x')

  const callObs = observeToolCall('med_http_query', { url: 'https://rest.uniprot.org/uniprotkb/P04637.json' })
  const resObs = observeToolResult(callObs, { content: [{ type: 'text', text: 'raw truncated body' }] }, { ok: true, finalHost: 'rest.uniprot.org', status: 200 })
  assert.equal(resObs.sourceHost, 'rest.uniprot.org')
  assert.equal(resObs.reportedOutcome, 'success')

  // tool-evidence skips surfaceOp.op === 'replace' once settled tool/result is recorded
  const eventsFile = path.join(root, 'events.jsonl')
  const rows = [
    { type: 'tool/call', seq: 1, data: { callId: 'c-ev-1', name: 'med_http_query', arguments: { url: 'https://rest.uniprot.org/uniprotkb/P04637.json' } } },
    { type: 'tool/result', seq: 2, data: { meta: { ok: true, finalHost: 'rest.uniprot.org' }, message: { toolCallId: 'c-ev-1', isError: false, content: [{ type: 'text', text: '{"primaryAccession":"P04637"}' }] } } },
    { type: 'tool/result', seq: 3, surfaceOp: { op: 'replace' }, data: { message: { toolCallId: 'c-ev-1', isError: false, content: [{ type: 'text', text: '[pruned summary]' }] } } },
  ]
  await fs.writeFile(eventsFile, rows.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  const evRes = evaluateCellToolEvidence({
    task: {
      id: 't-ev',
      toolEvidence: { required: true, minCalls: 1, requiredHosts: ['rest.uniprot.org'], requiredSubjects: ['P04637'], requireResultMatch: true },
    },
    contract: { capabilityBindings: { web: true } },
    run: {
      toolCalls: [{
        callId: 'c-ev-1',
        name: 'med_http_query',
        status: 'completed',
        settled: true,
        observation: { sourceHost: 'rest.uniprot.org', reportedOutcome: 'success' },
      }],
    },
    eventsPath: eventsFile,
  })
  assert.equal(evRes.status, 'passed', JSON.stringify(evRes.reasons))

  // nativeTurnIdentity prefers O(1) agents.turnBoundaryOf(session)
  const fakeCtx = {
    agents: {
      turnBoundaryOf: () => ({ openTurnStartSeq: 12, lastTurn: 4 }),
    },
  }
  const turn = nativeTurnIdentity({
    baseSeq: 5,
    snapshot: () => { throw new Error('Should not scan full event history when turnBoundaryOf is available') },
  }, fakeCtx)
  assert.deepEqual(turn, { turn: 4, seq: 12 })
})

test('7. Phase 2A dynamic when gating, distillSessionPreview intersection, saveDistilledAgent & rollback', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sagemed-p2a-'))
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }) })
  const mock = makeStandardMockCtx(root)
  const service = new CreatorService(mock.ctx, { root, selfName: 'sagemed-harness', runtime: { capabilities: () => ({ missing: {} }) } })
  const ecosystem = { executeTool: async () => ({ ok: true }) }
  registerStandardTools(mock.ctx, service, ecosystem)
  const sessionId = 'sess-gate-1'
  const agent = mock.makeAgent(sessionId)
  service.attachWorkbenchCreatorGuidance(agent)

  // medical_creator starts hidden behind when() and guidance is empty
  const whenFn = mock.toolOpts.get('medical_creator')?.when
  assert.equal(typeof whenFn, 'function')
  assert.equal(whenFn({ agent }), false)
  const guideHook = mock.contextHooks.find(h => h.name === 'qingnang-workbench:creator-guidance')
  assert.equal(guideHook.text(), '')

  // Turning Auto-Optimize toggle ON then OFF is 100% reversible (never leaves ghost creatorLatchedSessions)
  service.setOptimizationPreferences({ sessionId, preferences: { patience: 1, repetitions: 2 } })
  assert.equal(whenFn({ agent }), true)
  assert.match(guideHook.text(), /medical_creator/)
  assert.notEqual(service.store.state.creatorLatchedSessions?.[sessionId], true)
  service.setOptimizationPreferences({ sessionId, preferences: null })
  assert.equal(whenFn({ agent }), false)
  assert.equal(guideHook.text(), '')

  // Default maxRounds contract SSOT is 1 (matching UI 1-round default)
  const { validateContract } = await import('../../integrations/shusheng-qingnang/lib/creator/contracts.js')
  const defaultContract = validateContract({
    name: 'SSOT Default',
    tasks: [{ id: 't1', input: 'q', checks: [{ type: 'equals', value: 'ok' }] }],
    evaluation: { mode: 'checks', repetitions: 2 },
  })
  assert.equal(defaultContract.maxRounds, 1)

  // enable_creator monotonically unlocks medical_creator and guidance on STANDARD_ID
  const unlockRes = await mock.callTool('med_activate_component', { action: 'enable_creator' }, { agent, callId: 'call-unlock', signal: new AbortController().signal })
  assert.equal(unlockRes.status, 'creator-enabled')
  assert.equal(whenFn({ agent }), true)
  assert.match(guideHook.text(), /medical_creator/)

  // Distill preview intersects against Host-allowed tools & excludes needsConfig components
  const opId = 'b'.repeat(64)
  service.recordStandardToolUse(sessionId, 'med_http_query')
  service.recordStandardComponent(sessionId, { kind: 'skill', entryId: 'skill:org/ok', operationId: opId, name: 'ok-skill', status: 'ready' })
  service.distiller = async () => ({
    name: '序列解读助手',
    description: '通用序列分析',
    instructions: '1. 并行检索数据库',
    selectedTools: ['web', 'shell', 'files'],
    selectedComponentIds: ['skill:org/ok', 'skill:org/injected'],
  })
  const preview = await service.distillSessionPreview({ sessionId })
  assert.equal(preview.name, '序列解读助手')
  assert.deepEqual(preview.tools.map(x => x.id), ['web', 'files'])
  assert.deepEqual(preview.components.map(c => ({ id: c.entryId, selected: c.selected })), [{ id: 'skill:org/ok', selected: true }])

  // Rollback when directInstaller fails
  let removed = null
  service.directInstaller = {
    installBundle: async () => ({ application: 'failed' }),
    listBundles: async () => [{ name: '@qn-med/rollback' }],
    removeBundle: async n => { removed = n },
  }
  await assert.rejects(
    () => service.saveDistilledAgent({ sessionId, name: 'Rollback Test', instructions: 'Follow protocol.', selectedTools: ['web'] }),
    /组件安装未生效/,
  )
  assert.equal(Object.keys(service.store.state.agents).length, 0)
  assert.equal(Object.keys(service.store.state.experiments).length, 0)

  // Atomic save when directInstaller applies and registers preset into agentPresets
  const installedPresets = new Map()
  mock.ctx.agentPresets.list = async () => [...installedPresets.keys()].map(id => ({ id, broken: null }))
  mock.ctx.agentPresets.readDocument = async id => ({ content: installedPresets.get(id) })
  service.directInstaller = {
    installBundle: async (bundleDir, opts) => {
      const patch = JSON.parse(await fs.readFile(path.join(bundleDir, 'cordis.patch.yml'), 'utf8'))
      const preset = patch.flatMap(p => p.insert ?? []).find(p => p.name === '@deepseek-ai/dsh-agent-preset')
      if (preset?.config?.id) installedPresets.set(preset.config.id, JSON.stringify(preset.config.plugins))
      return { application: 'applied', requestId: opts.requestId }
    },
  }
  const saved = await service.saveDistilledAgent({ sessionId, name: 'TP53 解读助手', description: '通用解读', instructions: '1. 查询数据库', selectedTools: ['files', 'web'] })
  assert.equal(saved.ok, true)
  assert.equal(saved.agent.name, 'TP53 解读助手')
  assert.equal(saved.agent.version, 'v1')
  assert.equal(saved.agent.evidence, 'distilled-from-session')
  assert.ok(service.store.state.agents[saved.experimentId])
  assert.ok(service.store.state.experiments[saved.experimentId])
  const jobStatus = service.distillJobStatus(saved.jobId)
  assert.equal(jobStatus.status, 'completed')
  assert.equal(removed === null || typeof removed === 'string', true)
})

test('8. Phase 2B server routes enforce CSRF and wire distill-preview / distill-save / enable-creator', async () => {
  let registeredRoute = null
  const mockCreator = {
    store: { root: os.tmpdir() },
    ecosystem: { jobs: { list: async () => [] } },
    summary: () => ({ creatorPresetId: CREATOR_ID, standardPresetId: STANDARD_ID, agents: [], experiments: [] }),
    resumeStartup: async () => ({status:'passed'}),
    registerBenchmark: body => ({ok:true,...body}),
    latchCreatorForSession: sid => ({ ok: true, sessionId: sid, latched: true }),
    answerHistory: ({sessionId,turn}) => ({sessionId,turn,versions:[]}),
    distillSessionPreview: async ({ sessionId }) => ({ sessionId, name: 'Demo', description: 'D', instructions: 'I', tools: [], components: [] }),
    saveDistilledAgent: async body => ({ ok: true, jobId: body.jobId || 'j1', agent: { id: 'exp-1', name: body.name, version: 'v1' } }),
    cancelDistillJob: jobId => ({ ok: true, id: jobId, status: 'cancelled' }),
    distillJobStatus: jobId => ({ id: jobId, phase: 'saved', status: 'completed', experimentId: 'exp-1', versionId: 'v1', error: null }),
  }
  const { disposer } = registerServer(
    { connection: { requestRejection: () => undefined }, webServer: { register(r) { registeredRoute = r; return () => {} } } },
    { catalogDir: os.tmpdir() },
    { entries: [], evalTasks: { tasks: [] } },
    {},
    {},
    { creator: mockCreator, getMarket: async () => ({}), taskFactory: () => ({ catalog: () => {}, dispose: () => {} }) },
  )
  try {
    const invoke = (method, urlPath, { headers = {}, body } = {}) => new Promise(resolve => {
      const chunks = body !== undefined ? [Buffer.from(JSON.stringify(body))] : []
      const req = Object.assign(Readable.from(chunks), {
        method, url: `/api/qingnang-creator${urlPath}`,
        headers: { host: '127.0.0.1:43129', ...headers },
        socket: {},
      })
      const res = {
        statusCode: 200, writableEnded: false, _chunks: [],
        on() {}, off() {},
        writeHead(status) { this.statusCode = status },
        end(chunk) { if (chunk) this._chunks.push(Buffer.from(chunk)); this.writableEnded = true; resolve({ status: this.statusCode, json: JSON.parse(Buffer.concat(this._chunks).toString('utf8')) }) },
      }
      registeredRoute.handler(req, res)
    })

    const getRes = await invoke('GET', '/creator')
    assert.equal(getRes.status, 200, JSON.stringify(getRes.json))
    const csrf = getRes.json.csrfToken

    const startup = {sessionId:'s1',experimentId:'exp-1',versionId:'v1',operationId:'op-1'}
    const headers = {'content-type':'application/json','x-qingnang-creator-csrf':csrf}
    for (const [path,method,body] of [
      ['/creator/save','resolveSave',{requestId:'pending',decision:'confirm'}],
      ['/creator/save-version','saveLibraryVersion',{experimentId:'exp-1',versionId:'v1',expectedBundleDigest:'a'.repeat(64)}]
    ]) {
      for (const [saveDecision,status] of [['rejected',403],['cancelled',409]]) {
        mockCreator[method]=async()=>{throw Object.assign(Error('internal native message'),{stage:'pre-dispatch',operationPerformed:false,saveDecision})}
        const response=await invoke('POST',path,{body,headers})
        assert.equal(response.status,status)
        assert.equal(response.json.saveDecision,saveDecision)
        assert.doesNotMatch(response.json.error,/internal native message/)
      }
      mockCreator[method]=async()=>{throw Object.assign(Error('unknown installation outcome'),{saveDecision:'rejected'})}
      const unknown=await invoke('POST',path,{body,headers})
      assert.equal(unknown.status,500)
      assert.equal(unknown.json.saveDecision,undefined)
    }
    assert.equal((await invoke('POST','/creator/resume-startup',{body:startup,headers:{'content-type':'application/json'}})).status,403)
    assert.equal((await invoke('POST','/creator/resume-startup',{body:{...startup,operationId:'../bad'},headers})).status,400)
    assert.equal((await invoke('POST','/creator/resume-startup',{body:startup,headers})).json.status,'passed')
    const benchmark = {sessionId:'s1',runId:'qa',rsi:{enabled:true,maxRounds:2}}
    assert.equal((await invoke('POST','/creator/benchmark',{body:benchmark,headers:{'content-type':'application/json'}})).status,403)
    assert.equal((await invoke('POST','/creator/benchmark',{body:benchmark,headers:{...headers,origin:'https://other.invalid'}})).status,403)
    assert.deepEqual((await invoke('POST','/creator/benchmark',{body:benchmark,headers})).json,{ok:true,...benchmark})
    const noCsrf = await invoke('POST', '/creator/workbench/enable-creator', { headers: { 'content-type': 'application/json' }, body: { sessionId: 's1' } })
    assert.equal(noCsrf.status, 403)

    const enableRes = await invoke('POST', '/creator/workbench/enable-creator', { headers: { 'content-type': 'application/json', 'x-qingnang-creator-csrf': csrf }, body: { sessionId: 's1' } })
    assert.equal(enableRes.status, 200)
    assert.equal(enableRes.json.latched, true)
    const history='/creator/answer-history', request={sessionId:'s1',turn:2}
    assert.equal((await invoke('POST',history,{body:request,headers:{'content-type':'application/json'}})).status,403)
    for (const body of [{...request,turn:0},{...request,sessionId:'../invalid'},{...request,extra:true}])
      assert.equal((await invoke('POST',history,{headers,body})).status,400)
    assert.deepEqual((await invoke('POST',history,{headers,body:request})).json,{...request,versions:[]})

    const prevRes = await invoke('POST', '/creator/distill-preview', { headers: { 'content-type': 'application/json', 'x-qingnang-creator-csrf': csrf }, body: { sessionId: 's1' } })
    assert.equal(prevRes.status, 200)
    assert.equal(prevRes.json.name, 'Demo')

    const saveRes = await invoke('POST', '/creator/distill-save', { headers: { 'content-type': 'application/json', 'x-qingnang-creator-csrf': csrf }, body: { sessionId: 's1', name: 'Demo', instructions: 'Run.' } })
    assert.equal(saveRes.status, 200)
    assert.equal(saveRes.json.agent.version, 'v1')

    const statusRes = await invoke('GET', '/creator/distill-save/status?jobId=j1')
    assert.equal(statusRes.status, 200)
    assert.equal(statusRes.json.status, 'completed')

    const cancelRes = await invoke('POST', '/creator/distill-save/cancel', { headers: { 'content-type': 'application/json', 'x-qingnang-creator-csrf': csrf }, body: { jobId: 'j1' } })
    assert.equal(cancelRes.status, 200)
    assert.equal(cancelRes.json.status, 'cancelled')
  } finally {
    disposer()
  }
})
