// LOCKED: false
import assert from 'node:assert/strict'
import {lstat, mkdir, mkdtemp, readdir, rename, rm, writeFile} from 'node:fs/promises'
import {basename, dirname, join} from 'node:path'
import {resolveGeneratedPlugin} from '../create/generated-plugin-install.js'
import {assertIntakePath, intakeChild, readIntakeFile} from '../../core/shared/fs-lock.js'
import {installComponent, normalizeSkillManifest, providerTreeIntegrity, safeSkillSourcePath} from '../../core/installer/engine/index.js'
import {snapshotDigest} from '../../core/shared/snapshot-digest.js'
import {resolveHarnessEntries} from './generate.js'
import {defaultMechanisms, harnessPersonaPrefix, mechanismNames, type HarnessEntry, type HarnessManifest} from './manifest.js'
import {atomicWrite, harnessDirectory, loadStoredHarness, withHarnessLock} from './store.js'

const dshRange = '>=0.2.2-alpha.2 <=0.2.3-alpha.4 || >=0.3.0-alpha.1 <=0.3.0-rc.4'
const maxBundleBytes = 16 * 1024 * 1024
const maxBundleFiles = 8192
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
export const presetBundleDigest = (directory: string) => providerTreeIntegrity(directory, maxBundleFiles, maxBundleBytes, false)

function checkPresetComposition(harness: HarnessManifest) {
  assert(harness.dsh.baseProfile === 'sdk' && harness.launch.deployment === null,
    'Preset exports use the receiving DSH Profile. Use the default baseProfile and clear launch.deployment.')
  const defaults = defaultMechanisms()
  for (const role of mechanismNames) {
    const selected = {...harness.mechanisms[role]}
    if (!selected.entries?.length) delete selected.entries
    if (selected.entryConfig && !Object.keys(selected.entryConfig).length) delete selected.entryConfig
    if (role === 'contextMemory') {
      delete selected.persona
      delete defaults.contextMemory.persona
    }
    assert(snapshotDigest(selected) === snapshotDigest(defaults[role]),
      `Preset exports inherit ${role} from the receiving DSH Profile. Use subprocess assembly for custom Host mechanisms.`)
  }
  for (const entry of harness.environment.entries) {
    assert(entry.install && (entry.type === 'skill' || entry.type === 'dsh-plugin' && entry.install.source.startsWith('user-plugin:')),
      `Preset export supports Formal Skills and generated environment Plugins. Unsupported Entry: ${entry.entryId}`)
  }
}

type AddFile = (path: string, content: string | Buffer) => Promise<void>

/** Materialize Skills through the existing installer, then preserve their files in the Bundle. */
async function addSkill(entry: HarnessEntry, home: string, names: Set<string>, addFile: AddFile) {
  const outcome = await installComponent(entry.install!.source, {
    type: 'skill', entryTrust: 'formal', dshHome: home, cwd: home, configureUserPath: false,
    reuseExistingSkill: true, verificationMode: 'installation',
    ...(entry.install!.source.startsWith('user-skill:') ? {allowUnreviewed: true} : {}),
  })
  assert(outcome.status === 'installed' && outcome.installedPath, 'Could not prepare Skill for Preset: ' + entry.entryId)
  const directory = outcome.installedPath
  assert(directory === join(home, 'skills', basename(directory)), 'Skill installation escaped preparation directory')
  await assertIntakePath(directory)
  const manifest = await readIntakeFile(join(directory, 'SKILL.md'), false, maxBundleBytes)
  const {name} = normalizeSkillManifest(new TextDecoder('utf-8', {fatal: true}).decode(manifest), basename(directory))
  assert(!names.has(name), 'Duplicate Skill name in Preset: ' + name)
  names.add(name)

  async function visit(relative = ''): Promise<void> {
    const current = relative ? intakeChild(directory, relative) : directory
    for (const item of (await readdir(current, {withFileTypes: true})).sort((a, b) => a.name.localeCompare(b.name))) {
      const path = relative ? `${relative}/${item.name}` : item.name
      safeSkillSourcePath(path)
      assert(item.isDirectory() || item.isFile(), 'Unexpected Skill filesystem entry: ' + path)
      const lower = item.name.toLowerCase()
      if (['.dsh-med-owner.json', '.git', '.gitignore', '.npmignore', '.npmrc', '.netrc', '.pypirc', 'node_modules'].includes(lower) ||
        /^\.env(?:\..*)?$/.test(lower) && !/\.(?:example|sample|template)$/.test(lower)) continue
      if (item.isDirectory()) await visit(path)
      else await addFile(`skills/${name}/${path}`, (await readIntakeFile(intakeChild(directory, path), false, maxBundleBytes))!)
    }
  }
  await visit()
}

/** Emit Cordis entries in the Agent Preset and load packaged Skills with the native filesystem provider. */
async function writePresetPackage(harness: HarnessManifest, presetId: string, directory: string, preparationHome: string) {
  const files: string[] = [], portableNames = new Set<string>(), skills = new Set<string>()
  let size = 0
  const addFile: AddFile = async (path, content) => {
    safeSkillSourcePath(path)
    assert(path.split('/').every(part => !/[<>"|?*]|[. ]$|^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)), 'Unsafe portable Bundle path: ' + path)
    const portableName = path.normalize('NFC').toLowerCase()
    assert(!portableNames.has(portableName), 'Duplicate portable Bundle path: ' + path)
    size += Buffer.byteLength(content)
    assert(files.length < maxBundleFiles && size <= maxBundleBytes, 'Preset Bundle exceeds its portable size or file count limit')
    portableNames.add(portableName)
    const file = intakeChild(directory, path)
    await mkdir(dirname(file), {recursive: true})
    await writeFile(file, content, {flag: 'wx', mode: 0o600})
    files.push(path)
  }

  const packageName = harness.dsh.bundle.name, exports: Record<string, string> = {}
  const plugins: Array<{id: string; name: string; config?: {prefix: string}}> = [
    {id: 'persona', name: '@deepseek-ai/dsh-persona', config: {prefix: harnessPersonaPrefix(harness)}},
  ]
  for (const entry of harness.environment.entries) {
    if (entry.type === 'skill') {
      await addSkill(entry, preparationHome, skills, addFile)
    } else {
      const artifact = await resolveGeneratedPlugin(entry.install!.source)
      const id = 'entry-' + artifact.digest.slice(0, 24)
      for (const file of artifact.files) await addFile(`${id}/${file.path}`, file.content)
      exports['./' + id] = `./${id}/index.mjs`
      plugins.push({id, name: `${packageName}/${id}`})
    }
  }
  if (skills.size) {
    const providerName = 'med-' + snapshotDigest([packageName, presetId]).slice(0, 24)
    await addFile('bundled-skills.mjs', `import { fileURLToPath } from 'node:url'
import { apply as applyFilesystem } from '@deepseek-ai/dsh-skill-filesystem'

export const name = 'metaharness-bundled-skills'
export const inject = ['skills']
export function apply(ctx) {
  return applyFilesystem(ctx, {
    providerName: ${JSON.stringify(providerName)},
    includeDefaultRoots: false,
    customSkillDirs: [fileURLToPath(new URL('./skills/', import.meta.url))],
    watch: false,
  })
}
`)
    exports['./bundled-skills'] = './bundled-skills.mjs'
    plugins.push({id: 'bundled-skills', name: `${packageName}/bundled-skills`}, {id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill'})
  }
  await addFile('cordis.patch.yml', json([{insert: [{
    id: 'preset-' + presetId, name: '@deepseek-ai/dsh-agent-preset', config: {id: presetId, name: presetId, plugins},
  }]}]))
  await addFile('package.json', json({
    ...harness.dsh.bundle, private: true, type: 'module', engines: {dsh: dshRange}, files: files.slice().sort(),
    ...(Object.keys(exports).length ? {exports} : {}),
    ...(skills.size ? {peerDependencies: {'@deepseek-ai/dsh-skill-filesystem': dshRange}} : {}),
    dsh: {bundle: {patch: './cordis.patch.yml'}},
  }))
}

/** Publish an immutable native Bundle after rechecking the selected revision. */
export async function assemblePresetBundle(harness: HarnessManifest, root?: string) {
  const presetId = harness.dsh.preset, manifestDigest = snapshotDigest(harness)
  assert(harness.launch.mode === 'in-process' && presetId !== null, 'Preset assembly requires an Agent Preset ID')
  checkPresetComposition(harness)
  const directory = harnessDirectory(harness.id, root), bundleRoot = join(directory, 'preset-bundles')
  const bundleDirectory = join(bundleRoot, 'v' + harness.revision)
  return withHarnessLock(join(directory, '.assemble.lock'), async assertAssemblyOwned => {
    const current = await resolveHarnessEntries(harness.environment.entries.map(entry => entry.entryId))
    for (const [index, entry] of harness.environment.entries.entries()) {
      assert(snapshotDigest(current.entries[index]) === snapshotDigest(entry), 'Entry changed since selection: ' + entry.entryId)
    }
    await assertIntakePath(bundleDirectory)
    await mkdir(bundleRoot, {recursive: true})
    const stage = await mkdtemp(join(bundleRoot, '.assemble-'))
    const prepared = join(stage, 'bundle'), preparationHome = join(stage, 'component-home')
    try {
      await mkdir(prepared)
      await mkdir(preparationHome)
      await writePresetPackage(harness, presetId, prepared, preparationHome)
      const bundleDigest = await presetBundleDigest(prepared)
      const receipt = {schemaVersion: 1, kind: 'dsh-med-preset-bundle', status: 'exported', id: harness.id,
        revision: harness.revision, manifestDigest, presetId, bundle: harness.dsh.bundle, bundleDirectory, bundleDigest, runtimeVerified: false} as const
      return await withHarnessLock(join(directory, '.write.lock'), async assertWriteOwned => {
        assert(snapshotDigest(await loadStoredHarness(harness.id, root)) === manifestDigest,
          'Harness changed during Preset assembly. Assemble the current revision.')
        const assertOwned = async () => {await assertAssemblyOwned(); await assertWriteOwned()}
        await assertOwned()
        await assertIntakePath(bundleDirectory)
        const existing = await lstat(bundleDirectory).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
        if (existing) {
          assert(existing.isDirectory() && await presetBundleDigest(bundleDirectory) === bundleDigest,
            'Published Preset Bundle differs. Use a new Harness revision.')
        } else await rename(prepared, bundleDirectory)
        await atomicWrite(join(directory, 'assembly.json'), json(receipt), assertOwned)
        return receipt
      }, 15_000)
    } finally {
      await rm(stage, {recursive: true, force: true})
    }
  })
}
