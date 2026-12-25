// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {pathToFileURL} from 'node:url'
import {stringify} from 'yaml'
import {run} from '../../../core/shared/process.js'
import {withInstallSandbox} from '../../../core/installer/engine/install-execution.js'
import {stdioMcpProbeTimeoutMs} from '../../../core/installer/runtime/mcp.js'
import {nativeRows, runtimePaths} from '../../metaharness/runtime.js'
import {loadSettings} from '../../metaharness/settings.js'
import {generatedPluginHarness, type GeneratedPluginArtifact} from '../generated-plugin-install.js'
import type {GeneratedSkillArtifact} from '../generated-skill-install.js'
import type {Binding} from './route-skill.js'
import {installationDiagnostic} from '../user-entry-install-check.js'

interface Conflict {kind: 'replacement' | 'tool' | 'skill'; name: string; entryIds: string[]}
export interface JointCheck {
  status: 'not-applicable' | 'passed' | 'failed'
  participants: Array<{entryId: string; entryVersion: string}>
  conflicts: Conflict[]; reason?: string
  configurationVerified: boolean; runtimeVerified: boolean
  registeredTools?: Array<{entryId: string; tool: string}>
  bindings?: Array<Binding & {owner: string; hostVisible: boolean}>
}
function duplicates(kind: Conflict['kind'], registrations: Array<[string, string]>) {
  const owners = new Map<string, Set<string>>()
  for (const [name, id] of registrations) {
    if (!owners.has(name)) owners.set(name, new Set())
    owners.get(name)!.add(id)
  }
  return [...owners].flatMap(([name, ids]) => ids.size > 1 ? [{kind, name, entryIds: [...ids]}] : [])
}

export interface JointProfile {home: string; profile: 'joint'; ids: ReadonlySet<string>}

const hostTimeoutMs=60_000
// Joint startup boots the host and starts the catalog providers again.
// Reserve one bounded startup window for the group, not one per tool.
export function jointRuntimeTimeoutMs(joint?:Pick<JointProfile,'ids'>) {
  return hostTimeoutMs+(joint?.ids.size ? stdioMcpProbeTimeoutMs : 0)
}

async function prepareProfile(home:string) {
  const profile = join(home,'profiles','joint')
  await mkdir(profile,{recursive:true})
  await writeFile(join(profile,'package.json'),JSON.stringify({name:'joint',private:true,dsh:{profile:{bundles:['@deepseek-ai/dsh-base']}}}),{flag:'wx'})
  return profile
}

/** Keep the real MCP installs alive through the host visibility check. Each
 * build owns its home and removes it even if registration or validation fails. */
export async function withJointProfile<T>(bindings:readonly Binding[], offline:boolean,
  build:(joint?:JointProfile)=>Promise<T>):Promise<T> {
  const ids=new Set(bindings.filter(b=>b.required && b.entryId.startsWith('mcp:') && !b.entryId.startsWith('mcp:user/added/')).map(b=>b.entryId))
  if (!ids.size || offline || process.env.DSH_MED_OFFLINE==='1') return build()
  const parent=await mkdtemp(join(tmpdir(),'med-combination-'))
  try {
    const result=await withInstallSandbox(join(parent,'sandbox'),false,async home=>{
      assert(home)
      await prepareProfile(home)
      return build({home,profile:'joint',ids})
    })
    return result.value
  } finally {await rm(parent,{recursive:true,force:true})}
}

// Mount only the frozen modules, in a disposable named Profile. The registration observer
// forwards calls to the real host and preserves their return values and cleanup handlers.
async function mountTogether(artifacts: GeneratedPluginArtifact[], result: JointCheck, skills: GeneratedSkillArtifact[], joint?:JointProfile) {
  const settings = await loadSettings()
  const {bin, modules} = await runtimePaths(settings)
  const home = joint?.home ?? await mkdtemp(join(tmpdir(), 'med-joint-'))
  try {
    const profile = joint ? join(home,'profiles',joint.profile) : await prepareProfile(home)
    const disabled = new Set(['session-title-llm', 'hmr'])
    for (const skill of skills) {
      const dir = join(home, 'skills', skill.name)
      await mkdir(dir, {recursive: true})
      const manifest = skill.files.find(f => f.path === 'SKILL.md')!
      await writeFile(join(dir, 'SKILL.md'), manifest.content, {flag: 'wx'})
    }
    const inserts = []
    for (const a of artifacts) {
      const replaces = generatedPluginHarness(a)?.replaces ?? []
      if (replaces.length) {
        const rows = await nativeRows(settings, 'sdk')
        for (const name of replaces) {
          const id = rows.get(name)
          assert(id, 'unknown native replacement ' + name)
          disabled.add(id)
        }
      }
      const dir = join(profile, 'entry-' + a.digest.slice(0, 24))
      await mkdir(dir)
      await writeFile(join(dir, 'index.mjs'), a.files.find(f => f.path === 'index.mjs')!.content)
      await writeFile(join(dir, 'observe.mjs'), `
        import * as plugin from './index.mjs'
        export * from './index.mjs'
        export async function apply(ctx, ...args) {
          const id = ${JSON.stringify(a.entryId)}
          const observed = new Proxy(ctx, {get(target, key) {
            const value = Reflect.get(target, key, target)
            if (key !== 'tools' || !value) return value
            return new Proxy(Object.create(value), {get(_, prop) {
              if (prop === 'register') return (def, ...options) => {
                console.log('JOINT_TOOL:' + JSON.stringify([def.name, id]))
                return value.register(def, ...options)
              }
              const member = value[prop]
              return typeof member === 'function' ? member.bind(value) : member
            }})
          }})
          const dispose = await plugin.apply(observed, ...args)
          console.log('JOINT_ACTIVE:' + id)
          return dispose
        }
      `)
      inserts.push({id: 'entry-' + a.digest.slice(0, 24), name: pathToFileURL(join(dir, 'observe.mjs')).href})
    }
    await writeFile(join(profile, 'cordis.patch.yml'), stringify([...Array.from(disabled, id => ({id, disabled: true})), ...(inserts.length ? [{insert: inserts}] : [])]))
    const env = {PATH: process.env.PATH, LANG: 'C.UTF-8', DSH_HOME: home, ...('electron' in process.versions ? {ELECTRON_RUN_AS_NODE: '1'} : {})}
    const opts = {cwd: profile, env, timeoutMs: hostTimeoutMs, maxOutputBytes: 4 * 1024 * 1024}
    const dump = await run([process.execPath, bin, '--profile', 'joint', '--dump-config'], opts)
    assert(dump.exitCode === 0 && inserts.every(row => dump.stdout.includes(row.name)), 'DSH --dump-config did not confirm every joint plugin. ' + dump.stderr.slice(-800))
    result.configurationVerified = true
    const url = (path: string) => JSON.stringify(pathToFileURL(join(modules, '@deepseek-ai', path)).href)
    const script = `
      import {runProfile} from ${url('dsh/lib/profile-boot.js')}
      import {createLaunchEnvironmentSnapshot} from ${url('dsh-launch-environment/lib/index.js')}
      const app = await runProfile({environment:createLaunchEnvironmentSnapshot([{source:'process',values:process.env}]),profile:'joint',patchFiles:[],args:[]})
      try {
        console.log('JOINT_VISIBLE:' + JSON.stringify(app.ctx.tools.definitions().map(t => t.name)))
        if (${skills.length}) console.log('JOINT_SKILLS:' + JSON.stringify((await app.ctx.skills.list({})).map(s => s.name)))
      }
      finally {await app.shutdown.shutdown(0)}
    `
    const live = await run([process.execPath, '--input-type=module', '-e', script], {...opts,timeoutMs:jointRuntimeTimeoutMs(joint)})
    const lines = live.stdout.split(/\r?\n/)
    if (live.limitError) {
      const listed=lines.some(s=>s.startsWith('JOINT_VISIBLE:')) &&
        (!skills.length || lines.some(s=>s.startsWith('JOINT_SKILLS:')))
      const phase=listed?'shutdown':'startup'
      throw new Error('DSH joint '+phase+' failed. '+live.limitError+'。请核对'+
        (listed?'联合 Profile 的进程退出与资源清理。':'联合 Profile 的启动和工具注册。')+
        '已单独安装的组件仍需联合验收。')
    }
    const registrations: Array<[string, string]> = []
    for (const line of lines.filter(s => s.startsWith('JOINT_TOOL:'))) {
      const pair = JSON.parse(line.slice('JOINT_TOOL:'.length))
      assert(Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && artifacts.some(a => a.entryId === pair[1]), 'invalid tool registration')
      registrations.push([pair[0], pair[1]])
    }
    result.conflicts = duplicates('tool', registrations)
    if (result.conflicts.length) return
    const visible = lines.find(line => line.startsWith('JOINT_VISIBLE:'))
    assert(live.exitCode === 0 && visible && artifacts.every(a => lines.includes('JOINT_ACTIVE:' + a.entryId)), 'DSH joint startup failed. ' + live.stderr.slice(-1000))
    const names = JSON.parse(visible.slice('JOINT_VISIBLE:'.length))
    assert(Array.isArray(names) && names.every(n => typeof n === 'string') && new Set(names).size === names.length && registrations.every(([name]) => names.includes(name)), 'DSH tool registration is incomplete or ambiguous')
    if (skills.length) {
      const listed = lines.find(line => line.startsWith('JOINT_SKILLS:'))
      const available = listed && JSON.parse(listed.slice('JOINT_SKILLS:'.length))
      assert(Array.isArray(available) && skills.every(s => available.filter(n => n === s.name).length === 1), 'DSH Skill discovery is incomplete or ambiguous')
    }
    result.registeredTools = registrations.map(([tool, entryId]) => ({entryId, tool}))
    for (const binding of result.bindings ?? []) {
      binding.hostVisible = names.includes(binding.tool) && (!binding.entryId.startsWith('dsh-plugin:') ||
        registrations.some(([name, id]) => name === binding.tool && id === binding.entryId))
    }
    const missing = result.bindings?.filter(b => b.required && !b.hostVisible) ?? []
    if (missing.length) {
      result.reason = '临时 DSH Profile 缺少必需工具 ' + missing.map(b => b.tool).join(', ')
      return
    }
    result.runtimeVerified = true
  } finally {if (!joint) await rm(home, {recursive: true, force: true})}
}

/** A draft can bind an unambiguous observed registration. This probe grants no admission. */
export async function observeDraftTool(artifact: GeneratedPluginArtifact) {
  const result: JointCheck = {status: 'not-applicable', participants: [], conflicts: [], configurationVerified: false, runtimeVerified: false}
  await mountTogether([artifact], result, [])
  const found = result.registeredTools?.filter(r => r.entryId === artifact.entryId)
  assert(result.runtimeVerified && found?.length === 1, '插件未注册唯一可见的 DSH 工具')
  return found[0]!.tool
}

export async function checkPluginCombination(artifacts: GeneratedPluginArtifact[], skills: GeneratedSkillArtifact[] = [],
    bindings: Array<Binding & {owner: string}> = [], joint?:JointProfile): Promise<JointCheck> {
  const participants = [...artifacts, ...skills].map(({entryId, entryVersion}) => ({entryId, entryVersion}))
  const result: JointCheck = {status: 'not-applicable', participants, conflicts: [], configurationVerified: false, runtimeVerified: false}
  if (bindings.length) result.bindings = bindings.map(b => ({...b, hostVisible: false}))
  if (participants.length < 2 && !bindings.some(b => b.required)) return result
  try {
    result.conflicts = duplicates('replacement', artifacts.flatMap(a =>
      (generatedPluginHarness(a)?.replaces ?? []).map((name): [string, string] => [name, a.entryId])))
    result.conflicts.push(...duplicates('skill', skills.map(a => [a.name, a.entryId])))
    if (!result.conflicts.length) await mountTogether(artifacts, result, skills, joint)
    result.status = result.conflicts.length || result.reason ? 'failed' : 'passed'
  } catch (error) {
    result.status = 'failed'
    result.reason = installationDiagnostic(error)
  }
  return result
}

export function jointPassed(joint: JointCheck) {
  if (joint.conflicts?.length || joint.bindings?.some(b => b.required && !b.hostVisible)) return false
  return joint.status === 'not-applicable' ? joint.participants.length < 2 && !joint.bindings?.some(b => b.required)
    : joint.status === 'passed' && joint.configurationVerified && joint.runtimeVerified
}

// Publish only joint observations. Per-component eligibility is always computed
// from these facts, including when reviewing an earlier saved build.
export function jointCheckView(joint: JointCheck): JointCheck {
  const {participants, conflicts, configurationVerified, runtimeVerified, reason, registeredTools, bindings} = joint
  return {
    status: jointPassed(joint) ? joint.status : 'failed',
    participants, conflicts, configurationVerified, runtimeVerified,
    ...(reason ? {reason} : {}), ...(registeredTools ? {registeredTools} : {}), ...(bindings ? {bindings} : {})
  }
}
