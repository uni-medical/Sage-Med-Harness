// LOCKED: false
import assert from 'node:assert/strict'
import {mkdir, readdir, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {integrationTasks} from '../create/entry-integration-task.js'
import {readIntakeFile} from '../../core/shared/fs-lock.js'
import {providerProcessEnvironment} from '../../core/installer/runtime/provider-process-environment.js'
import {run} from '../../core/shared/process.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {MAX_HARNESS_ENTRIES, object, identifier, parseUnambiguousJson, text} from './manifest.js'
import {skillResourceDirectory} from './participation.js'
import type {assemblePresetBundle} from './preset-bundle.js'
import type {runtimePaths} from './runtime.js'

type RuntimePaths = Awaited<ReturnType<typeof runtimePaths>>
type BundleReceipt = Awaited<ReturnType<typeof assemblePresetBundle>>
export type PresetProbeEvidence = {
  profile: string; presetId: string; sessionId: string; modelRequests: number
  visibleTools: string[]; skills: string[]; skill?: string
}
const profile = 'preset-agent-smoke'
const evidencePrefix = 'DSH_MED_PRESET_AGENT:'

/** Run in the isolated DSH process so boot and shutdown share the probe deadline. */
export async function checkPresetAgent(modules: string, specPath: string) {
  const spec = object(parseUnambiguousJson((await readIntakeFile(specPath, false, 1024 * 1024))!.toString('utf8')),
    ['presetId', 'instructions', 'provider', 'skills'])
  const presetId = identifier(spec.presetId)
  const instructions = text(spec.instructions, 'Preset instructions', 24000)
  const provider = text(spec.provider, 'Skill provider', 100)
  assert(Array.isArray(spec.skills) && spec.skills.length <= MAX_HARNESS_ENTRIES, 'invalid bundled Skill list')
  const skills = spec.skills.map(name => text(name, 'Skill name', 256))
  const load = (name: string, file = 'index.js') => import(pathToFileURL(join(modules, '@deepseek-ai', name, 'lib', file)).href)
  const {runProfile} = await load('dsh', 'profile-boot.js')
  const {createLaunchEnvironmentSnapshot} = await load('dsh-launch-environment')
  const {LlmAdapter} = await load('dsh-llm')
  const app = await runProfile({
    profile, patchFiles: [], args: [],
    environment: createLaunchEnvironmentSnapshot([{source: 'process', values: process.env}]),
  })
  let evidence: PresetProbeEvidence | undefined
  try {
    const presets = app.ctx.get('agentPresets')
    assert(presets, 'Native Profile has no Agent Preset registry')
    const registered = await presets.resolve(presetId)
    assert(registered.id === presetId && !registered.broken, 'Preset did not load: ' + JSON.stringify(registered))
    const {runTask, completed} = integrationTasks(app.ctx, LlmAdapter, assert)
    const skill = skills[0], reply = 'Preset smoke task completed.'
    const responses = skill ? [{tool: 'skill', arguments: {name: skill}}, reply] : [reply]
    const {requests, events} = await runTask({
      prompt: 'Run the Preset smoke task using the installed composition.',
      responses,
      async before(agent) {
        assert.equal(await presets.select(agent, presetId), presetId)
        assert.equal(presets.presetForSession(agent.session), presetId)
        assert.equal(presets.composedPreset(agent.ctx), presetId)
        for (const name of skills) {
          const installed = await app.ctx.skills.get(name, {cwd: process.cwd(), scope: agent})
          assert.equal(installed?.provider, provider, 'Preset Skill is missing or shadowed: ' + name)
        }
      },
    })
    assert.equal(requests.length, responses.length)
    assert(JSON.stringify(requests[0].messages).includes(JSON.stringify(instructions).slice(1, -1)),
      'Preset instructions missing from the first model request')
    const visibleTools = requests[0].tools.map((tool: {name: string}) => tool.name) as string[]
    if (skill) {
      assert(visibleTools.includes('skill'), 'Skill tool missing from the first model request')
      const call = events.find(event => event.type === 'tool/call' && event.data.name === 'skill')
      assert(call, 'Native Agent did not call the Skill tool')
      const result = events.find(event => event.type === 'tool/result' && event.data.message.toolCallId === call.data.callId)
      assert(result && !result.data.message.isError && skillResourceDirectory(call.data.arguments, result.data.message.content),
        'Skill tool did not return the bundled instructions')
      assert(requests[1].messages.some((message: {role: string; toolCallId?: string; content: unknown[]}) =>
        message.role === 'tool' && message.toolCallId === call.data.callId && skillResourceDirectory(call.data.arguments, message.content)),
      'Skill result did not reach the next model request')
    }
    const answer = events.findLast(event => event.type === 'assistant/message')
    assert(answer?.data.message.content.some((block: {type: string; text?: string}) => block.type === 'text' && block.text === reply),
      'Native Agent did not deliver its final reply')
    assert(completed[0], 'Native Agent has no completed turn')
    evidence = {profile, presetId, sessionId: completed[0].sessionId, modelRequests: requests.length,
      visibleTools, skills, ...(skill ? {skill} : {})}
  } finally {
    await app.shutdown.shutdown(evidence ? 0 : 1)
  }
  process.stdout.write(evidencePrefix + JSON.stringify(evidence) + '\n')
}

/** Install the exact exported Bundle with DSH and probe the installed revision through a native Agent turn. */
export async function runPresetProbe(
  paths: RuntimePaths, workspace: string, bundle: BundleReceipt, instructions: string,
  onStage: (stage: 'install' | 'agent') => void = () => {},
): Promise<PresetProbeEvidence> {
  const dshHome = join(workspace, 'dsh-home'), profileDirectory = join(dshHome, 'profiles', profile)
  const env = {...providerProcessEnvironment(), DSH_HOME: dshHome, DSH_TELEMETRY_DISABLED: '1'}
  const execute = async (args: string[], label: string) => {
    const result = await run([process.execPath, ...args], {cwd: workspace, env, timeoutMs: 120_000})
    assert.equal(result.exitCode, 0, `${label} failed\n${(result.stderr || result.stdout).slice(-3800)}`)
    return result.stdout
  }
  onStage('install')
  await mkdir(profileDirectory, {recursive: true})
  await writeFile(join(profileDirectory, 'package.json'), JSON.stringify({
    name: profile, private: true, dsh: {profile: {bundles: ['@deepseek-ai/dsh-base']}},
  }))
  await writeFile(join(profileDirectory, 'cordis.patch.yml'), JSON.stringify([
    {id: 'hmr', disabled: true},
    {id: 'session-title-llm', disabled: true},
    {insert: [{id: 'agent-preset-registry', name: '@deepseek-ai/dsh-agent-preset-registry', config: {default: bundle.presetId}}]},
  ]))
  await execute([paths.bin, 'plugin', '--profile', profile, 'add', '--offline', '--ignore-scripts',
    '--store-dir', join(workspace, 'pnpm-store'), bundle.bundleDirectory], 'Install Preset Bundle')
  onStage('agent')
  const directory = join(bundle.bundleDirectory, 'skills')
  const entries = await readdir(directory, {withFileTypes: true}).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  assert(entries.every(entry => entry.isDirectory()), 'Unexpected bundled Skill directory entry')
  const specPath = join(workspace, 'preset-probe.json')
  await writeFile(specPath, JSON.stringify({
    presetId: bundle.presetId, instructions, skills: entries.map(entry => entry.name).sort(),
    provider: 'med-' + snapshotDigest([bundle.bundle.name, bundle.presetId]).slice(0, 24),
  }), {mode: 0o600})
  const probe = `import {checkPresetAgent} from ${JSON.stringify(import.meta.url)}; await checkPresetAgent(process.argv[1], process.argv[2]);`
  const output = await execute(['--input-type=module', '--eval', probe, paths.modules, specPath], 'Run native Preset Agent')
  const observed = output.split(/\r?\n/).find(line => line.startsWith(evidencePrefix))
  assert(observed, 'No native session evidence returned')
  const evidence = object(parseUnambiguousJson(observed.slice(evidencePrefix.length)))
  assert(evidence.profile === profile && evidence.presetId === bundle.presetId
    && typeof evidence.sessionId === 'string' && Number.isSafeInteger(evidence.modelRequests)
    && Array.isArray(evidence.visibleTools) && evidence.visibleTools.every(name => typeof name === 'string')
    && Array.isArray(evidence.skills) && evidence.skills.every(name => typeof name === 'string'), 'invalid native session evidence')
  return evidence as PresetProbeEvidence
}
