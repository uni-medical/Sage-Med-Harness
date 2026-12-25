// LOCKED: false

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { reviewedPluginManifestPolicies, reviewedPluginManifest, reviewedPluginSourceEdits } from '../../dist/core/catalog/dsh-plugin-compatibility.js'
import { parse } from 'yaml'
import { dshPluginLocalSourceArgument } from '../../dist/core/catalog/dsh-plugin-source-argument.js'
import { smokeSourceCli } from '../../dist/core/installer/engine/cli.js'
import { githubTree, inspectPlugin } from '../../dist/core/installer/engine/github.js'
import { reviewedRegistryCliUsesStdioMcp } from '../../dist/core/installer/engine/cli-source-adapters.js'
import { prepareLiteratureBun } from '../../dist/core/installer/engine/literature-bun.js'
import { reviewedNodeSourceEntrypoint } from '../../dist/core/installer/runtime/node-source-entrypoints.js'

const revision = 'a'.repeat(40)
const source = { owner: 'fixture', repo: 'source-layout', revision, repositoryUrl: 'https://github.com/fixture/source-layout' }

test('reviewed stdio CLI probes bind the exact release and command', () => {
  const pinned = 'sha512-3PGx0v3ebrPD62U1Uiw9lsZZ5uVMdo52hNbgtBTuS2SrA1tJnQC5d4My4qaaPXU/838SevlVa/CifGgpZx9DjA=='
  assert.ok(reviewedRegistryCliUsesStdioMcp('@pharmatools/pubcrawl', '2.5.1', pinned, 'pubcrawl'))
  assert.equal(reviewedRegistryCliUsesStdioMcp('@pharmatools/pubcrawl', '2.5.1', 'other-integrity', 'pubcrawl'), false)
  assert.equal(reviewedRegistryCliUsesStdioMcp('@pharmatools/pubcrawl', '2.5.2', pinned, 'pubcrawl'), false)
  assert.equal(reviewedRegistryCliUsesStdioMcp('@pharmatools/pubcrawl', '2.5.1', pinned, 'other-command'), false)
})

test('the fixed AWS CDK CLI startup check synthesizes with a temporary home and no AWS profile', async () => {
  const repository = 'https://github.com/aws-samples/amazon-bedrock-agents-healthcare-lifesciences'
  const revision = '996056562151b226065c611d5708562253c0055c'
  const packageName = 'medical-device-fargate-deployment'
  const version = '0.1.0'
  const subpath = 'agents_catalog/26-Medical-Device-Agent'
  const policy = reviewedNodeSourceEntrypoint(repository, revision, packageName, version)
  assert.ok(policy?.cdkSynthesisTemplate)
  const root = await mkdtemp(join(tmpdir(), 'sage-cdk-smoke-'))
  const work = join(root, subpath)
  const previous = process.env.AWS_PROFILE
  process.env.AWS_PROFILE = 'fixture-profile'
  try {
    await mkdir(work, { recursive: true })
    await writeFile(join(work, 'package.json'), JSON.stringify({ name: packageName, version }))
    const source = join(work, 'cdk', 'cdk-app.ts')
    const plan = { type: 'cli', revision, details: { providerKind: 'github-npm', providerPath: root, subpath,
      repository, packageName, version, bin: 'cdk-app' } }
    let assembly
    const runner = async (argv, options) => {
      assert.deepEqual(argv, [process.execPath, source])
      assert.equal(options.cwd, work)
      assert.equal(options.env.AWS_PROFILE, undefined)
      assert.equal(options.env.AWS_EC2_METADATA_DISABLED, 'true')
      assert.equal(options.env.CDK_DEFAULT_ACCOUNT, '000000000000')
      assert.equal(options.env.HOME, dirname(options.env.CDK_OUTDIR))
      assembly = options.env.CDK_OUTDIR
      await mkdir(assembly)
      await writeFile(join(assembly, policy.cdkSynthesisTemplate), JSON.stringify({ Resources: {
        task: { Type: 'AWS::ECS::TaskDefinition' }, service: { Type: 'AWS::ECS::Service' },
      } }))
      return { exitCode: 0, stdout: '', stderr: '' }
    }
    await smokeSourceCli(plan, process.execPath, [source], { run: runner })
    assert.ok(assembly)
    await assert.rejects(readFile(join(assembly, policy.cdkSynthesisTemplate)), { code: 'ENOENT' })
  } finally {
    if (previous === undefined) delete process.env.AWS_PROFILE
    else process.env.AWS_PROFILE = previous
    await rm(root, { recursive: true, force: true })
  }
})

test('the literature CLI runtime uses a fixed npm archive and rejects changed executable bytes', {
  skip: !['linux', 'darwin', 'win32'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch),
}, async () => {
  const repository = 'https://github.com/mikkelkrogsholm/skills'
  const pinnedRevision = '6a777a6bf3b74a8861ebf866e29b6bd775a3f86f'
  assert.equal(reviewedNodeSourceEntrypoint(repository, pinnedRevision, 'pubmed-cli', '1.0.0').managedLiteratureBun, true)
  assert.equal(reviewedNodeSourceEntrypoint(repository, revision, 'pubmed-cli', '1.0.0'), undefined)

  const root = await mkdtemp(join(tmpdir(), 'sage-literature-bun-'))
  try {
    await assert.rejects(prepareLiteratureBun(root, async (argv, options) => {
      assert.ok(argv.includes('ci') && argv.includes('--ignore-scripts'))
      const lock = JSON.parse(await readFile(join(options.cwd, 'package-lock.json'), 'utf8'))
      const [name] = Object.keys(lock.packages[''].dependencies)
      const actual = lock.packages['node_modules/' + name]
      assert.match(name, /^@oven\/bun-/)
      assert.equal(actual.version, '1.4.3')
      assert.equal(new URL(actual.resolved).host, 'registry.npmjs.org')
      assert.match(actual.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
      const executable = join(options.cwd, 'node_modules', ...name.split('/'), 'bin', process.platform === 'win32' ? 'bun.exe' : 'bun')
      await mkdir(dirname(executable), {recursive: true})
      await writeFile(executable, 'changed executable')
      return {exitCode: 0, stdout: '', stderr: ''}
    }), /Bun executable differs from its pinned artifact/)
  } finally {
    await rm(root, {recursive: true, force: true})
  }
})

test('a rate-limited GitHub layout read inspects the same pinned commit over Git', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: 403, headers: { 'retry-after': '300' },
  }))
  const operations = []
  const result = await githubTree(fetch, source, ['shared'], async (argv, options) => {
    operations.push(argv)
    assert.equal(options.env.GIT_TERMINAL_PROMPT, '0')
    if (argv.includes('rev-parse')) return { exitCode: 0, stdout: revision + '\n', stderr: '' }
    if (argv.includes('ls-tree')) return { exitCode: 0, stdout: `100644 blob ${'b'.repeat(40)}\tshared/pyproject.toml\0`, stderr: '' }
    return { exitCode: 0, stdout: '', stderr: '' }
  })
  assert.equal(fetch.mock.callCount(), 1)
  assert.deepEqual([...result], ['shared/pyproject.toml'])
  assert.deepEqual(operations[1].slice(-2), [source.repositoryUrl + '.git', revision])
  assert.deepEqual(operations[3].slice(-3), [revision, '--', 'shared'])
})

test('an ordinary GitHub permission response does not switch transports', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 403 }))
  await assert.rejects(githubTree(fetch, source, [], async () => assert.fail('permission error reached Git')), /returned HTTP 403/)
})

test('DSH Plugin source inspection returns the declared version and host peers', async () => {
  const manifest = { name: '@fixture/plugin', version: '1.2.0', peerDependencies: { '@deepseek-ai/dsh-workflow': '^0.1.0-rc.8' } }
  const fetcher = async url => {
    assert.ok(String(url).includes(revision))
    return String(url).endsWith('/package.json') ? Response.json(manifest) : new Response('- insert: []')
  }
  const inspection = await inspectPlugin(fetcher, source)
  assert.equal(inspection.version, manifest.version)
  assert.deepEqual(inspection.peerDependencies, manifest.peerDependencies)

  manifest.peerDependencies['@deepseek-ai/dsh-workflow'] = '1.0.0\n2.0.0'
  await assert.rejects(inspectPlugin(fetcher, source), /invalid peer dependency/)
})

test('the published DSH compatibility recipe changes only the two reviewed runtime packages', () => {
  const [policy] = reviewedPluginManifestPolicies('https://github.com/havingautism/dsh-deepresearch', '31db81744225edc4296d1f12095460fc645dfe98', '@deepseek-ai/dsh-deepresearch')
  assert.equal(policy.dshVersion, '0.1.0-rc.8')
  const manifest = {
    name: policy.packageName, version: policy.version,
    dependencies: {'@deepseek-ai/dsh-storage-sqlite': '^0.1.1-rc.2', '@deepseek-ai/dsh-web-fetch-http': '^0.1.1-rc.2', unrelated: '^2.0.0'},
    peerDependencies: {'@deepseek-ai/dsh-agent': '^0.1.0-rc.6'},
  }
  const original = JSON.stringify(manifest)
  assert.throws(() => reviewedPluginManifest(policy, original), /differs from its pinned source/)
  const adapted = JSON.parse(reviewedPluginManifest({...policy, manifestSha256: createHash('sha256').update(original).digest('hex')}, original))
  assert.deepEqual(adapted, {...manifest, dependencies: {...manifest.dependencies,
    '@deepseek-ai/dsh-storage-sqlite': '0.1.0-rc.8', '@deepseek-ai/dsh-web-fetch-http': '0.1.0-rc.8'},
  })
})

test('the SearXNG peer recipe selects only its package at the monorepo revision', () => {
  const repository = 'https://github.com/CREAIT-nl/dsh-plugins'
  const revision = 'c6086194b046a24cdd782ddba46961151a1e5388'
  const [policy] = reviewedPluginManifestPolicies(repository, revision, '@creait/dsh-web-search-searxng')
  assert.equal(policy.dshVersion, '0.2.2-rc.2')
  const [research] = reviewedPluginManifestPolicies(repository, revision, '@creait/dsh-research-mode')
  assert.notEqual(research.manifestSha256, policy.manifestSha256)
  assert.deepEqual(reviewedPluginManifestPolicies(repository, revision, '@creait/unknown'), [])
  assert.deepEqual(reviewedPluginManifestPolicies(repository, '0'.repeat(40), policy.packageName), [])

  const manifest = {
    name: policy.packageName, version: policy.version,
    dependencies: { unrelated: '^1.0.0' },
    peerDependencies: { '@deepseek-ai/dsh-web': '^0.1.0-rc.7', unrelated: '^2.0.0' },
  }
  const original = JSON.stringify(manifest)
  assert.throws(() => reviewedPluginManifest(policy, original), /differs from its pinned source/)
  const adapted = JSON.parse(reviewedPluginManifest({ ...policy, manifestSha256: createHash('sha256').update(original).digest('hex') }, original))
  assert.deepEqual(adapted, { ...manifest, peerDependencies: { ...manifest.peerDependencies, '@deepseek-ai/dsh-web': '0.2.2-rc.2' } })
})

test('Research Mode changes the workflow engine and registers a preset with native settings', async () => {
  const [policy] = reviewedPluginManifestPolicies('https://github.com/CREAIT-nl/dsh-plugins', 'c6086194b046a24cdd782ddba46961151a1e5388', '@creait/dsh-research-mode')
  const sources = {
    'cordis.patch.yml': '- insert: []\n',
    'lib/config.js': `import { settingsNamespace } from '@deepseek-ai/dsh-settings';\nconst ns = settingsNamespace('dsh-research-mode');\nconst width = z.number().default(WIDTH_AUTO);`,
    'lib/index.js': `export function apply(ctx, config) {\n\tinstallSettingsSection(ctx);\n\t// The control's read/write path.\n}\n`,
    'presets/research/preset.yml': 'name: Research mode\ndescription: Fixture\norder: 20\n',
    'presets/research/agent.cordis.yml': `- id: persona\n  config:\n    text: >-\n      Fixture persona\n- id: research\n  config:\n    - id: workflow-worker-thread\n      name: '@deepseek-ai/dsh-workflow-worker-thread'\n`,
  }
  await assert.rejects(reviewedPluginSourceEdits(policy, async path => sources[path]), /differs from its pinned source/)
  const inputs = Object.fromEntries(Object.entries(sources).map(([path, text]) => [path, createHash('sha256').update(text).digest('hex')]))
  const edits = await reviewedPluginSourceEdits({ ...policy, sourceRecipe: { ...policy.sourceRecipe, inputs } }, async path => sources[path])
  const [patch] = parse(edits['cordis.patch.yml'])
  assert.equal(patch.insert[0].id, 'dsh-research-mode')
  const preset = patch.insert[1].config
  assert.equal(preset.id, 'research')
  assert.equal(preset.plugins[0].config.prefix, 'Fixture persona')
  assert.equal(preset.plugins[1].config[0].name, '@deepseek-ai/dsh-workflow-ptc')
  assert.match(edits['lib/config.js'], /default\(WIDTH_AUTO\)\.volatile\(\)/)
  assert.doesNotMatch(edits['lib/index.js'], /installSettingsSection/)
})

test('OMDSH uses the calling agent workflow engine on the reviewed newer host', async () => {
  const policies = reviewedPluginManifestPolicies('https://github.com/omdsh-dev/dsh-deep-research', 'c0b329e02cd0195f810a7c3608cb58701a7fe0f1', '@dsh-external/dsh-deep-research')
  const legacy = policies.find(policy => policy.dshVersion === undefined)
  const current = policies.find(policy => policy.dshVersion === '0.2.2-rc.2')
  assert.equal(legacy.dependencies[0].versionPin, '0.0.1-rc.1')
  assert.equal(current.dependencies[0].versionPin, '0.2.2-rc.2')
  const path = 'lib/types/index.js'
  const original = `export const inject = ['tools', 'workflows'];\n            const run = ctx.workflows.start({ subagentProvider, parent });\n`
  await assert.rejects(reviewedPluginSourceEdits(current, async () => original), /differs from its pinned source/)
  const sourceRecipe = { ...current.sourceRecipe, inputs: { [path]: createHash('sha256').update(original).digest('hex') } }
  const files = await reviewedPluginSourceEdits({ ...current, sourceRecipe }, async () => original)
  assert.match(files[path], /serviceFor\(parent, 'workflowEngine'\)/)
  assert.match(files[path], /workflowEngine\.start\(\{ subagentProvider, parent \}\)/)
  assert.doesNotMatch(files[path], /ctx\.workflows/)
})

test('DSH 0.3.0-rc.4 policies coexist with 0.2.2-rc.2 policies and pin 0.3.0-rc.4 peers', () => {
  const omdsh = reviewedPluginManifestPolicies('https://github.com/omdsh-dev/dsh-deep-research', 'c0b329e02cd0195f810a7c3608cb58701a7fe0f1', '@dsh-external/dsh-deep-research')
  const omdshRc4 = omdsh.find(policy => policy.dshVersion === '0.3.0-rc.4')
  assert.ok(omdshRc4)
  assert.ok(omdshRc4.dependencies.every(dep => dep.versionPin === '0.3.0-rc.4'))
  const searxngRc4 = reviewedPluginManifestPolicies('https://github.com/creait-nl/dsh-plugins', 'c6086194b046a24cdd782ddba46961151a1e5388', '@creait/dsh-web-search-searxng').find(policy => policy.dshVersion === '0.3.0-rc.4')
  assert.equal(searxngRc4?.dependencies[0].versionPin, '0.3.0-rc.4')
  const researchRc4 = reviewedPluginManifestPolicies('https://github.com/creait-nl/dsh-plugins', 'c6086194b046a24cdd782ddba46961151a1e5388', '@creait/dsh-research-mode').find(policy => policy.dshVersion === '0.3.0-rc.4')
  assert.equal(researchRc4?.dependencies.find(dep => dep.packageName === '@deepseek-ai/dsh-workflow')?.versionPin, '0.3.0-rc.4')
  const boostRc4 = reviewedPluginManifestPolicies('https://github.com/mr-remon219/dsh-search-boost', 'be1c151741dee5844daf75c3b4b93dbc6bb85c57', 'dsh-search-boost').find(policy => policy.dshVersion === '0.3.0-rc.4')
  assert.ok(boostRc4?.sourceRecipe)
})

test('a staged DSH package uses a file locator while preserving safe Windows drive quoting', () => {
  assert.equal(dshPluginLocalSourceArgument('/qa/project', 'linux', 'package'), 'file:/qa/project')
  assert.equal(dshPluginLocalSourceArgument('C:\\QA space\\project', 'win32', 'package'), '"file:C:\\QA space\\project"')
  assert.equal(dshPluginLocalSourceArgument('C:\\QA space\\project', 'win32'), '"C:\\QA space\\project"')
  assert.throws(() => dshPluginLocalSourceArgument('C:\\unsafe%value\\project', 'win32', 'package'), /controlled absolute drive path/)
})
