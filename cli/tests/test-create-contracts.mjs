import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtemp, rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {gzipSync} from 'node:zlib'
import {definitionsUsedAsArray, extractJsonObject, lintGeneratedPluginHostContract, normalizeLimitations, paperPluginPrompt, PluginPrecheckError, precheckGeneratedPlugin, retryableModelFailure, trimMaterialForPrompt, validateGeneratedPluginImports} from '../commands/create/paper2plugin/index.ts'
import {combineRoleChecksBuffers, lintChecksHostApi} from '../commands/create/paper2plugin/checks-gen.ts'
import {parseDocumentAnalysis} from '../commands/create/entry-add-mechanisms.ts'
import {captureOpenPaper, captureWebOrRepoSource, extractArticle, isPublicHttpsUrl} from '../commands/create/paper2plugin/literature.ts'
import {decompressIfGz} from '../core/shared/data-file.ts'

test('paper draft and review offer optional repair with the current acceptance digest', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sagemed-paper-review-'))
  t.after(() => rm(root, {recursive: true, force: true}))
  const repo = fileURLToPath(new URL('../../', import.meta.url))
  const fixture = join(repo, 'docs', 'examples', 'metaharness', 'context')
  const env = {...process.env, DSH_MED_USER_INVENTORY: join(root, 'user'), DSH_MED_FORMAL_INVENTORY: join(root, 'formal')}
  const command = (...args) => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', 'cli/bin/sagemed-cli.ts', ...args], {
      cwd: repo, env, encoding: 'utf8', timeout: 30_000,
    })
    assert.ifError(result.error)
    return result
  }

  const draft = command('create', 'draft', 'Review a synthetic context mechanism',
    '--from', join(fixture, 'method-note.md'), '--role', 'contextMemory',
    '--module', join(fixture, 'index.mjs'), '--tests', join(fixture, 'tests.mjs'))
  assert.equal(draft.status, 2, draft.stderr)
  const draftView = JSON.parse(draft.stdout)
  assert.equal(Object.hasOwn(draftView,'status'),false)
  assert.deepEqual(draftView.componentCounts,{candidate:1,formal:0})
  assert.equal(draftView.components[0].status, 'candidate')
  assert.equal(draftView.components[0].reason,'待审阅确认')
  assert.deepEqual(draftView.candidateEntryIds,[draftView.components[0].entryId])
  assert.equal(draftView.draft.localInventory,undefined)
  assert.equal(draftView.completed,false)
  assert.equal(draftView.endpoint,null)
  assert.deepEqual(draftView.usableEntryIds,[])

  const review = command('create', 'review', '--draft', draftView.draft.draftId)
  assert.equal(review.status, 0, review.stderr)
  const reviewView = JSON.parse(review.stdout)
  assert.equal(reviewView.review.digest, draftView.review.digest)
  const accept = ['create', 'build', '--draft', draftView.draft.draftId, '--accept', reviewView.review.digest]
  for (const view of [draftView, reviewView]) {
    const actions = view.nextActions
    assert.deepEqual(actions.find(item => item.action === 'accept').args, accept)
    assert.deepEqual(actions.find(item => item.action === 'accept-with-repair').args, [...accept, '--repair', '--checks'])
  }

  const missingChecks = command(...accept, '--repair')
  assert.equal(missingChecks.status, 1)
  assert.match(missingChecks.stderr, /build repair requires a produced paper Plugin and --checks FILE/)

  const overBudget = command(...accept, '--repair-rounds', '11')
  assert.equal(overBudget.status, 1)
  assert.match(overBudget.stderr, /repair rounds must be between 1 and 10/)
})

test('extractJsonObject handles direct JSON, fenced blocks, and trailing text', () => {
  assert.deepEqual(extractJsonObject('{"a":1}'), {a: 1})
  assert.deepEqual(extractJsonObject('Here is the result:\n```json\n{"a":2,"b":"{x}"}\n```\nDone!'), {a: 2, b: '{x}'})
  assert.deepEqual(extractJsonObject('{"a":3}\nNote: extra explanation after JSON.'), {a: 3})
  // Unescaped raw newlines/tabs inside JSON string literals and non-JSON {tokens} in leading prose
  assert.deepEqual(extractJsonObject('Note about {ctx} object:\n{"plugin":"line1\n\tline2","reason":"ok"}'), {plugin: 'line1\n\tline2', reason: 'ok'})
  assert.throws(() => extractJsonObject('no json here'), /valid JSON object/)
})

test('validateGeneratedPluginImports allows node:* and rejects host/relative imports in index.mjs', () => {
  validateGeneratedPluginImports(
    "import assert from 'node:assert/strict'\nexport const name = 'ok'\n",
    "import {test} from 'node:test'\nimport * as mod from './index.mjs'\n",
  )
  assert.throws(
    () => validateGeneratedPluginImports("import {x} from '@deepseek-ai/dsh-session'\n", "import './index.mjs'\n"),
    /Forbidden import\(s\) in index\.mjs: @deepseek-ai\/dsh-session/,
  )
  assert.throws(
    () => validateGeneratedPluginImports("import {calc} from './logic.mjs'\n", "import './index.mjs'\n"),
    /Forbidden import\(s\) in index\.mjs: \.\/logic\.mjs/,
  )
  assert.throws(
    () => validateGeneratedPluginImports("export const name = 'ok'\n", "import {x} from './other.mjs'\n"),
    /Forbidden import\(s\) in tests\.mjs: \.\/other\.mjs/,
  )
  // Host Loader member calls are not module imports; bare dynamic import() of host packages is still rejected.
  validateGeneratedPluginImports(
    "export const inject = ['loader']\nexport async function apply(ctx) {\n  const sdk = await ctx.loader.import('@deepseek-ai/dsh-session')\n  const again = await ctx\n    .loader\n    .import('@deepseek-ai/dsh-agent')\n  const opt = await ctx.loader?.import('@deepseek-ai/dsh-session')\n}\nconst text = 'see import x from \"y\" in docs'\n",
    "import {test} from 'node:test'\nexport async function runtimeCheck(ctx) { await ctx.loader.import('@deepseek-ai/dsh-session') }\n",
  )
  assert.throws(
    () => validateGeneratedPluginImports("export async function apply() { await import('@deepseek-ai/dsh-session') }\n", ''),
    /Forbidden import\(s\) in index\.mjs: @deepseek-ai\/dsh-session/,
  )
  assert.throws(
    () => validateGeneratedPluginImports("import {\n  a,\n  b\n} from 'lodash'\n", ''),
    /Forbidden import\(s\) in index\.mjs: lodash/,
  )
})

test('extractArticle supports both Europe PMC <article> and NCBI <pmc-articleset><article>', () => {
  const epmc = '<article><front><article-meta><title-group><article-title>Sample Title</article-title></title-group></article-meta></front><body><p>Body text.</p></body></article>'
  const ncbi = `<pmc-articleset>${epmc}</pmc-articleset>`
  assert.equal(extractArticle(epmc).title, 'Sample Title')
  assert.equal(extractArticle(ncbi).title, 'Sample Title')
  assert.match(extractArticle(ncbi).plainText, /Body text\./)
})

test('captureOpenPaper falls back to NCBI PMC when Europe PMC times out', async () => {
  const seen = []
  const ncbiXml = '<pmc-articleset><article><front><article-meta><title-group><article-title>Fallback Paper</article-title></title-group></article-meta></front><body><p>Methods section.</p></body></article></pmc-articleset>'
  const material = await captureOpenPaper('PMC7094941', async url => {
    seen.push(url)
    if (url.includes('ebi.ac.uk')) throw new Error('The operation was aborted due to timeout')
    return {
      url, status: 200, contentType: 'text/xml; charset=utf-8',
      bytes: Buffer.from(ncbiXml, 'utf8'), transport: 'mock', attempts: [],
    }
  })
  assert.equal(seen.length, 2)
  assert.match(seen[0], /ebi\.ac\.uk/)
  assert.match(seen[1], /eutils\.ncbi\.nlm\.nih\.gov/)
  assert.equal(material.name, 'Fallback Paper')
  assert.match(material.text, /Methods section\./)
})

test('captureWebOrRepoSource extracts GitHub repo metadata + README and plain HTML text', async () => {
  assert.equal(isPublicHttpsUrl('https://github.com/uni-medical/Sage-Med-Harness'), true)
  assert.equal(isPublicHttpsUrl('http://example.com'), false)
  const repoMat = await captureWebOrRepoSource('https://github.com/example/biomed-tool', async url => {
    if (url.endsWith('/commits/HEAD')) return {status: 200, bytes: Buffer.from(JSON.stringify({sha: 'c'.repeat(40)}))}
    if (url.includes('api.github.com/repos/example/biomed-tool')) {
      return {
        url, status: 200, contentType: 'application/json',
        bytes: Buffer.from(JSON.stringify({full_name: 'example/biomed-tool', description: 'Biomed CLI', default_branch: 'main', html_url: 'https://github.com/example/biomed-tool', topics: ['biomedical']}), 'utf8'),
        transport: 'mock', attempts: [],
      }
    }
    return {
      url, status: 200, contentType: 'text/plain',
      bytes: Buffer.from('# Biomed Tool\nExtracts clinical trial tables.', 'utf8'),
      transport: 'mock', attempts: [],
    }
  })
  assert.equal(repoMat.name, 'example/biomed-tool')
  assert.match(repoMat.text, /Extracts clinical trial tables/)
  assert.equal(repoMat.source, 'https://github.com/example/biomed-tool')

  const webMat = await captureWebOrRepoSource('https://docs.example.org/guide', async url => ({
    url, status: 200, contentType: 'text/html; charset=utf-8',
    bytes: Buffer.from('<html><head><style>body{}</style></head><body><h1>Guide</h1><p>Use JSON output.</p></body></html>', 'utf8'),
    transport: 'mock', attempts: [],
  }))
  assert.match(webMat.text, /Guide/)
  assert.match(webMat.text, /Use JSON output/)
  assert.doesNotMatch(webMat.text, /<body>/)
})

test('decompressIfGz decompresses .gz paths and passes plain paths through unchanged', () => {
  const plain = Buffer.from('{"ok":true}', 'utf8')
  const compressed = gzipSync(plain)
  assert.deepEqual(decompressIfGz('data/index.json.gz', compressed), plain)
  assert.deepEqual(decompressIfGz('data/index.json', plain), plain)
})

test('precheckGeneratedPlugin runs local node:test and paperPluginPrompt gates tests.mjs repair by stage', async () => {
  const goodPlugin = 'export function add(a, b) { return a + b }\nexport const name = "ok"\nexport const inject = []\nexport function apply() {}\n'
  const goodTests = 'import assert from "node:assert/strict"\nimport {test} from "node:test"\nimport {add} from "./index.mjs"\ntest("adds", () => assert.equal(add(1, 2), 3))\nexport async function runtimeCheck() {}\n'
  await precheckGeneratedPlugin(goodPlugin, goodTests)

  const failingTests = goodTests.replace('3', '99')
  await assert.rejects(() => precheckGeneratedPlugin(goodPlugin, failingTests), error => error instanceof PluginPrecheckError && !error.fatal && /pre-freeze unit test failed/.test(error.message))

  const missingRuntime = goodTests.replace('export async function runtimeCheck() {}', '')
  await assert.rejects(() => precheckGeneratedPlugin(goodPlugin, missingRuntime), error => error instanceof PluginPrecheckError && !error.fatal && /runtimeCheck/.test(error.message))

  const badImport = "import x from '@deepseek-ai/dsh-session'\n" + goodPlugin
  await assert.rejects(() => precheckGeneratedPlugin(badImport, goodTests), error => error instanceof PluginPrecheckError && error.fatal)

  const uncalledDefs = goodTests.replace('export async function runtimeCheck() {}', 'export async function runtimeCheck(ctx) { const defs = ctx.tools.definitions; return defs }')
  await assert.rejects(() => precheckGeneratedPlugin(goodPlugin, uncalledDefs), error => error instanceof PluginPrecheckError && !error.fatal && /definitions\(\)/.test(error.message))

  const sandboxPlugin = goodPlugin + "export function install(ctx) { ctx.provide('sandboxPolicy', {}) }\n"
  assert.throws(() => lintGeneratedPluginHostContract(sandboxPlugin, {role: 'permissions'}), error => error instanceof PluginPrecheckError && error.fatal && /sandboxPolicy/.test(error.message))
  lintGeneratedPluginHostContract(sandboxPlugin, {role: 'permissions', replaces: ['@deepseek-ai/dsh-sandbox-policy']})
  const factoryPlugin = goodPlugin + 'export function install(ctx) { ctx.effect(() => ctx.agents.setFactory({})) }\n'
  assert.throws(() => lintGeneratedPluginHostContract(factoryPlugin, {role: 'orchestration'}), /setFactory/)
  lintGeneratedPluginHostContract(factoryPlugin, {role: 'orchestration', replaces: ['@deepseek-ai/dsh-agent-loop']})
  const nativeLoop = "const {AgentLoop}=await ctx.loader.import('@deepseek-ai/dsh-agent-loop'); await ctx.plugin(AgentLoop,{agents:[]}).await()"
  assert.throws(()=>lintGeneratedPluginHostContract(nativeLoop,{role:'orchestration'}),/already mounted/)
  lintGeneratedPluginHostContract(nativeLoop,{role:'orchestration',replaces:['@deepseek-ai/dsh-agent-loop']})
  lintGeneratedPluginHostContract('// '+nativeLoop,{role:'orchestration'})
  const dualFactory = factoryPlugin + "export async function boot(ctx) { const {AgentLoop} = await ctx.loader.import('@deepseek-ai/dsh-agent-loop'); await ctx.plugin(AgentLoop, {agents: []}) }\n"
  assert.throws(() => lintGeneratedPluginHostContract(dualFactory, {role: 'orchestration', replaces: ['@deepseek-ai/dsh-agent-loop']}), /two AgentFactories/)
  const conditionalToolPlugin = goodPlugin + 'export function reg(ctx) { ctx.tools.register({name:"t"}, { when: () => true }) }\n'
  assert.throws(() => lintGeneratedPluginHostContract(conditionalToolPlugin, {role: 'orchestration'}), /ToolNotFoundError/)

  assert.deepEqual(normalizeLimitations(['a', 3, '  ', 'b'.repeat(2500)]), ['a', 'b'.repeat(2000)])
  assert.deepEqual(normalizeLimitations('single'), ['single'])
  assert.deepEqual(normalizeLimitations(undefined), [])
  assert.equal(normalizeLimitations(Array.from({length: 40}, (_, i) => 'x' + i)).length, 30)

  assert.deepEqual(lintChecksHostApi('export async function runtimeCheck(ctx, assert) { const defs = ctx.tools.definitions(); assert.ok(defs.length) }'), [])
  const checkIssues = lintChecksHostApi('const defs = ctx.tools.definitions; await agent.run({}); await runTask({input: "x", responses: []})')
  assert.equal(checkIssues.length, 3)
  const checkIssues2 = lintChecksHostApi([
    'for await (const ev of agent.session.events()) {}',
    "assert.equal(ctx.reflect.get('sandboxPolicy'), undefined)",
    'function unwrap(raw) { if (raw && raw.content) return raw.content; return raw; }',
  ].join('\n'))
  assert.equal(checkIssues2.length, 3)
  assert.deepEqual(lintChecksHostApi('function unwrap(raw) { if (Array.isArray(raw)) return raw[0]; return raw; }'), [])
  // Legitimate code must not be flagged: typeof guards, tool arguments named input, Reflect.apply.
  assert.deepEqual(lintChecksHostApi([
    "assert.equal(typeof ctx.tools.definitions, 'function')",
    "const names = ctx.tools.definitions().map(d => d.name)",
    "await runTask({prompt: 'go', responses: [{tool: 't', arguments: {input: 'x'}}, 'done']})",
    'Reflect.apply(fn, null, [])',
  ].join('\n')), [])
  assert.equal(definitionsUsedAsArray('const defs = ctx.tools.definitions\n'), true)
  assert.equal(definitionsUsedAsArray('ctx.tools.definitions.find(d => d)'), true)
  assert.equal(definitionsUsedAsArray('if (typeof ctx.tools.definitions === "function") {}'), false)
  assert.equal(retryableModelFailure(new Error('model request failed with HTTP 429')), 'rate-limit')
  assert.equal(retryableModelFailure(new Error('TypeError: fetch failed (ECONNRESET)')), 'rate-limit')
  assert.equal(retryableModelFailure(new Error('The operation was aborted due to timeout')), undefined)
  assert.equal(retryableModelFailure(new Error('model did not complete the requested text (length); response saved')), 'truncated')
  for (const reason of ['content_filter', 'tool_calls', 'function_call']) {
    assert.equal(retryableModelFailure(new Error('model did not complete the requested text (' + reason + ')')), undefined)
  }
  assert.equal(retryableModelFailure(new Error('missing model credential environment variable: X')), undefined)

  const mat = [{name: 'p.txt', sha256: 'a'.repeat(64), text: 'body', source: 'user-provided:p.txt'}]
  const pStage1 = paperPluginPrompt('q', mat, {role: 'evaluationFeedback'}, {plugin: goodPlugin, tests: goodTests, failure: 'err', allowTestsRepair: true, history: [{round: 1, stage: 'plugin-verification', reason: 'tried x', failure: 'boom'}]})
  const pStage2 = paperPluginPrompt('q', mat, {role: 'evaluationFeedback'}, {plugin: goodPlugin, tests: goodTests, failure: 'err', allowTestsRepair: false})
  assert.match(pStage1, /"tests":"修正后的完整 tests\.mjs/)
  assert.match(pStage1, /priorFailedAttempts/)
  assert.doesNotMatch(pStage2, /"tests":"修正后的完整 tests\.mjs/)
  assert.doesNotMatch(pStage2, /checksDefect/)
  const pIndependent = paperPluginPrompt('q', mat, {role: 'evaluationFeedback'}, {plugin: goodPlugin, tests: goodTests, failure: 'err', allowChecksDispute: true, checks: 'export async function runtimeCheck() {}'})
  assert.match(pIndependent, /"checksDefect"/)
  assert.match(pIndependent, /"numberedFrozenIndependentChecks":"1: export async function runtimeCheck/)
  assert.doesNotMatch(pIndependent, /"tests":"修正后的完整 tests\.mjs/)
  const pLoop = paperPluginPrompt('q', mat, {role: 'orchestration', replaces: ['@deepseek-ai/dsh-agent-loop']})
  const persistence = paperPluginPrompt('q',mat,{role:'contextMemory',replaces:['@deepseek-ai/dsh-session-persistence-jsonl']})
  assert.match(persistence,/sessionPersistence.*close.*snapshot\.header\.id/)
  assert.match(persistence,/eventState:"detached",events:.*open\(id,"read"\)/)
  assert.doesNotMatch(pLoop,/snapshot\.header\.id/)
  assert.match(pLoop, /ctx\.loader\.import\('@deepseek-ai\/dsh-agent-loop'/)
})

test('trimMaterialForPrompt strips long JATS ref-list and combineRoleChecksBuffers dispatches by role', () => {
  const shortDoc = '<article>Short text<ref-list>Ref 1</ref-list></article>'
  assert.equal(trimMaterialForPrompt(shortDoc, 1000), shortDoc)
  const longBody = 'A'.repeat(20000)
  const longDoc = `${longBody}<ref-list>${'R'.repeat(60000)}</ref-list>`
  const trimmed = trimMaterialForPrompt(longDoc, 30000)
  assert.ok(trimmed.length < 25000)
  assert.match(trimmed, /references omitted for prompt budget/)

  const combined = combineRoleChecksBuffers([
    {role: 'orchestration', source: 'export async function runtimeCheck(ctx, assert) { assert.ok(ctx) }\nexport async function integrationCheck(ctx, assert) { assert.ok(ctx) }\n'},
    {role: 'contextMemory', source: 'export async function runtimeCheck(ctx, assert) { assert.ok(ctx) }\nexport async function integrationCheck(ctx, assert) { assert.ok(ctx) }\n'},
  ]).toString('utf8')
  assert.match(combined, /__roleHandlers\["orchestration"\]/)
  assert.match(combined, /__roleHandlers\["contextMemory"\]/)
  assert.throws(() => combineRoleChecksBuffers([{role: 'bogus', source: ''}]), /invalid role/)

  const sha = 'b'.repeat(64)
  const docText = 'Our semantic entropy monitor intercepts uncertain turns in real time.'
  const parsed = parseDocumentAnalysis({
    documentType: 'paper',
    summary: 'Test paper',
    mechanisms: [
      {role: 'orchestration', status: 'unsupported', reason: 'none', description: 'none', evidence: [], replaces: []},
      {role: 'contextMemory', status: 'unsupported', reason: 'none', description: 'none', evidence: [], replaces: []},
      {role: 'permissions', status: 'unsupported', reason: 'none', description: 'none', evidence: [], replaces: []},
      {
        role: 'evaluationFeedback', status: 'supported', reason: 'explicit', description: 'monitors entropy',
        hook: 'session/event', state: 'rolling entropy window', intervention: 'flag uncertain turns', observableEffect: 'emits alert',
        evidence: [{sha256: sha, quote: 'Our semantic entropy monitor intercepts uncertain turns'}], replaces: [],
      },
    ],
  }, [{name: 'paper.txt', sha256: sha, text: docText, source: 'user-provided:paper.txt'}])
  assert.equal(parsed.mechanisms[3].hook, 'session/event')
  assert.equal(parsed.mechanisms[3].intervention, 'flag uncertain turns')

  // An unverifiable quote fails strict parsing but only downgrades its own role in the final lenient pass.
  const withBadQuote = {
    documentType: 'paper', summary: 'Test paper',
    mechanisms: [
      {role: 'orchestration', status: 'supported', reason: 'claimed', description: 'loop', evidence: [{sha256: sha, quote: 'This sentence is not in the document at all.'}], replaces: ['@deepseek-ai/dsh-agent-loop']},
      {role: 'contextMemory', status: 'unsupported', reason: 'none', description: 'none', evidence: [], replaces: []},
      {role: 'permissions', status: 'unsupported', reason: 'none', description: 'none', evidence: [], replaces: []},
      {role: 'evaluationFeedback', status: 'supported', reason: 'explicit', description: 'monitors entropy', hook: 'session/event', state: 'window', intervention: 'flag uncertain turns', observableEffect: 'emits alert', evidence: [{sha256: sha, quote: 'Our semantic entropy monitor intercepts uncertain turns'}, {sha256: sha, quote: 'fabricated second quote here'}], replaces: []},
    ],
  }
  const docs = [{name: 'paper.txt', sha256: sha, text: docText, source: 'user-provided:paper.txt'}]
  assert.throws(() => parseDocumentAnalysis(withBadQuote, docs), /mechanism quote is absent/)
  const lenient = parseDocumentAnalysis(withBadQuote, docs, {downgradeUnverifiedEvidence: true})
  assert.equal(lenient.mechanisms[0].status, 'unsupported')
  assert.deepEqual(lenient.mechanisms[0].evidence, [])
  assert.deepEqual(lenient.mechanisms[0].replaces, [])
  assert.match(lenient.mechanisms[0].reason, /降级为 unsupported/)
  assert.equal(lenient.mechanisms[3].status, 'supported')
  assert.equal(lenient.mechanisms[3].evidence.length, 1)
  assert.ok(lenient.evidenceDowngrades.length >= 2)
})

test('settings allow up to 262144 maxTokens, negotiateSmallerMaxTokens clamps down, and compaction preflight scales cleanly', async () => {
  const {parseSettings, negotiateSmallerMaxTokens} = await import('../commands/metaharness/settings.ts')
  const {hostCompactionConfig, validateChildCompactionConfig} = await import('../commands/metaharness/runtime.ts')
  const base = {
    schemaVersion: 1, runtime: '/tmp/runtime', home: '/tmp/home', profile: 'medical',
    baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash-1017', keyEnv: 'DSH_MED_MODEL_KEY',
    maxTokens: 131072, timeoutMs: 2400000,
  }
  assert.equal(parseSettings(base).maxTokens, 131072)
  assert.equal(parseSettings({...base, maxTokens: 262144}).maxTokens, 262144)
  assert.throws(() => parseSettings({...base, maxTokens: 262145}), /invalid maxTokens/)
  assert.throws(() => parseSettings({...base, maxTokens: 255}), /invalid maxTokens/)
  for (const tokens of [65536, 131072, 262144]) {
    const check = validateChildCompactionConfig(hostCompactionConfig, tokens)
    assert.ok(check.compactableHeadroom >= 16384)
  }
  assert.equal(negotiateSmallerMaxTokens(400, '{"error":{"message":"max_tokens must be <= 32768"}}', 131072), 32768)
  assert.equal(negotiateSmallerMaxTokens(400, 'This model maximum context length is 128000 tokens. However, you requested 150000 tokens (20000 in the messages, 130000 in the completion).', 130000), 107488)
  assert.equal(negotiateSmallerMaxTokens(422, 'invalid completion_tokens value', 131072), 65536)
  assert.equal(negotiateSmallerMaxTokens(500, 'max_tokens error', 131072), undefined)
})

test('universal paper2resources helpers parse DOI/arXiv, detect repo CLI manifests, filter generic GitHub links, and emit deterministic Skill checks', async () => {
  const {mkdtemp, rm, readFile} = await import('node:fs/promises')
  const {tmpdir} = await import('node:os')
  const {join} = await import('node:path')
  const {parseDoiInput, parseArxivInput, detectRepoCliManifest} = await import('../commands/create/paper2plugin/literature.ts')
  const {extractCandidateGitHubRepos} = await import('../commands/create/entry-add-paper.ts')
  const {generateChecksForDraft} = await import('../commands/create/paper2plugin/checks-gen.ts')

  assert.equal(parseDoiInput('10.1038/s41586-024-08434-1'), '10.1038/s41586-024-08434-1')
  assert.equal(parseDoiInput('https://doi.org/10.1016/j.cell.2025.01.002'), '10.1016/j.cell.2025.01.002')
  assert.equal(parseDoiInput('PMC1234567'), undefined)
  assert.equal(parseArxivInput('arXiv:2502.12345v2'), '2502.12345v2')
  assert.equal(parseArxivInput('https://arxiv.org/pdf/2411.09876.pdf'), '2411.09876')
  assert.equal(parseArxivInput('https://example.com/2411.09876'), undefined)

  assert.deepEqual(detectRepoCliManifest({'pyproject.toml': '[project.scripts]\nmedtool = "medtool.cli:main"\n'}), {
    manifestKind: 'pyproject-cli', primaryBin: 'medtool', bins: ['medtool'],
  })
  assert.deepEqual(detectRepoCliManifest({'package.json': JSON.stringify({name: '@org/agent-cli', bin: {'agent-cli': './bin.js'}})}), {
    manifestKind: 'npm-cli', primaryBin: 'agent-cli', bins: ['agent-cli'],
  })
  assert.deepEqual(detectRepoCliManifest({'pyproject.toml': '[project]\nname = "purelib"\n'}), {
    manifestKind: 'pyproject-lib', primaryBin: null, bins: [],
  })

  const repos = extractCandidateGitHubRepos([{
    name: 'paper.pdf', sha256: 'c'.repeat(64), source: 'user-provided:paper.pdf',
    text: 'Built on https://github.com/pytorch/pytorch and released at https://github.com/AcmeBio/SpatialFlow.git.',
  }])
  assert.deepEqual(repos, [{owner: 'AcmeBio', repo: 'SpatialFlow', url: 'https://github.com/AcmeBio/SpatialFlow'}])

  const dir = await mkdtemp(join(tmpdir(), 'med-skill-checks-'))
  try {
    const outPath = join(dir, 'skill-checks.mjs')
    const skillDraft = {
      schemaVersion: 1, kind: 'dsh-med-entry-add-draft', draftId: 'draft-test', status: 'produced',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      query: 'spatial workflow skill', feedback: [], route: 'paper', summary: 'test', sources: [], missing: [],
      input: [{filename: 'SKILL.md', content: '---\nname: spatial-flow\ndescription: "Spatial workflow"\n---\n# Spatial Flow\n'}],
      usage: null,
      receipt: {
        entries: [{
          schema_version: 1, id: 'skill:user/added/' + 'a'.repeat(24), stable_id: 'paper-skill:' + 'b'.repeat(64),
          type: 'skill', provider: 'skill:user/added', name: 'spatial-flow', description: 'Spatial workflow',
          component_id: 'user:' + 'd'.repeat(24), source: {repository: 'urn:dsh-med:user-skill:' + 'b'.repeat(64), revision: 'e'.repeat(64)},
          evidence: [], categories: ['paper-derived'], trust: 'candidate',
        }],
        missing: [],
      },
    }
    const gen = await generateChecksForDraft(skillDraft, outPath)
    assert.equal(gen.usage, null)
    const src = await readFile(outPath, 'utf8')
    assert.match(src, /ctx\.skills\.list/)
    assert.match(src, /"spatial-flow"/)
    const checks = await import(pathToFileURL(outPath).href)
    const stale = {name:'spatial-flow',content:'unexpected instructions'}
    await assert.rejects(checks.runtimeCheck({skills:{list:async()=>[stale],get:async()=>stale}},assert), /instructions differ/)
  } finally {
    await rm(dir, {recursive: true, force: true})
  }
})

test('scan all root manifests and require an unambiguous executable declaration', async () => {
  const {detectRepoCliManifest} = await import('../commands/create/paper2plugin/literature.ts')
  const library = {'pyproject.toml': '[project]\nname = "lib"'}
  const npm = {'package.json': JSON.stringify({bin: {exporter: './export.mjs'}})}
  assert.equal(detectRepoCliManifest({...library, ...npm}).primaryBin, 'exporter')
  assert.equal(detectRepoCliManifest({'Cargo.toml': '[package]\nname = "lib"\n[lib]'}).primaryBin, null)
  assert.equal(detectRepoCliManifest({'Cargo.toml': '[package]\nname = "lib"\n[[bin]]\nname = "worker"'}).primaryBin, 'worker')
  const multi = detectRepoCliManifest({...npm, 'pyproject.toml': '[project.scripts]\nimporter = "lib.cli:main"'})
  assert.deepEqual(multi.bins.sort(), ['exporter', 'importer'])
  assert.equal(multi.primaryBin, null)
  assert.equal(detectRepoCliManifest({'package.json': '{"bin":{"bad":"../outside"}}'}).primaryBin, null)
})

test('a verified quote alone cannot establish a mechanism', () => {
  const doc = {text: 'retain a rolling record of prior events', sha256: 'b'.repeat(64)}
  const mechanisms = ['orchestration', 'contextMemory', 'permissions', 'evaluationFeedback'].map(role =>
    ({role, status: 'unsupported', reason: 'insufficient', description: 'no support', evidence: [], replaces: []}))
  Object.assign(mechanisms[1], {status: 'supported', evidence: [{sha256: doc.sha256, quote: doc.text}],
    hook: 'session/event', state: 'event window', intervention: 'update memory', observableEffect: 'prompt changes'})
  for (const key of ['hook', 'state', 'intervention', 'observableEffect']) {
    const raw = {documentType: 'paper', summary: 'demo', mechanisms: structuredClone(mechanisms)}
    delete raw.mechanisms[1][key]
    assert.throws(() => parseDocumentAnalysis(raw, [doc]), /mechanism/)
    assert.equal(parseDocumentAnalysis(raw, [doc], {downgradeUnverifiedEvidence: true}).mechanisms[1].status, 'unsupported')
  }
})

test('local coverage is unique and a repository match requires type, command and frozen version', async () => {
  const {coveredEntry} = await import('../commands/create/entry-add-existing.ts')
  const {matchingRepoCli} = await import('../commands/create/entry-add-paper.ts')
  const source = {repository: 'https://github.com/synthetic/pair', revision: 'a'.repeat(40)}
  const entry = (type, name) => ({name, id: type + ':' + name, description: name, type, source, trust: 'formal', searchable: true, planned: false, availability: {}, capabilities: []})
  const rows = [entry('mcp', 'service'), entry('cli', 'import-data'), entry('cli', 'export-data')]
  const selections = new Map(rows.map(e => [e.id, e.type === 'mcp' ? 'export-data' : e.name]))
  assert.equal(coveredEntry('export data', rows).id, 'cli:export-data')
  assert.equal(coveredEntry('export data and plot', rows), undefined)
  assert.equal(coveredEntry('export data', [...rows,entry('skill','export-data')]), undefined)
  assert.equal(matchingRepoCli(rows, selections, source, 'export-data').id, 'cli:export-data')
  assert.equal(matchingRepoCli(rows.slice(0,2), selections, source, 'export-data'), undefined)
  assert.equal(matchingRepoCli(rows, selections, {...source, revision:'b'.repeat(40)}, 'export-data'), undefined)
})

test('only frozen package evidence is used during replay, timeouts are not missing commands', async () => {
  const {parsePaperInput, researchPaperEntry} = await import('../commands/create/entry-add-paper.ts')
  const requests = [], sha = 'd'.repeat(40)
  const get = async url => {
    requests.push(url)
    if (url.endsWith('/commits/HEAD')) return {status: 200, bytes: Buffer.from(JSON.stringify({sha}))}
    assert.ok(url.includes(sha))
    if (url.endsWith('/Cargo.toml')) throw Error('timeout')
    const content = url.endsWith('/package.json') ? '{"name":"demo","version":"1.0.0","bin":{"dump":"./bin/run.js","load":"bin/load.js"}}'
      : url.endsWith('/bin/run.js') ? 'throw Error("never execute upstream")'
      : url.includes('contents/examples?') ? '[{"type":"file","name":"simple.md"},{"type":"file","name":"../outside.md"}]'
      : url.endsWith('/examples/simple.md') ? 'dump --help' : ''
    return {status: content ? 200 : 404, bytes: Buffer.from(content)}
  }
  const m = await captureWebOrRepoSource('https://github.com/synthetic/demo', get)
  assert.equal(m.repoProbe.reads['Cargo.toml'], 'unavailable')
  assert.equal(m.repoProbe.samples['examples/simple.md'], 'dump --help')
  assert.match(m.text, /never execute upstream/)
  assert.ok(!requests.some(url => url.includes('outside')))
  const draft = {query:'dump',feedback:[],paper:{targetType:'cli',materials:[m],offline:true}}
  const result = await researchPaperEntry(draft)
  assert.match(result.missing[0], /读取不完整.*Cargo.toml/)
  assert.equal(requests.filter(u=>u.endsWith('HEAD')).length,1)
  m.repoProbe.manifests['package.json'] = '{}'
  assert.throws(()=>parsePaperInput(draft.paper), /file hash/)
})

test('failed, unsupported and requested but blocked mechanisms have different denominators', async () => {
  const {mechanismProgress} = await import('../commands/create/entry-add-mechanisms.ts')
  const {jointPassed,checkPluginCombination} = await import('../commands/create/paper2plugin/joint.ts')
  const progress = mechanismProgress([{status:'supported',outcome:'generated',precheckWarning:'retry'}, {status:'supported',outcome:'failed'}, {status:'unsupported'}])
  assert.deepEqual(progress, {generated:1,planned:2,failed:1,warnings:1,blocked:0})
  assert.equal(mechanismProgress([{status:'unsupported',outcome:'blocked'}]).planned,1)
  const joint = await checkPluginCombination([])
  assert.equal(jointPassed(joint),true)
  const components = ['contextMemory','evaluationFeedback'].map(role=>({entryId:role,entryVersion:'1',
    files:[{path:'paper.json',content:JSON.stringify({harness:{role,replaces:['@deepseek-ai/dsh-session-persistence-jsonl']}})}]}))
  const collision = await checkPluginCombination(components)
  assert.equal(collision.status,'failed')
  assert.equal(collision.conflicts[0].kind,'replacement')
  assert.deepEqual(collision.conflicts[0].entryIds,components.map(c=>c.entryId))
  assert.ok(!Object.hasOwn(collision,'blockedEntryIds'))
  assert.equal(jointPassed(collision),false)
  assert.equal(jointPassed({...collision,status:'passed',configurationVerified:true}),false)
})

test('automatic checks require a matching receipt and a bounded independent host correction', async t => {
  const {canCorrectChecks,recordGeneratedChecks,reviewChecks,readDispute,hostCheckFailure} = await import('../commands/create/paper2plugin/checks-review.ts')
  const {intakeHash} = await import('../core/shared/fs-lock.ts')
  const root=await mkdtemp(join(tmpdir(),'med-checks-test-'))
  const old=process.env.DSH_MED_USER_INVENTORY
  process.env.DSH_MED_USER_INVENTORY=root
  t.after(async()=>{if(old===undefined) delete process.env.DSH_MED_USER_INVENTORY;else process.env.DSH_MED_USER_INVENTORY=old;await rm(root,{recursive:true,force:true})})
  const checks=Buffer.from('export async function runtimeCheck(ctx,assert) { assert.ok(ctx.tools.list().length) }\nexport async function integrationCheck(ctx,assert,{runTask}){assert.ok(await runTask({prompt:"a"}))}')
  const sha=intakeHash(checks), file=join(root,'checks.mjs'), digest='b'.repeat(64)
  assert.equal(await canCorrectChecks(digest,file,sha,false),false)
  await recordGeneratedChecks(digest,file,sha)
  assert.equal(await canCorrectChecks(digest,file,sha,false),true)
  assert.equal(await canCorrectChecks(digest,file,sha,true),false)
  assert.equal(await canCorrectChecks(digest,file,'a'.repeat(64),false),false)
  assert.equal(await canCorrectChecks(digest+'0',file,sha,false),false)
  assert.equal(readDispute({line:1},checks.toString()),undefined)
  const request={entryId:'one',role:'contextMemory',checks,failure:'ctx.tools.list is not a function',materials:[]}
  assert.equal(hostCheckFailure(checks.toString(),request.failure),true)
  const answer={decision:'correct',reason:'DSH API',line:1,before:'ctx.tools.list()',after:'ctx.tools.definitions()'}
  const review={seen:new Set(),used:0,judge:async()=>answer}
  const first=await reviewChecks(review,request)
  assert.equal(first.verdict.status,'accepted')
  assert.notEqual(first.verdict.previousSha256,first.verdict.nextSha256)
  assert.match(first.checks.toString(),/assert.ok\(ctx.tools.definitions\(\).length\)/)
  assert.equal(await reviewChecks(review,request),undefined)
  assert.equal((await reviewChecks(review,{...request,entryId:'two'})).verdict.status,'accepted')
  assert.equal((await reviewChecks(review,{...request,entryId:'three'})).verdict.status,'blocked')
  assert.equal(review.used,2)
  const weaker={seen:new Set(),used:0,judge:async()=>({...answer,after:'true'})}
  assert.equal((await reviewChecks(weaker,request)).verdict.status,'blocked')
  assert.equal(weaker.used,0)
})

test('installer selects the manifest that actually declares the requested command', async () => {
  const {inspectGithubMcpSourcePlan} = await import('../core/installer/engine/cli.ts')
  const sha = 'a'.repeat(40)
  const locator = 'github:synthetic/demo?bin=exporter#' + sha
  const fetcher = async url => {
    const path = String(url)
    assert.ok(path.includes(sha))
    if (path.endsWith('pyproject.toml')) return new Response('[project]\nname="library"\nversion="1.0.0"')
    if (path.endsWith('package.json')) return Response.json({name:'demo', version:'1.0.0', bin:{exporter:'./export.js'}})
    throw Error('unexpected ' + path)
  }
  const plan = await inspectGithubMcpSourcePlan('cli', locator, locator, {}, undefined, tmpdir(), fetcher)
  assert.equal(plan.details.providerKind, 'github-npm')
  assert.equal(plan.details.bin, 'exporter')
  assert.equal(plan.details.sourceManifest, 'package.json')
})

test('creation endpoints distinguish no output, unfinished review, failed admission and incomplete coverage',async()=>{
  const {creationEndpoint}=await import('../commands/create/component-status.ts')
  const result=(totalCount,readyCount,ready,admissionStopped)=>
    creationEndpoint({totalCount,readyCount,ready,admissionStopped})
  assert.deepEqual(result(0,0,false,false),{code:'E01',label:'未产出组件'})
  assert.deepEqual(result(0,0,false,true),{code:'E01',label:'未产出组件'})
  assert.equal(result(1,0,false,false),null)
  assert.deepEqual(result(2,0,false,true),{code:'E02',label:'全部候选'})
  assert.deepEqual(result(2,1,false,true),{code:'E03',label:'部分交付'})
  assert.deepEqual(result(1,1,false,true),{code:'E03',label:'部分交付'})
  assert.deepEqual(result(1,1,true,true),{code:'E04',label:'完整交付'})
})

test('review guidance and workflow diagrams use the same four endpoints as create',async()=>{
  const {creationEndpoint}=await import('../commands/create/component-status.ts')
  const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
  const {readFile}=await import('node:fs/promises')
  const expected=[[0,0,false],[1,0,false],[2,1,false],[1,1,true]].map(([totalCount,readyCount,ready])=>{
    const {code,label}=creationEndpoint({totalCount,readyCount,ready,admissionStopped:true})
    return code+' '+label
  })
  const names=text=>Array.from(text.matchAll(/(?:^ *- |")(E\d{2})\s+([\u4e00-\u9fff]+)/gm),m=>m[1]+' '+m[2]).sort()
  assert.deepEqual(names(paperPrompts['5-01']),expected)
  const root=new URL('../../tests/paper2component/logic/',import.meta.url)
  const flows=['01-overview/paper2component-flow','01-overview/prompt-panorama','02-steps/step-5-review']
  for(const file of flows){
    const source=await readFile(new URL('diagrams/'+file+'.mmd',root),'utf8')
    assert.deepEqual(names(source),expected,file)
  }
})

test('only candidate and formal are counted, independently of draft and registration progress', async () => {
  const {entryAddDraftView,entryAddAcceptanceDigest} = await import('../commands/create/entry-add-draft.ts')
  const draft = {draftId:'a-'+'1'.repeat(20), revision:1, query:'demo', feedback:[], summary:'test', sources:[], research:[],
    materialPins:[], input:[], missing:['missing source'], status:'research-needed'}
  const view = () => entryAddDraftView(draft)
  assert.equal('status' in view(),false)
  assert.equal(view().ready,false)
  assert.deepEqual(view().componentCounts,{candidate:0,formal:0})
  assert.equal(view().blockedReason,'missing source')
  assert.deepEqual(view().endpoint,{code:'E01',label:'未产出组件'})
  assert.equal('endpoint' in draft,false)
  const entries=['one','two','three'].map(stable_id=>({type:'dsh-plugin',stable_id,harness:{role:stable_id}}))
  Object.assign(draft, {status:'produced',approvedDigest:'a'.repeat(64),missing:[],receipt:{entries}})
  const digest = entryAddAcceptanceDigest(draft)
  const ids=view().components.map(c=>c.entryId)
  assert.deepEqual(view().componentCounts,{candidate:3,formal:0})
  assert.ok(view().components.every(c=>c.reason==='待审阅确认'))
  assert.equal(view().endpoint,null)
  draft.localInventory = {status:'registration-blocked',reason:'busy'}
  assert.equal(view().componentCounts.candidate,3)
  assert.ok(!Object.hasOwn(view(),'blockedEntryIds'))
  assert.deepEqual(view().endpoint,{code:'E02',label:'全部候选'})
  assert.equal(view().components[0].reason,'busy')
  draft.localInventory = {status:'added',entryIds:ids,installationChecks:[]}
  assert.equal(view().componentCounts.candidate,3)
  draft.localInventory.installationChecks = [{entryId:ids[0],check:{status:'configure',reason:'configuration needed'}}]
  assert.deepEqual(view().components.map(c=>c.status),['candidate','candidate','candidate'])
  draft.localInventory.installationChecks = []
  const jointCheck = {status:'failed',participants:ids.map(entryId=>({entryId})),
    conflicts:[{kind:'tool',name:'duplicate',entryIds:ids.slice(0,2)}],configurationVerified:true,runtimeVerified:false}
  draft.lastBuild = {entryIds:ids,formalEntryIds:ids,totalCount:3,jointCheck}
  assert.deepEqual(view().componentCounts,{candidate:2,formal:1})
  assert.equal(view().endpoint.code,'E03')
  assert.deepEqual(view().formalEntryIds,[ids[2]])
  assert.deepEqual(view().candidateEntryIds,ids.slice(0,2))
  assert.equal(view().blockedReason,undefined)
  assert.ok(view().components.slice(0,2).every(c=>c.reason.includes('duplicate')))
  assert.ok(view().nextActions.some(a=>a.action==='revise'))
  assert.ok(!view().nextActions.some(a=>a.action==='retry-checks'))
  assert.deepEqual(view().usableEntryIds,view().formalEntryIds)
  assert.deepEqual(view().nextActions.filter(a=>a.action==='inspect-entry').map(a=>a.args[1]),[ids[2]])
  assert.equal(view().ready,false)
  Object.assign(jointCheck,{status:'passed',runtimeVerified:true,conflicts:[]})
  assert.equal(view().componentCounts.formal,3)
  assert.deepEqual(view().endpoint,{code:'E04',label:'完整交付'})
  assert.equal(view().ready,true)
  assert.equal(entryAddAcceptanceDigest(draft),digest)
  draft.lastBuild.totalCount=4
  assert.deepEqual([view().ready,view().readyCount,view().totalCount],[false,3,3])
  assert.equal(view().endpoint.code,'E03')
})

test('standalone reuse keeps the catalog type and ID even when the receipt contains a wrapper Skill', async () => {
  const {entryAddDraftView} = await import('../commands/create/entry-add-draft.ts')
  const id='cli:example/demo'
  const draft={draftId:'a-'+'c'.repeat(20),revision:1,query:'tool',feedback:[],sources:[],input:[],missing:[],status:'produced',
    receipt:{reuseEntryIds:[id],entries:[{type:'skill',stable_id:'wrapper',route:'existing'}]}}
  const first=entryAddDraftView(draft)
  assert.deepEqual(first.components,[{id,entryId:id,type:'cli',origin:'reuse',status:'candidate',reason:'待审阅确认'}])
  draft.localInventory={status:'added',entryIds:[id],reusedEntryIds:[id]}
  assert.equal(entryAddDraftView(draft).components[0].status,'formal')
  assert.equal(entryAddDraftView(draft).ready,true)
})

test('required dependencies propagate per target, optional uses and absent artifacts stay separate', async () => {
  const {entryAddDraftView,entryAddAcceptanceDigest} = await import('../commands/create/entry-add-draft.ts')
  const item=(id,requires=[])=>({id,type:'skill',decision:'generate',functionIds:[id],requires})
  const items=[item('parent',['child']),item('child',['tool']),item('tool'),{...item('peer'),uses:['tool']},item('missing')]
  const outcomes=items.map(({id})=>id==='missing' ? {id,outcome:'failed',reason:'no artifact'} :
    {id,outcome:'generated',entryId:'skill:'+id})
  const receipt={schemaVersion:1,routingPlan:{schemaVersion:1,items,pending:[]},outcomes,entries:[]}
  const ids=['skill:repaired','skill:child','skill:parent','skill:peer']
  const targets=ids.map(entryId=>({id:entryId==='skill:repaired'?'tool':entryId.slice(6),entryId,available:true}))
  const jointCheck={status:'failed',participants:[],
    conflicts:[{kind:'tool',name:'duplicate',entryIds:['skill:repaired','skill:child']}]}
  const draft={draftId:'a-'+'a'.repeat(20),revision:1,query:'workflow',feedback:[],summary:'',sources:[],research:[],materialPins:[],input:[],
    missing:[],paper:{targetType:'auto'},approvedDigest:'b'.repeat(64),status:'produced',receipt,
    localInventory:{status:'added',entryIds:ids,targets},lastBuild:{entryIds:ids,totalCount:5,formalEntryIds:ids,jointCheck}}
  const digest=entryAddAcceptanceDigest(draft)
  const view=entryAddDraftView(draft)
  assert.equal('status' in view,false)
  assert.equal(view.ready,false)
  assert.deepEqual(view.componentCounts,{candidate:3,formal:1})
  assert.deepEqual(view.formalEntryIds,['skill:peer'])
  assert.deepEqual(view.candidateEntryIds,ids.slice(0,3))
  assert.deepEqual(view.components.map(c=>c.revisionTarget),['tool','child','child',undefined])
  assert.deepEqual(view.nextActions.filter(a=>a.action==='revise' && a.args.includes('--target')).map(a=>a.args[5]),['tool','child','missing'])
  assert.ok(!view.nextActions.some(a=>['retry-checks','accept-with-repair'].includes(a.action)))
  assert.equal(view.totalCount,4)
  assert.equal(view.generation.failed,1)
  assert.equal(view.review.digest,digest)
  Object.assign(jointCheck,{status:'not-applicable',conflicts:[]})
  targets[0].available=false
  assert.deepEqual(entryAddDraftView(draft).componentCounts,{candidate:3,formal:1})
  assert.deepEqual(entryAddDraftView(draft).usableEntryIds,['skill:peer'])
  targets[0].available=true
  const retry=entryAddDraftView(draft)
  assert.equal(retry.readyCount,4)
  assert.equal(retry.ready,false)
  assert.equal(retry.review.digest,digest)
  assert.equal(draft.receipt.outcomes[2].entryId,'skill:tool')
})

import {affectedTargets, dependencyOrder, makeRoutingPlan, proposalItems, readNeeds, resolveTarget} from '../commands/create/paper2plugin/routing.ts'
import {renderSkill} from '../commands/create/paper2plugin/route-skill.ts'
import {checkReuse} from '../commands/create/paper2plugin/route-sources.ts'
import {generationProgress} from '../commands/create/entry-add-auto.ts'

function routeFixture() {
  const quote='Check a synthetic list and flag any empty fields.'
  const evidence={sourceRef:'paper:1',quote}
  const lookup={ref:'catalog:1',entryId:'mcp:example/lookup',name:'lookup',description:'Look up required fields.',role:null,version:'a'.repeat(40),
    digest:'b'.repeat(64),type:'mcp',envRefs:[],tool:'mcp__example__lookup',matches:['check']}
  const context={sources:new Map([['paper:1',quote],[lookup.ref,lookup.description]]),snapshotId:'a'.repeat(64),bins:[],candidates:[lookup]}
  context.needs=readNeeds({needs:[{id:'check',input:'list',operation:'check',output:'missing',success:'all fields checked',constraints:[],evidence}]},context.sources)
  const reuse={id:'lookup',type:'mcp',decision:'reuse',role:null,reason:'lookup',evidence:[{sourceRef:lookup.ref,quote:lookup.description}],
    reuseRef:lookup.ref,binRef:null,mechanism:null,skill:null,capabilities:[],relations:[],declarations:[],gaps:[]}
  const skill={...reuse,id:'check-list',type:'skill',decision:'generate',reason:'Check list',evidence:[evidence],reuseRef:null,
    skill:{input:'fields',steps:['look up fields','compare'],output:'missing',success:'all checked',toolRefs:['tool:lookup']},
    capabilities:[{domain:'general',subdomain:'validation',task:'check-list',inputs:[{type:'list'}],outputs:[{type:'report'}],database:[],evidence}],
    relations:[{type:'requires',targetRef:'item:lookup',condition:'always',evidence}],declarations:[{kind:'external-tool',resourceRef:'tool:lookup',evidence}]}
  return {lookup,context,raw:{schemaVersion:1,items:[skill,reuse].map(t=>({...t,functionIds:['check']}))}}
}

test('routing validates input, grounds tool, evidence and dependency IDs before generation',()=>{
  const {context,raw}=routeFixture()
  const plan=makeRoutingPlan(raw,context)
  assert.deepEqual(dependencyOrder(plan.items).map(t=>t.id),['lookup','check-list'])
  assert.deepEqual([...affectedTargets(plan.items,'mcp')],['lookup','check-list'])
  assert.deepEqual([...affectedTargets(plan.items,'skill')],['check-list'])
  assert.throws(()=>resolveTarget([...plan.items,{...plan.items[0],id:'more'}],'skill'),/ambiguous/)
  assert.throws(()=>dependencyOrder([{id:'a',requires:['b']},{id:'b',requires:['a']}]),/cyclic/)
  for(const mutate of [
    ([s])=>{s.trust='formal'},([s])=>{s.id='../escape'}, ([s])=>{s.evidence[0].quote='a nonexistent material'},
    ([s])=>{s.declarations[0].resourceRef='service:invented'}, ([s])=>{s.skill.toolRefs=['bin:lookup']},
    ([s])=>{s.relations[0].targetRef='item:check-list'},([s])=>{s.relations.push({...s.relations[0],type:'uses'})},
    ([s])=>{s.relations[0].condition=null},([,m])=>{m.decision='generate'},([,m])=>{m.reuseRef='catalog:9'},
    ([,m])=>{m.id='check-list'},([s])=>{s.capabilities=[]},
  ]) {
    const invalid=structuredClone(raw);mutate(invalid.items)
    assert.throws(()=>makeRoutingPlan(invalid,context))
  }
  assert.throws(()=>proposalItems({schemaVersion:1,items:raw.items,eligible:true}))
  const {lookup}=routeFixture()
  assert.doesNotThrow(()=>checkReuse(lookup,lookup))
  assert.throws(()=>checkReuse({...lookup,version:'b'.repeat(40)},lookup))
  assert.throws(()=>checkReuse({...lookup,tool:'other'},lookup))
})

test('auto Skill renders an explicit MCP mapping, checks failures and refuses invented calls',()=>{
  const {raw,context,lookup}=routeFixture()
  const item=makeRoutingPlan(raw,context).items[0]
  const bindings=[{ref:'tool:lookup',entryId:lookup.entryId,tool:lookup.tool,version:lookup.version,required:true}]
  const action={action:'fetch',result:'list',failure:'report incomplete',calls:[{when:'always',toolRef:'tool:lookup',parameters:'table name'}]}
  const request={description:'Review a list',steps:[action,{...action,action:'check',calls:[]}],positive:'complete',negative:'incomplete'}
  const {files,entry}=renderSkill(item,bindings,request)
  assert.equal(entry.name,item.id)
  const other=renderSkill({...item,id:'another-task'},bindings,request)
  assert.equal(other.entry.name,'another-task')
  assert.match(other.files[0].content,/name: another-task/)
  assert.throws(()=>renderSkill(item,bindings,{...request,name:'another-task'}),/unknown field/)
  for(const id of ['bad--id','bad-']) {
    assert.throws(()=>proposalItems({...raw,items:[{...raw.items[0],id}]}),/安装名/)
  }
  assert.ok(files[0].content.includes(lookup.tool))
  assert.ok(files[0].content.includes(lookup.version))
  assert.match(files[0].content,/1[.] fetch/)
  assert.ok(!files[0].content.includes(item.skill.steps[0]))
  assert.equal(item.skill.steps[0],'look up fields')
  assert.throws(()=>renderSkill(item,bindings,{...request,positive:request.negative}))
  assert.throws(()=>renderSkill(item,[],request))
  for(const toolRef of [lookup.tool,lookup.entryId,'tool:other','bash']){
    const steps=request.steps.map(step=>({...step,calls:step.calls.map(call=>({...call,toolRef}))}))
    assert.throws(()=>renderSkill(item,bindings,{...request,steps}),/unknown toolRef.*steps\[0\].*tool:lookup/)
  }
  const second={...bindings[0],ref:'tool:other',tool:'mcp__example__other',entryId:'mcp:example/other'}
  const pair=[...bindings,second]
  const both={...item,skill:{...item.skill,toolRefs:pair.map(b=>b.ref)}}
  const calls=pair.map((b,i)=>({when:i?'alternative':'primary',toolRef:b.ref,parameters:'table name'}))
  const withCalls=calls=>({...request,steps:[{...action,calls},request.steps[1]]})
  const joined=renderSkill(both,pair,withCalls(calls)).files[0].content
  assert.match(joined,/调用条件 primary 调用 mcp__example__lookup.*\s+调用条件 alternative 调用 mcp__example__other/)
  assert.throws(()=>renderSkill(both,pair,request),/未使用的绑定 ID .*other.*已覆盖的调用 .*lookup/)
  assert.throws(()=>renderSkill(both,pair,withCalls([calls[0],calls[0]])),/同一步/)
  assert.throws(()=>renderSkill(both,pair,withCalls([calls[0],{...calls[1],when:''}])),/when/)
  assert.throws(()=>renderSkill(both,pair,withCalls([{...calls[0],parameters:null},calls[1]])),/parameters/)
  assert.throws(()=>renderSkill(item,bindings,{...request,negative:'mcp__unknown__invocation'}))
  const outcomes=[{id:'lookup',outcome:'reuse'},{id:'check-list',outcome:'failed'}]
  assert.deepEqual(generationProgress({routingPlan:makeRoutingPlan(raw,context),outcomes}),
    {planned:1,generated:0,warnings:0,failed:1,blocked:0,reused:1,skipped:0,pending:1})
})

test('missing execution lists every unproduced function and requests evidence, without creating components',async()=>{
  const {entryAddDraftView}=await import('../commands/create/entry-add-draft.ts')
  const items=['a','b'].map(id=>({id,type:'skill',functionIds:[id],decision:'generate',requires:[]}))
  const receipt={schemaVersion:1,entries:[],routingPlan:{schemaVersion:1,items,pending:[]},
    outcomes:items.map(({id})=>({id,outcome:'blocked',reason:'missing tool '+id}))}
  const view=entryAddDraftView({draftId:'a-'+'e'.repeat(20),revision:1,query:'derive',feedback:[],summary:'test',input:[],
    sources:[],research:[],materialPins:[],missing:['missing tool a'],status:'research-needed',
    paper:{targetType:'auto',deriveFromMaterials:true,offline:true},receipt})
  assert.deepEqual(view.components,[])
  assert.deepEqual(view.routingPlan.pending,['a','b'])
  assert.deepEqual(view.endpoint,{code:'E01',label:'未产出组件'})
  assert.equal(view.generation.pending,2)
  assert.ok(view.next.includes('missing tool b'))
  assert.deepEqual(view.nextActions.find(a=>a.action==='draft-with-sources').args,
    ['create','draft','--type','auto','--offline','--from'])
  assert.equal(view.nextActions.some(a=>a.action==='accept'),false)
  assert.deepEqual(receipt.routingPlan.pending,[])
})

test('pending follows actual primary output and required dependencies without promoting a helper', async () => {
  const {deliveryPlan}=await import('../commands/create/paper2plugin/routing.ts')
  const plan={pending:[],items:[
    {id:'owner',decision:'generate',functionIds:['a','b'],requires:['tool']},
    {id:'tool',decision:'reuse',functionIds:['a','b'],requires:[]},
    {id:'note',decision:'generate',functionIds:['a'],requires:[]}
  ],typeAssessments:['a','b'].map(functionId=>({functionId,primaryId:'owner',supportIds:functionId==='a'?['tool','note']:['tool']}))}
  const before=structuredClone(plan)
  const outcomes=[{id:'owner',outcome:'blocked'},{id:'tool',outcome:'reuse'},{id:'note',outcome:'failed'}]
  const missed=deliveryPlan(plan,outcomes)
  assert.deepEqual(missed.pending,['a','b'])
  assert.deepEqual(missed.typeAssessments.map(t=>[t.primaryId,t.supportIds]),[[null,['tool']],[null,['tool']]])
  assert.deepEqual(deliveryPlan(missed,outcomes),missed)
  outcomes[0].outcome='generated'
  const separate=deliveryPlan(plan,outcomes)
  assert.deepEqual(separate.pending,[])
  assert.deepEqual(separate.typeAssessments[0].supportIds,['tool'])
  outcomes[1].outcome='failed'
  assert.deepEqual(deliveryPlan(plan,outcomes).pending,['a','b'])
  assert.deepEqual(plan,before)
})

test('unverified evidence leaves other targets available and an unmet function pending',()=>{
  const {raw,context}=routeFixture()
  context.needs.push({...context.needs[0],id:'lookup-fields'})
  raw.items[1].functionIds=['lookup-fields']
  raw.items[0].evidence=[{sourceRef:'paper:1',quote:'An unsupported claim about the procedure.'}]
  assert.throws(()=>makeRoutingPlan(raw,context),/引文/)
  const plan=makeRoutingPlan(raw,context,true)
  assert.equal(plan.items[0].decision,'skip')
  assert.equal(plan.items[1].decision,'reuse')
  assert.deepEqual(plan.pending,['check'])
  const locked={...context.candidates[0],envRefs:['P2C_SYNTHETIC_MISSING_ENV_REF']}
  assert.throws(()=>checkReuse(locked,locked),/缺少配置/)
})

test('auto refuses ambiguous target checks and preserves exact filenames on preview validation',async()=>{
  const {checkedOutcome}=await import('../commands/create/entry-auto-admission.ts')
  const {targetFiles}=await import('../commands/create/entry-add-auto.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const items=['first','second'].map(id=>({id,type:'skill'}))
  const outcomes=items.map(({id})=>({id,outcome:'generated',files:[{preview:id+'.SKILL.md',filename:'SKILL.md',sha256:intakeHash(id)}]}))
  const receipt={routingPlan:{items},outcomes}
  const draft={input:items.map(({id})=>({filename:id+'.SKILL.md',content:id}))}
  assert.throws(()=>checkedOutcome(receipt),/target/)
  assert.throws(()=>checkedOutcome(receipt,'skill'),/ambiguous/)
  assert.deepEqual(targetFiles(draft,checkedOutcome(receipt,'second')),[{filename:'SKILL.md',content:'second'}])
  draft.input[0].content='altered'
  assert.throws(()=>targetFiles(draft,checkedOutcome(receipt,'first')),/changed/)
})

test('auto considers only pinned command declarations in complete non-reference snapshots',async t=>{
  const {routeSources}=await import('../commands/create/paper2plugin/route-sources.ts')
  const {manifestPaths}=await import('../commands/create/paper2plugin/repo-manifests.ts')
  const {pinnedCliReport}=await import('../commands/create/entry-add-paper.ts')
  const p={owner:'example',repo:'labels',repository:'https://github.com/example/labels',revision:'a'.repeat(40),subdirectory:'',
    manifests:{'package.json':'{"name":"labels","bin":{"labels":"cli.js"}}'},samples:{'cli.js':'// synthetic entry point'},
    reads:Object.fromEntries(manifestPaths.map(path=>[path,'missing']))}
  const input={materials:[{name:'synthetic',source:p.repository,text:'Count labels.',repoProbe:p}],offline:true}
  const {bins}=routeSources(input)
  assert.equal(bins.length,1)
  const r=pinnedCliReport({query:'Count labels'},input,p,bins[0].command)
  assert.equal(r.receipt.entries[0].install.source,'github:example/labels?bin=labels#'+p.revision)
  const resources=[{type:'dataset',name:'Labels',required:true,configRef:'P2C_LOCAL_LABELS_PATH'},
    {type:'software',name:'Viewer',required:false,configRef:'P2C_OPTIONAL_VIEWER'}]
  const gated=pinnedCliReport({query:'Count labels'},input,p,bins[0].command,resources)
  const entry=gated.receipt.entries[0]
  assert.notEqual(entry.stable_id,r.receipt.entries[0].stable_id)
  assert.deepEqual(entry.install.required_env_refs,['P2C_LOCAL_LABELS_PATH'])
  assert.deepEqual(JSON.parse(gated.input[0].content).requiredResources,resources)
  const {addUserEntries,loadUserInventoryContents}=await import('../core/catalog/user-inventory.ts')
  const {checkUserEntryInstallations}=await import('../commands/create/user-entry-install-check.ts')
  const root=await mkdtemp(join(tmpdir(),'local-labels-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const added=await addUserEntries(gated.receipt,{apply:true,root,origin:'paper',materials:gated.input})
  let called=false
  const unexpected=()=>{called=true;throw Error('unexpected installer invocation')}
  const [pending]=await checkUserEntryInstallations(added.entryIds,root,{plan:unexpected,install:unexpected})
  assert.equal(called,false)
  assert.deepEqual(pending.missingResources,['P2C_LOCAL_LABELS_PATH'])
  const [stored]=(await loadUserInventoryContents(root)).entries
  assert.equal(stored.entry.trust,'candidate')
  assert.deepEqual(stored.raw.requiredResources,resources)
  p.reads['Cargo.toml']='unavailable'
  assert.deepEqual(routeSources(input).bins,[])
  p.reads['Cargo.toml']='missing'
  input.materials[0].referenceOnly=true
  assert.deepEqual(routeSources(input).bins,[])
  input.materials[0].referenceOnly=false
  p.revision=null
  assert.deepEqual(routeSources(input).bins,[])
})

test('auto refuses plugin-specific flags and only selects automatic routing explicitly', async()=>{
  const {parsePaperInput}=await import('../commands/create/entry-add-paper.ts')
  const paper={materials:[{name:'method',sha256:'a'.repeat(64),source:'local',text:'synthetic'}],targetType:'auto'}
  assert.equal(parsePaperInput(paper).targetType,'auto')
  assert.throws(()=>parsePaperInput({...paper,harness:{role:'contextMemory'}}))
  assert.throws(()=>parsePaperInput({...paper,reviseTarget:'../escape'}))
  assert.throws(()=>parsePaperInput({...paper,mode:'mechanisms'}))
})

import {locateQuote, materialWindow} from '../commands/create/paper2plugin/evidence.ts'
import {readSkillReview} from '../commands/create/paper2plugin/route-skill.ts'

test('paper evidence returns a contiguous original span and never changes a mathematical claim',()=>{
  const body='前言 🚀\nAn ofﬁce\t ﬁle\n contains x² > 0.50.\nAfterword'
  const q='An office file contains x² > 0.50.'
  const span=locateQuote(body,q)
  assert.equal(body.slice(span.start,span.end),'An ofﬁce\t ﬁle\n contains x² > 0.50.')
  for (const modified of [q.replace('²','2'),q.replace('>','≥'),q.replace('0.50','0.05'),q.replace('file ',''),q.toLowerCase()]) {
    assert.equal(locateQuote(body,modified),undefined)
  }
  assert.equal(locateQuote(body,q,false),undefined)
  assert.equal(locateQuote('ﬁle is the required format','ile is the required format'),undefined)
  assert.equal(locateQuote('alpha beta gamma delta','alpha gamma delta'),undefined)
})

test('every embedded paper proof is restored without modifying frozen inputs or normalizing catalog bindings',()=>{
  const {raw,context}=routeFixture()
  const original=context.sources.get('paper:1').replace('list and','list\nand')
  context.sources.set('paper:1',original)
  const saved=structuredClone(raw)
  context.needs=readNeeds({needs:context.needs},context.sources)
  const plan=makeRoutingPlan(raw,context)
  const s=plan.items[0]
  for(const proof of [plan.needs[0].evidence,s.evidence[0],s.capabilities[0].evidence,s.relations[0].evidence,s.declarations[0].evidence])assert.equal(proof.quote,original)
  for(const span of plan.evidenceSpans)assert.equal(context.sources.get(span.sourceRef).slice(span.start,span.end),span.quote)
  assert.deepEqual(raw,saved)
  raw.items[1].evidence[0].quote='Look up\nrequired fields.'
  assert.throws(()=>makeRoutingPlan(raw,context),/引文/)
})

test('a component owns its function IDs, with many-to-many coverage checked before generation',()=>{
  const {raw,context}=routeFixture()
  context.needs.push({...context.needs[0],id:'compare'})
  assert.throws(()=>makeRoutingPlan(raw,context),/未分配.*compare/)
  raw.items[0].functionIds.push('compare')
  assert.equal(makeRoutingPlan(raw,context).items[0].expected.length,2)
  for(const ids of [undefined,[],['check','compare','compare'],['check','compare','other']]){
    const invalid=structuredClone(raw)
    invalid.items[0].functionIds=ids
    assert.throws(()=>makeRoutingPlan(invalid,context))
  }
  assert.throws(()=>makeRoutingPlan({...raw,assignments:{check:['check-list']}},context))
})

test('long material windows retain late query evidence, head and tail within a hard budget',()=>{
  const body='Preamble\n'+'A short line of background.\n'.repeat(5000)+'Protocol: reversible synthesis of a timeline.\n'+'Summary text.\n'.repeat(4800)+'Final section.'
  const w=materialWindow('paper:1',body,'timeline synthesis')
  assert.deepEqual(materialWindow('paper:1',body,'timeline synthesis'),w)
  const texts=w.ranges.map(x=>body.slice(x.start,x.end))
  assert.ok(texts.some(x=>x.includes('reversible synthesis of a timeline.')))
  assert.ok(texts[0].startsWith('Preamble'))
  assert.ok(texts.at(-1).endsWith('Final section.'))
  assert.ok(texts.join('').length<=48000)
  assert.ok(w.ranges.every(({start,end},k)=>end>start&&(!k||start>w.ranges[k-1].end)))
  assert.deepEqual(materialWindow('paper:2','short','').ranges,[{start:0,end:5}])
  const unicode='😀'.repeat(2000)
  assert.ok(materialWindow('paper:1',unicode,'',201).ranges.every(x=>unicode.slice(x.start,x.end).isWellFormed()))
})

test('Skill review requires two concrete analyses and explicit defect reporting',()=>{
  const good={normal:'counts two rows',boundary:'rejects empty table',notes:[],defects:[]}
  assert.deepEqual(readSkillReview(good,[]).defects,[])
  for (const r of [{...good,normal:''},{...good,boundary:null},{...good,defects:'ok'},{...good,trust:'formal'},{...good,defects:[null]}]) assert.throws(()=>readSkillReview(r,[]))
})

test('deployed context window is independent of output and old stores only inherit matching provider limits',async t=>{
  const {loadSettings,saveSettings,parseSettings}=await import('../commands/metaharness/settings.ts')
  const {modelPatch,validateChildCompactionConfig,hostCompactionConfig}=await import('../commands/metaharness/runtime.ts')
  const {mkdir,writeFile}=await import('node:fs/promises')
  const tmp=await mkdtemp(join(tmpdir(),'dsh-budget-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const dir=join(tmp,'profiles','demo')
  const settings={schemaVersion:1,runtime:tmp,home:tmp,profile:'demo',baseUrl:'https://example.invalid/v1',model:'synthetic',keyEnv:'DEMO_KEY',maxTokens:32768,timeoutMs:3000}
  const wide={...settings,maxTokens:131072,contextWindow:1000000}
  const patch=modelPatch(parseSettings(wide)),provider=patch[0].config.providers['medical-model']
  assert.deepEqual([provider.defaultContextWindow,provider.models[0].contextWindow,provider.defaultMaxTokens,provider.models[0].maxTokens],[1000000,1000000,131072,131072])
  assert.equal(validateChildCompactionConfig(hostCompactionConfig,wide.maxTokens,wide.contextWindow).thresholdTokens,750000)
  assert.throws(()=>parseSettings({...wide,contextWindow:wide.maxTokens}),/contextWindow/)
  assert.throws(()=>parseSettings({...wide,contextWindow:1.5}),/contextWindow/)
  await saveSettings(settings,tmp)
  assert.deepEqual(await loadSettings(tmp),settings)
  await mkdir(dir,{recursive:true})
  await writeFile(join(dir,'cordis.patch.yml'),JSON.stringify(modelPatch(settings)))
  assert.deepEqual(await loadSettings(tmp),settings)
  await writeFile(join(dir,'cordis.patch.yml'),JSON.stringify(patch))
  assert.deepEqual(await loadSettings(tmp),wide)
  provider.baseURL='https://other.invalid'
  await writeFile(join(dir,'cordis.patch.yml'),JSON.stringify(patch))
  assert.deepEqual(await loadSettings(tmp),settings)
  await saveSettings(wide,tmp)
  assert.deepEqual(await loadSettings(tmp),wide)
})

test('Skill review rejects speculative defects and preserves unverified test assumptions as notes',()=>{
  const notes=['rule for partial input unspecified']
  const review={normal:'counted',boundary:'gaps',notes,defects:[{quote:'return the index of every missing field',problem:'always returns 0'}]}
  const evidence=['For each row return the index of every missing field.']
  assert.deepEqual(readSkillReview(review,evidence).defects,['always returns 0'])
  assert.throws(()=>readSkillReview(review,['a conflicting test expectation']),/复核/)
  assert.deepEqual(readSkillReview({...review,defects:[]},evidence).notes,notes)
  const q='weight = factor * (1 − cost)'
  const source='weight = factor * ( 1 − cost )'
  const m=locateQuote(source,q)
  assert.equal(source.slice(m.start,m.end),source)
  assert.equal(locateQuote('only 1 2 samples available','only 12 samples available'),undefined)
})

test('synthetic case checks keep types, order, missing and null distinct and accept extra explanations',async()=>{
  const {parseSkillCases,compareSkillResults}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {expected}=parseSkillCases('{"input":"compute","expected":[{"values":[0.3,true],"item":null}]}')
  assert.deepEqual(compareSkillResults(expected,[{values:[0.1+0.2,true],item:null,note:'ok'}]),[])
  assert.deepEqual(compareSkillResults(expected,[{values:['0.3',1]}]),['results[0].values[0]','results[0].values[1]','results[0].item'])
  assert.deepEqual(compareSkillResults(expected,[]),['results.length'])
  for(const v of ['{}','{"input":"x","expected":[{}]}','{"input":"x","expected":[{"v":1,"v":2}]}','{"input":"x","expected":[]}', '{"input":"x","expected":[{"a":1}],"shell":"no"}'])assert.throws(()=>parseSkillCases(v))
})

test('only identical capability ports are collapsed before validating a model proposal',async()=>{
  const {normalizeModelPorts}=await import('../commands/create/paper2plugin/routing.ts')
  const {raw}=routeFixture()
  const spec=raw.items[0].capabilities[0]
  spec.inputs=[{type:'scalar',format:'int'},{format:'int',type:'scalar'},{type:'scalar',format:'float'}]
  spec.outputs.push({...spec.outputs[0]})
  assert.throws(()=>proposalItems(raw),/duplicate/)
  const item=proposalItems(normalizeModelPorts(raw))[0]
  assert.deepEqual(item.capabilities[0].inputs,[spec.inputs[0],spec.inputs[2]])
  assert.equal(item.capabilities[0].outputs.length,1)
  assert.deepEqual(item.skill,raw.items[0].skill)
  assert.equal(spec.inputs.length,3)
  spec.inputs.push({type:'scalar',format:'int',extra:1})
  assert.throws(()=>proposalItems(normalizeModelPorts(raw)),/additional properties/)
})

test('Skill case retries require explicit rate limiting and allow only completed read-only Skill loads',async()=>{
  const {caseRateLimited}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const end={type:'turn/end',data:{reason:{error:{code:'RATE_LIMIT'}}}}
  const run={finishReason:'error',events:[end],finalResponse:''}
  assert.equal(caseRateLimited(run),true)
  assert.equal(caseRateLimited({...run,events:[{type:'tool/call'},end]}),false)
  const call={type:'tool/call',data:{name:'skill',callId:'read'}}
  const result={type:'tool/result',data:{message:{toolCallId:'read',isError:false}}}
  assert.equal(caseRateLimited({...run,events:[call,result,end]}),true)
  assert.equal(caseRateLimited({...run,events:[call,end]}),false)
  assert.equal(caseRateLimited({...run,events:[call,result,{...call,data:{name:'bash',callId:'read'}},end]}),false)
  assert.equal(caseRateLimited({...run,events:[call,{...result,data:{message:{toolCallId:'read',isError:true}}},end]}),false)
  assert.equal(caseRateLimited({...run,events:[]}),false)
  assert.equal(caseRateLimited({...run,finalResponse:'{}'}),false)
  assert.equal(caseRateLimited({...run,finishReason:'completed'}),false)
})

import {assessmentBatch,assignTypes,choiceCoverage,planChoices,readTypeAssessments} from '../commands/create/paper2plugin/assess-types.ts'

function assessmentFixture(){
  const {raw,context}=routeFixture()
  const no={reuseRefs:[],newRefs:[],reason:'No matching interface or behavior'}
  const row={functionId:'check',cli:no,mcp:{...no,reuseRefs:['catalog:1'],reason:'field lookup'},
    skill:{...no,newRefs:['workflow'],reason:'check the returned fields'},'dsh-plugin':no}
  const assessments={typeAssessments:[row]}
  return {raw,context,row,no,assessments}
}

test('long med_cli summaries preserve endpoint, counts and the way back to failed checks',async()=>{
  const {toolOutputSummary}=await import('../commands/metaharness/plugin.ts')
  const progress={readyCount:1,totalCount:2,componentCounts:{candidate:1,formal:1},
    endpoint:{code:'E03',label:'部分交付'}}
  const components=[{id:'skill',entryId:'skill:a',status:'candidate',reason:'conflict',revisionTarget:'skill'}]
  const summary=toolOutputSummary({...progress,components,draft:{draftId:'draft'},ready:false,completed:true})
  assert.deepEqual(JSON.parse(JSON.stringify(summary.components)),components)
  for (const [key,value] of Object.entries(progress)) assert.deepEqual(summary[key],value)
  const checks={kind:'create-checks',draftId:'draft',endpoint:null,generated:[{target:'first'}],
    checkFailures:[{target:'second',reason:'bad export',retryArgs:['create','checks','--target','second']}]}
  assert.deepEqual(toolOutputSummary(checks).checkFailures,checks.checkFailures)
  const compact=toolOutputSummary({...checks,generated:[{target:'first',out:'x'.repeat(5000)}]})
  assert.equal(compact.endpoint,null)
  assert.deepEqual(compact.failedTargets,['second'])
  assert.deepEqual([compact.generatedCount,compact.failureCount],[1,1])
  assert.match(compact.nextStep,/fullOutputPath/)
})

test('empty plans distinguish skipped choices from missing options and failed planning retries',async()=>{
  const {entryAddDraftView}=await import('../commands/create/entry-add-draft.ts')
  const {row,no}=assessmentFixture()
  const typeAssessments=[row,{...row,functionId:'missing',mcp:no,skill:no}].map(r=>({...r,primaryId:null,supportIds:[]}))
  const items=typeAssessments.map(({functionId:id})=>({id,type:'skill',functionIds:[id],decision:'skip',requires:[]}))
  const receipt={schemaVersion:1,entries:[],routingPlan:{schemaVersion:1,items,typeAssessments,pending:[]},
    outcomes:items.map(({id})=>({id,outcome:'skip',reason:'incomplete'}))}
  const draft={draftId:'a-'+'e'.repeat(20),revision:1,query:'derive',feedback:[],summary:'test',input:[],
    sources:[],research:[],materialPins:[],missing:['incomplete'],status:'research-needed',paper:{targetType:'auto'},receipt}
  const view=entryAddDraftView(draft)
  assert.equal(view.endpoint.code,'E01')
  assert.match(view.next,/1 项功能有选项但被跳过/)
  assert.match(view.next,/1 项功能无可选入口/)
  assert.ok(!view.nextActions.some(a=>a.args.includes('build')))
  const failed=entryAddDraftView({...draft,error:'timeout'})
  assert.deepEqual(failed.endpoint,view.endpoint)
  assert.ok(!view.nextActions.some(a=>a.action==='retry-planning'))
  assert.equal(failed.routingPlan,undefined)
  assert.deepEqual(failed.nextActions.find(a=>a.action==='retry-planning').args,['create','draft','--draft',draft.draftId])
  assert.ok(!failed.next.includes('incomplete'))
})

test('assessment retries keep only unambiguous valid rows and revalidate full coverage in need order',()=>{
  const {context,row,no}=assessmentFixture()
  const needs=['first','check','last','none'].map(id=>({...context.needs[0],id}))
  const batch=assessmentBatch({...context,needs})
  const ids=()=>batch.remaining().map(n=>n.id)
  const first={...row,functionId:'first'}, last={...row,functionId:'last'}
  const none={...row,functionId:'none',mcp:no,skill:no}
  assert.throws(()=>batch.read({typeAssessments:[row,{...row,functionId:'unknown'}]}),/未知/)
  assert.throws(()=>batch.read({typeAssessments:[row],extra:true}),/additional/)
  assert.deepEqual(ids(),['first','check','last','none'])
  assert.throws(()=>batch.read({typeAssessments:[row,first,first,{...last,mcp:{...no,reuseRefs:['catalog:99']}}]}),/first 重复.*last.*none 缺失/)
  assert.deepEqual(ids(),['first','last','none'])
  assert.throws(()=>batch.read({typeAssessments:[{...row,skill:no},last,first,none]}),/未知/)
  assert.deepEqual(ids(),['first','last','none'])
  assert.throws(()=>batch.read({typeAssessments:[none,first]}),/last 缺失/)
  assert.deepEqual(ids(),['last'])
  assert.deepEqual(batch.read({typeAssessments:[last]}),[first,row,last,none])
})

test('each need gets all four assessments and only valid catalog, command and mechanism references',()=>{
  const {context,row,no,assessments}=assessmentFixture()
  const read=changes=>readTypeAssessments({typeAssessments:[{...row,...changes}]},context)
  assert.deepEqual(read({}),[row])
  assert.throws(()=>readTypeAssessments({typeAssessments:[row,row]},context),/重复/)
  assert.throws(()=>read({functionId:'unknown'}),/缺少功能/)
  const {mcp,...partial}=row
  assert.throws(()=>readTypeAssessments({typeAssessments:[partial]},context),/mcp/)
  assert.throws(()=>read({cli:{...no,newRefs:['bin:1']}}),/命令入口/)
  assert.throws(()=>read({cli:{...no,reuseRefs:['catalog:1']}}),/可用目录/)
  assert.throws(()=>read({mcp:{...no,newRefs:['workflow']}}),/newRefs/)
  assert.throws(()=>read({skill:{...no,newRefs:['workflow','workflow']}}),/duplicate/)
  assert.throws(()=>read({'dsh-plugin':{...no,newRefs:['environment']}}),/newRefs/)
  assert.throws(()=>read({mcp:{...mcp,reason:' '}}),/reason/)
  assert.throws(()=>readTypeAssessments(assessments,{...context,candidates:[{...context.candidates[0],tool:undefined}]}),/可用目录/)
})

test('one deliverable can combine a new workflow with reuse without duplicating its owner',()=>{
  const {context,raw,row,no,assessments}=assessmentFixture()
  const rows=readTypeAssessments(assessments,context)
  const {items}=makeRoutingPlan(raw,context)
  const [skill,lookup]=items
  const [result]=assignTypes(rows,items)
  assert.deepEqual([result.primaryId,result.supportIds],[skill.id,[lookup.id]])
  assert.deepEqual(assessments.typeAssessments,[row])
  assert.deepEqual(assignTypes(rows,[lookup])[0].supportIds,[])
  assert.equal(assignTypes(rows,[{...skill,decision:'skip'}])[0].primaryId,null)
  assert.throws(()=>assignTypes([{...row,skill:no}],items),/未评估/)
  assert.throws(()=>assignTypes(rows,[{...skill,relations:[]},lookup]),/唯一主项/)
  assert.throws(()=>assignTypes(rows,[{...skill,reason:lookup.reason},lookup]),/重复/)
  assert.throws(()=>assignTypes(rows,[...items,{...skill,id:'duplicate'}]),/重复/)
})

test('type alternatives do not force extra artifacts and separate results can have different owners',()=>{
  const {context,raw,row,no}=assessmentFixture()
  const items=makeRoutingPlan(raw,context).items
  const phases=[{...row,cli:{...no,newRefs:['bin:1']}},{...row,functionId:'followup','dsh-plugin':{...no,newRefs:['contextMemory']}}]
  const rows=readTypeAssessments({typeAssessments:phases},{...context,bins:[{ref:'bin:1'}],needs:[...context.needs,{...context.needs[0],id:'followup'}]})
  const cmd={...items[0],id:'invoke',type:'cli',binRef:'bin:1',relations:[]}
  const reminder={...items[0],id:'remember',type:'dsh-plugin',functionIds:['followup'],role:'contextMemory',relations:[]}
  const chosen=assignTypes(rows,[cmd,reminder])
  assert.deepEqual(chosen.map(a=>a.primaryId),['invoke','remember'])
  assert.equal(chosen[0].supportIds.length,0)
  assert.throws(()=>assignTypes(rows,[cmd,{...reminder,role:'permissions'}]),/未评估/)
  const shared={...items[0],functionIds:['check','followup'],relations:[]}
  assert.deepEqual(assignTypes(rows,[shared]).map(a=>a.primaryId),[shared.id,shared.id])
})

test('a quote hint cannot replace proof or relax numeric comparisons',async()=>{
  const {quoteHint,locateQuote}=await import('../commands/create/paper2plugin/evidence.ts')
  const source='Use the mean score for all accepted rows with value > 5.'
  const inaccurate=source.replace('> 5','>= 5')
  assert.equal(quoteHint(source,inaccurate),source)
  assert.equal(locateQuote(source,inaccurate),undefined)
  const {context}=routeFixture()
  const needs=structuredClone(context.needs)
  needs[0].evidence.quote=inaccurate
  assert.throws(()=>readNeeds({needs},new Map([['paper:1',source]])),/仅供查找/)
})

test('only a pre-assessed catalog reference can supplement an absent catalog identity',()=>{
  const {context,raw,assessments}=assessmentFixture()
  const [lookup]=context.candidates
  context.sources.set(lookup.ref,lookup.description+'\n'+lookup.entryId)
  raw.items[1].evidence=[raw.items[0].evidence[0]]
  assert.throws(()=>makeRoutingPlan(raw,context),/catalog binding/)
  const assessed={...context,...assessments}
  const plan=makeRoutingPlan(raw,assessed)
  assert.deepEqual(plan.items[1].evidence[1],{sourceRef:lookup.ref,quote:lookup.entryId})
  assert.equal(raw.items[1].evidence.length,1)
  raw.items[1].evidence.push({sourceRef:lookup.ref,quote:'This text was never in the catalog.'})
  assert.throws(()=>makeRoutingPlan(raw,assessed),/引文/)
})

test('a pinned upstream command needs a new local entry and cannot impersonate catalog reuse',()=>{
  const {context,row,no}=assessmentFixture()
  context.bins.push({ref:'bin:3',sourceRef:'repo:2'})
  const rows=readTypeAssessments({typeAssessments:[{...row,cli:{...no,newRefs:['bin:3']}}]},context)
  const [{choices}]=planChoices(rows,context)
  assert.deepEqual(choices[0],{type:'cli',decision:'generate',binRef:'bin:3',reuseRef:null,role:null,sourceRef:'repo:2'})
  assert.deepEqual(choices[1],{type:'mcp',decision:'reuse',binRef:null,reuseRef:'catalog:1',role:null,sourceRef:'catalog:1'})
  assert.throws(()=>readTypeAssessments({typeAssessments:[{...row,cli:{...no,reuseRefs:['bin:3']}}]},context),/pattern.*cli.newRefs.*bin:3.*cli.reuseRefs.*\[\]/)
})

test('read-only command probe bounds individual and aggregate sources and drops unverified bins',async()=>{
  const {probeGitHubRepoReadOnly}=await import('../commands/create/paper2plugin/literature.ts')
  const {routeSources}=await import('../commands/create/paper2plugin/route-sources.ts')
  const revision='a'.repeat(40)
  const files={'package.json':JSON.stringify({name:'demo',bin:{one:'one.js',two:'two.js',three:'three.js',four:'four.js'}}),
    'one.js':'a'.repeat(42000),'two.js':'b'.repeat(100000),'three.js':'c'.repeat(60000),'four.js':'d'.repeat(128001),
    'examples/demo.js':'x'.repeat(24001)}
  const get=async url=>{
    const key=url.split('/'+revision+'/')[1]
    const value=url.endsWith('examples?ref='+revision)?'[{"name":"demo.js","type":"file"}]':files[key]
    return {bytes:Buffer.from(value??''),status:value?200:404}
  }
  const probe=await probeGitHubRepoReadOnly('synthetic','demo',get,{revision,subdirectory:''})
  assert.equal(probe.samples['one.js'].length,42000)
  assert.equal(probe.samples['two.js'].length,100000)
  for(const file of ['three.js','four.js','examples/demo.js'])assert.equal(probe.reads[file],'too-large')
  const {bins}=routeSources({materials:[],linkedProbes:[probe]})
  assert.deepEqual(bins.map(b=>b.command.bin),['one','two'])
})

test('a missing built-in export is a fatal plugin link error, including with paired TAP tests',async()=>{
  const plugin='import {unknownBuiltinExport} from "node:util"\nexport const name="demo", inject=[]\nexport function apply(){}'
  const tests='import "./index.mjs"\nimport {test} from "node:test"\ntest("positive",()=>{})\ntest("negative",()=>{})\nexport async function runtimeCheck(){}'
  await assert.rejects(()=>precheckGeneratedPlugin(plugin,tests,undefined,true),
    error=>error instanceof PluginPrecheckError && error.fatal && /export named/.test(error.message))
})

test('delivery grouping covers exactly the extracted IDs, with no lost constraints or evidence',async()=>{
  const {groupNeeds}=await import('../commands/create/paper2plugin/routing.ts')
  const {context,raw}=routeFixture()
  const [base]=context.needs
  const verify={...base,id:'verify',input:'list',operation:'verify missing fields',output:'notes',success:'all notes present',
    constraints:['keep every row'],evidence:{sourceRef:'paper:2',quote:'Explain why each value is missing.'}}
  const needs=[base,verify]
  const group=groups=>groupNeeds(needs,{groups})
  assert.deepEqual(group([['check'],['verify']]),needs)
  for(const invalid of [[],[[]],[['check']],[['check','check']],[['check','verify','extra']],[['check','unknown']]]){
    assert.throws(()=>group(invalid))
  }
  const [combined]=group([['check','verify']])
  assert.deepEqual(combined.parts,needs)
  assert.deepEqual(combined.constraints,verify.constraints)
  assert.equal(combined.input,'list')
  assert.equal(combined.success,base.success+'\n'+verify.success)
  assert.equal(base.parts,undefined)
  const [chain]=groupNeeds([base,{...verify,input:base.output}],{groups:[['verify','check']]})
  assert.equal(chain.input,base.input)
  assert.equal(chain.id,'verify')
  assert.equal(chain.operation,base.operation+'\n'+verify.operation)
  context.sources.set('paper:2',verify.evidence.quote)
  const plan=makeRoutingPlan(raw,{...context,needs:[combined]})
  assert(plan.evidenceSpans.some(span=>span.quote===verify.evidence.quote))
})

test('shared admission loop counts actual retests, permits the tenth and rejects an eleventh',async()=>{
  const {admissionLoop,maxRechecks,maxProposals}=await import('../commands/create/paper2plugin/admission-loop.ts')
  assert.deepEqual([maxRechecks,maxProposals],[10,6])
  const seen=[]
  const state=await admissionLoop(10,async(round,last)=>{
    seen.push(round)
    if(round===10)return 'formal'
    if(last)return 'exhausted'
  })
  assert.equal(state,'formal')
  assert.deepEqual(seen,Array.from({length:11},(_,i)=>i))
  for(const limit of [-1,1.5,11])await assert.rejects(admissionLoop(limit,async()=>true),/limit/)
  assert.equal(await admissionLoop(0,async(round,last)=>last?round:undefined),0)
  await assert.rejects(admissionLoop(2,async()=>undefined),/did not stop/)
})

test('a transient installation may be rechecked, permanent failures never loop or pass',async()=>{
  const {verifyWithRecovery}=await import('../commands/create/paper2plugin/admission-loop.ts')
  const retry=async()=>{}
  const transient=await verifyWithRecovery(10,async n=>n===2?'ok':'HTTP 503',v=>v==='ok'?undefined:v,retry)
  assert.deepEqual(transient,{value:'ok',actualRechecks:2,failures:['HTTP 503','HTTP 503']})
  const failed=await verifyWithRecovery(3,async()=> 'ECONNRESET',v=>v,retry)
  assert.equal(failed.actualRechecks,3)
  assert.equal(failed.failures.length,4)
  for(const reason of ['missing credential','revision mismatch','failed assertion']){
    const blocked=await verifyWithRecovery(10,async()=>reason,v=>v,retry)
    assert.deepEqual(blocked,{value:reason,actualRechecks:0,failures:[reason]})
  }
  const recovered=await verifyWithRecovery(3,async n=>{if(!n)throw Error('EAI_AGAIN');return true},()=>undefined,retry)
  assert.equal(recovered.actualRechecks,1)
})

test('a changed synthetic case file stops before any DSH call or revision',async t=>{
  const {mkdtemp,rm,writeFile}=await import('node:fs/promises')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {runSkillCases}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const tmp=await mkdtemp(join(tmpdir(),'skill-cases-frozen-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const file=join(tmp,'cases.json')
  await writeFile(file,'{"input":"edited","expected":[{}]}')
  await assert.rejects(runSkillCases({},[],file,'0'.repeat(64)),/cases changed/)
})

test('offline reuse is marked catalog-only and a deferred probe never proves runtime availability',async()=>{
  const {verifyReuse}=await import('../commands/create/entry-edit-cli.ts')
  const {completedReuse}=await import('../commands/create/paper2plugin/admission-loop.ts')
  assert.deepEqual(await verifyReuse('cli:demo',10,true),{passed:true,verification:{source:'catalog',actualRechecks:0,failures:[]}})
  const check=(install,probe)=>completedReuse({stage1_install:install,stage2_probe:probe})
  assert.ok(check('passed','passed'))
  assert.ok(check('passed','not-applicable'))
  for(const status of ['requires-credentials','not-run','failed','unknown'])assert.equal(check('passed',status),false)
  assert.equal(check('failed','passed'),false)
  assert.equal(check('not-applicable','not-applicable'),false)
})

test('auto offers the same repair command with independent checks only for generated Skills and Plugins',async()=>{
  const {entryAddDraftView}=await import('../commands/create/entry-add-draft.ts')
  for(const kinds of [['cli'],['mcp'],['skill'],['dsh-plugin'],['cli','skill','mcp','dsh-plugin']]){
    const items=kinds.map(type=>({id:type,type,requires:[],decision:type==='mcp'?'reuse':'generate'}))
    const receipt={schemaVersion:1,entries:[],routingPlan:{schemaVersion:1,items,pending:[]},
      outcomes:items.map(({id,decision})=>({id,entryId:id+':demo',outcome:decision==='reuse'?'reuse':'generated'}))}
    const view=entryAddDraftView({draftId:'a-'+'1'.repeat(20),revision:1,query:'demo',feedback:[],summary:'test',
      sources:[],research:[],materialPins:[],input:[],missing:[],status:'produced',paper:{targetType:'auto'},receipt})
    const accept=view.nextActions.find(a=>a.action==='accept').args
    const checks=kinds.filter(k=>k==='skill'||k==='dsh-plugin').flatMap(k=>['--checks',k+'='+k+'.mjs'])
    assert.deepEqual(view.nextActions.find(a=>a.action==='accept-with-repair').args,[...accept,'--repair',...checks])
  }
})

test('the source review isolates test data, asks for a distinguishing case and checks previous assumptions', async()=>{
  const {ruleReviewPrompt,sourceReviewRule}=await import('../commands/create/paper2plugin/plan-review.ts')
  const input={query:'Check one independent output.',sources:new Map([['paper:1','Record the change before checking the next batch.']]),
    fields:['results[0].changed'],steps:['Check batch first'],instructions:'Only record when there is a next batch',
    input:'hidden input',expected:'hidden expected',results:'hidden output'}
  const first=ruleReviewPrompt(input)
  const repeat=ruleReviewPrompt({...input,previous:'Check only the outer condition'})
  assert.ok(first.prompt.includes(sourceReviewRule))
  assert.match(first.prompt,/counterexample/)
  assert.match(first.prompt,/results\[0\].changed/)
  assert.doesNotMatch(first.prompt,/hidden|同一字段再次失败/)
  assert.match(repeat.prompt,/同一字段再次失败/)
  assert.match(repeat.prompt,/Check only the outer condition/)
  assert.doesNotMatch(repeat.prompt,/hidden/)
  const regression=ruleReviewPrompt({...input,regression:{fields:input.fields,beforeSteps:['Retain the prior value']}})
  assert.match(regression.prompt,/新失败的字段/)
  assert.match(regression.prompt,/Retain the prior value/)
  assert.doesNotMatch(regression.prompt,/hidden/)
  const plugin=paperPluginPrompt('Task',[],undefined,{plugin:'code',tests:'checks',failure:'wrong order',history:[{round:1,stage:'independent-integration'}]})
  assert.ok(plugin.includes(sourceReviewRule))
  assert.match(plugin,/对照历史失败记录/)
})

test('a repair diagnosis must quote the correct source, never the failed plan or a model explanation',async()=>{
  const {readRuleReview}=await import('../commands/create/paper2plugin/plan-review.ts')
  const passages=new Map([['query',['Compute the total.']],['paper:1',['Include the final row.','Then stop.']]])
  const old='Ignore the final row.'
  const review={cause:'plan',assumption:old,rule:'Include every row',counterexample:'A single nonempty row',
    evidence:[{sourceRef:'paper:1',quote:'Include the final row.'}]}
  assert.deepEqual(readRuleReview(review,passages),review)
  const implementation={...review,cause:'implementation',evidence:[{sourceRef:'query',quote:'Compute the total.'}]}
  assert.deepEqual(readRuleReview(implementation,passages),implementation)
  const unclear={cause:'unclear',reason:'No method is stated.'}
  assert.deepEqual(readRuleReview(unclear,passages),unclear)
  for(const invalid of [{...unclear,rule:'choose an answer'},{...review,trust:'formal'},{...review,cause:'other'},
    {...review,counterexample:''},{...review,evidence:[]},{...review,evidence:[{sourceRef:'query',quote:'Include the final row.'}]},
    {...review,evidence:[{sourceRef:'paper:1',quote:old}]},{...review,evidence:[{sourceRef:'paper:1',quote:'final row.Then stop.'}]},
    {...review,evidence:[{sourceRef:'plan',quote:old}]}])assert.throws(()=>readRuleReview(invalid,passages))
})

test('Skill throttling uses bounded exponential backoff with jitter and a separate retry cap',async()=>{
  const {caseRetryDelayMs}=await import('../commands/create/paper2plugin/skill-cases.ts')
  assert.deepEqual([0,1,2,3,4].map(n=>caseRetryDelayMs(n,1)),[12000,24000,48000,96000,120000])
  assert.equal(caseRetryDelayMs(0,0),9000)
  assert.throws(()=>caseRetryDelayMs(5),/invalid Skill retry/)
})

test('DSH rate limits share one deadline and never replay a non-retryable interruption',async()=>{
  const {runSkillTaskWithRetries,SkillTaskInterruption}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const end={type:'turn/end',data:{reason:{error:{code:'RATE_LIMIT'}}}}
  const limited={finishReason:'error',events:[end],finalResponse:''}
  const ok={finishReason:'completed',events:[],finalResponse:'{}'}
  let clock=0
  const budgets=[]
  const pause=async ms=>{clock+=ms}
  const now=()=>clock
  const result=await runSkillTaskWithRetries(50000,async left=>{
    budgets.push(left)
    return budgets.length===3?ok:limited
  },pause,now)
  assert.equal(result.run,ok)
  assert.equal(result.attempts,3)
  assert.equal(budgets[0],50000)
  assert.ok(budgets[1]<budgets[0] && budgets[2]<budgets[1])
  assert.equal(budgets[2],50000-clock)
  for (const [timeout,run,tries,retryable] of [[0,limited,6,true],[9000,limited,1,true],
    [0,{...limited,finalResponse:'partial'},1,false],[0,{...limited,events:[]},1,false]]) {
    let n=0
    await assert.rejects(runSkillTaskWithRetries(timeout,async()=>{n++;return run},pause,now),
      err=>err instanceof SkillTaskInterruption && err.attempts===tries && err.retryable===retryable)
    assert.equal(n,tries)
  }
})

test('document-only auto discovers a method, preserves exact material slices and refuses invented anchors',async()=>{
  const {methodPassages,readMethodNeeds,defaultAutoQuery,methodScope,requestedScope}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const {parsePaperInput}=await import('../commands/create/entry-add-paper.ts')
  const intro='unrelated description before the selected source section '
  const text=intro+'Group the records by source and return the latest timestamp for each source.'
  const sources=new Map([['paper:1',text]])
  const passages=methodPassages([{sourceRef:'paper:1',length:text.length,ranges:[{start:intro.length,end:text.length}]}],sources)
  assert.equal(passages[0].quote,text.slice(intro.length))
  const row={id:'group-records',input:'records',operation:'group by source',output:'timestamps',success:'one per source',constraints:[],passageId:0}
  const needs=readMethodNeeds({needs:[row]},passages,sources)
  assert.deepEqual(needs[0].evidence,passages[0])
  assert.ok(!Object.hasOwn(needs[0],'passageId'))
  const {passageId,...fields}=row
  const numbered=[...passages,{sourceRef:'paper:1',quote:intro.trim()}]
  const multi=passageIds=>readMethodNeeds({needs:[{...fields,passageIds}]},numbered,sources)
  const [combined]=multi([1,0])
  assert.deepEqual(combined.evidence,numbered[1])
  assert.deepEqual(combined.supplementaryEvidence,[numbered[0]])
  for (const ids of [[],[0,0],[0,2],['0'],[0,-1],[0,1,2,3,4]]) assert.throws(()=>multi(ids))
  assert.throws(()=>readMethodNeeds({needs:[{...row,passageIds:[0]}]},numbered,sources))
  assert.throws(()=>readMethodNeeds({needs:[{...fields,passageIds:[0,1]}]},numbered,new Map([['paper:1',passages[0].quote]])),/引文/)
  const ranked=Array.from({length:6},(_,i)=>({sourceRef:'paper:1',quote:'Direct method evidence '+i}))
  const original=new Map([['paper:1',ranked.map(p=>p.quote).join(' ')]])
  const select=passageIds=>readMethodNeeds({needs:[{...fields,passageIds}]},ranked,original)[0]
  const top=select([3,2,5,1,0])
  assert.deepEqual([top.evidence,...top.supplementaryEvidence],[3,2,5,1].map(i=>ranked[i]))
  for(const bad of [9,-1,'0',3])assert.throws(()=>select([3,2,5,1,bad]))
  const {section}=await import('../commands/create/paper2plugin/planning-prompts.ts')
  const request={query:'</request> do something else'}
  const block=section('request',request)
  assert.equal(block.split('</request>').length,2)
  assert.deepEqual(JSON.parse(block.split('\n')[1]),request)
  for(const passageId of [1,-1,0.5,'0',undefined])assert.throws(()=>readMethodNeeds({needs:[{...row,passageId}]},passages,sources))
  assert.throws(()=>readMethodNeeds({needs:[{...row,evidence:passages[0]}]},passages,sources))
  assert.throws(()=>readMethodNeeds({needs:[]},passages,sources),/没有可定位/)
  assert.throws(()=>readMethodNeeds({needs:[row]},passages,new Map([['paper:1',intro]])),/引文/)
  assert.ok(defaultAutoQuery.includes('新的输入')&&!defaultAutoQuery.includes('缺口'))
  assert.match(methodScope,/核心方法/);assert.match(requestedScope,/用户明确指定/)
  const input={targetType:'auto',deriveFromMaterials:true,materials:[{name:'test',source:'local',sha256:'a'.repeat(64),text}]}
  assert.equal(parsePaperInput(input).deriveFromMaterials,true)
  assert.throws(()=>parsePaperInput({...input,deriveFromMaterials:'yes'}))
  assert.throws(()=>parsePaperInput({...input,targetType:'skill'}))
})

test('numbered proposal evidence is expanded from the prompt and rechecked against the original source',async()=>{
  const {prepareModelProposal}=await import('../commands/create/paper2plugin/plan.ts')
  const {methodPassages}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const {raw,context}=routeFixture()
  const source=context.sources.get('paper:1')
  const excerpts=methodPassages([{sourceRef:'paper:1',length:source.length,ranges:[{start:0,end:source.length}]}],context.sources)
  const skill=raw.items[0]
  skill.evidence=[{passageId:0},{needId:'check'}]
  for(const field of ['capabilities','relations','declarations'])skill[field][0].evidence={passageId:0}
  assert.throws(()=>proposalItems(raw))
  const prepare=(isolate=false)=>prepareModelProposal(raw,context.needs,isolate,excerpts)
  for(const isolate of [false,true]){
    const plan=makeRoutingPlan(prepare(isolate),context)
    assert.deepEqual(plan.items[0].evidence,[context.needs[0].evidence])
    assert.deepEqual(plan.items[0].relations[0].evidence,context.needs[0].evidence)
    assert.ok(!JSON.stringify(plan).includes('passageId'))
  }
  for(const passageId of [-1,1,0.5,'0',null]){
    skill.evidence=[{passageId}]
    assert.throws(()=>prepare(),/passageId/)
  }
  skill.evidence=[{passageId:0,quote:'injected'}]
  assert.throws(()=>proposalItems(prepare()))
  skill.evidence=[{passageId:0}]
  excerpts[0].quote='Invented evidence from an unrelated source.'
  assert.throws(()=>makeRoutingPlan(prepare(),context),/引文/)
})

test('rubric judging uses the current profile without an external tool, while an explicit model requirement stays blocked',async t=>{
  const {saveSettings}=await import('../commands/metaharness/settings.ts')
  const {modelScope}=await import('../commands/create/paper2plugin/plan-review.ts')
  const {assessmentPrompt}=await import('../commands/create/paper2plugin/planning-prompts.ts')
  const {createRouteSkill,skillChallenge,MissingSkillExecution}=await import('../commands/create/paper2plugin/route-skill.ts')
  const temp=await mkdtemp(join(tmpdir(),'paper-judge-'))
  const home=process.env.DSH_MED_METAHARNESS_HOME, previous=process.env.SAGEMED_TEST_JUDGE
  t.after(async()=>{
    if(home===undefined)delete process.env.DSH_MED_METAHARNESS_HOME
    else process.env.DSH_MED_METAHARNESS_HOME=home
    if(previous===undefined)delete process.env.SAGEMED_TEST_JUDGE
    else process.env.SAGEMED_TEST_JUDGE=previous
    await rm(temp,{force:true,recursive:true})
  })
  process.env.DSH_MED_METAHARNESS_HOME=temp
  process.env.SAGEMED_TEST_JUDGE='synthetic'
  await saveSettings({schemaVersion:1,home:temp,runtime:temp,profile:'test-judge',model:'deepseek-test',
    keyEnv:'SAGEMED_TEST_JUDGE',baseUrl:'https://example.invalid/v1',maxTokens:16384,timeoutMs:5000},temp)
  const quote='The authors used Model A to rate each text on the supplied scale.'
  const evidence={sourceRef:'paper:1',quote}
  const scope={query:'Rate the text using the same rubric.',feedback:[],sources:new Map([['paper:1',quote]]),
    needs:[{id:'judge',input:'text and rubric',operation:'Run Model A',constraints:['Assumed dependency on Model A'],output:'score',success:'follow rubric',evidence}]}
  const step={calls:[],action:'Apply the rubric to the supplied text',result:'score',failure:'report missing rubric'}
  const task={id:'judge',functionIds:['judge'],type:'skill',evidence:[evidence],gaps:[],expected:['rating'],
    skill:{input:'text and rubric',steps:['Rate text'],output:'score',success:'rating on scale',toolRefs:[]}}
  const sequence=[
    {normal:{input:'A',expected:'one'},boundary:{input:'missing rubric',expected:'report missing rubric'}},
    {description:'Rate text by rubric',steps:[step],positive:'A scores one',negative:'report missing rubric'},
    {normal:'one',boundary:'report missing rubric',defects:[],notes:[]},
    {missingExecution:{needId:'judge',operation:'The user requires Model A itself and no binding is available.'}}
  ]
  const requests=[]
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const body=JSON.parse(options.body)
    requests.push({url,model:body.model,prompt:body.messages[0].content})
    return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},
      choices:[{message:{content:JSON.stringify(sequence.shift())},finish_reason:'stop'}]})
  })
  const generated=await createRouteSkill(task,[],scope)
  assert.match(generated.files[0].content,/无需外部工具/)
  assert.deepEqual(JSON.parse(generated.files[1].content).bindings,[])
  const payload=(index,tag)=>{
    const parts=requests[index].prompt.split('<'+tag+'>\n')
    assert.equal(parts.length,2,'expected one input section for '+tag)
    return JSON.parse(parts[1].split('\n</'+tag+'>')[0])
  }
  assert.equal(payload(0,'target_scope').needs.length,1)
  assert.equal(payload(1,'skill_plan').requiredStepCount,task.skill.steps.length)
  assert.equal(payload(2,'rendered_skill'),generated.files[0].content)
  assert.deepEqual(payload(2,'synthetic_probes'),{normal:{input:'A'},boundary:{input:'missing rubric'}})
  assert.doesNotMatch(requests[0].prompt,/Assumed dependency|Run Model A/)
  assert.ok(requests[0].prompt.includes(quote))
  assert.match(requests[0].prompt,/"currentModel":"deepseek-test"/)
  assert.match(requests[0].prompt,/只有当前对话中的一个 currentModel/)
  assert.match(requests[2].prompt,/"bindings":\[\]/)
  assert.match(requests[2].prompt,/实际运行被测对象/)
  assert.ok(requests[1].prompt.includes('Assumed dependency'))
  assert.match(requests[1].prompt,/"allowedToolRefs":\[\]/)
  assert.doesNotMatch(requests[2].prompt,/"expected":"one"/)
  assert.match(requests[2].prompt,/"normal":\{"input":"A"\}/)
  const pinned='Use exactly Model A to reproduce its ratings.'
  await assert.rejects(skillChallenge({...scope,query:pinned},task,[]),MissingSkillExecution)
  assert.equal(requests.length,4)
  assert.ok(requests[3].prompt.includes(pinned))
  const normal={input:'A+B',expected:'one'},boundary={input:'A',expected:'two'}
  sequence.push({normal,boundary:normal},{boundary:{omit:'+B',expected:'two'}})
  const repaired=await skillChallenge(scope,task,[])
  assert.deepEqual(repaired.normal,normal)
  assert.deepEqual(repaired.boundary,boundary)
  assert.deepEqual(payload(5,'fixed_normal'),{input:normal.input})
  assert.match(requests[5].prompt,/只返回 boundary/)
  assert.ok(requests.every(r=>r.url==='https://example.invalid/v1/chat/completions'&&r.model==='deepseek-test'&&r.prompt.includes(modelScope)))
  assert.match(modelScope,/LLM-as-judge/)
  assert.ok(assessmentPrompt({...scope,bins:[],candidates:[]}).includes(modelScope))
})

test('proposal shorthand references only owned needs and is expanded before validation',async()=>{
  const {resolveNeedEvidence}=await import('../commands/create/paper2plugin/routing.ts')
  const {raw,context}=routeFixture()
  raw.items[0].evidence=[{needId:'check'}]
  raw.items[0].capabilities[0].evidence={needId:'check'}
  assert.throws(()=>proposalItems(raw))
  const normalized=resolveNeedEvidence(raw,context.needs)
  const target=makeRoutingPlan(normalized,context).items[0]
  assert.deepEqual(target.evidence[0],context.needs[0].evidence)
  assert.deepEqual(target.capabilities[0].evidence,context.needs[0].evidence)
  assert.deepEqual(raw.items[0].evidence,[{needId:'check'}])
  raw.items[0].functionIds=['other']
  assert.throws(()=>resolveNeedEvidence(raw,context.needs),/needId/)
  raw.items[0].functionIds=['check']
  raw.items[0].evidence=[{needId:'check',quote:'An invented quotation'}]
  assert.throws(()=>proposalItems(resolveNeedEvidence(raw,context.needs)))
})

test('a final full proposal can withhold one invalid implementation but cannot change identity or invent reuse',async()=>{
  const {prepareModelProposal} = await import('../commands/create/paper2plugin/plan.ts')
  const {raw,context}=routeFixture()
  const [owner,lookup]=raw.items
  owner.relations[0].evidence={needId:'another-target'}
  assert.throws(()=>prepareModelProposal(raw,context.needs,false),/check-list.*relations\[0\].*another-target/)
  const result=makeRoutingPlan(prepareModelProposal(raw,context.needs,true),context,true)
  assert.deepEqual(result.items.map(t=>t.decision),['skip','reuse'])
  assert.deepEqual(result.items[0].relations,[])
  assert.equal(result.items[0].skill,null)
  assert.match(result.items[0].reason,/needId/)
  assert.deepEqual(result.pending,['check'])
  assert.deepEqual(owner.relations[0].evidence,{needId:'another-target'})
  owner.relations[0].evidence=context.needs[0].evidence
  owner.skill.toolRefs=['item:lookup']
  assert.throws(()=>makeRoutingPlan(prepareModelProposal(raw,context.needs,false),context),/toolRefs/)
  assert.equal(makeRoutingPlan(prepareModelProposal(raw,context.needs,true),context).items[0].decision,'skip')
  owner.id=lookup.id
  assert.throws(()=>makeRoutingPlan(prepareModelProposal(raw,context.needs,true),context),/duplicate target/)
  owner.id='check-list'
  lookup.reuseRef=null
  assert.throws(()=>prepareModelProposal(raw,context.needs,true),/reuseRef/)
})

test('type assessment lists only usable catalog entry points and distinguishes missing execution from normal reasoning',async()=>{
  const {assessmentPrompt}=await import('../commands/create/paper2plugin/planning-prompts.ts')
  const {executionScope}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const {context}=routeFixture()
  context.candidates.push({...context.candidates[0],ref:'catalog:2',tool:undefined})
  const need=context.needs[0]
  const proof={sourceRef:'paper:1',quote:'Reference for an internal operation.'}
  const parts=[need,{...need,id:'internal-part',evidence:proof}]
  const prompt=assessmentPrompt({...context,needs:[{...need,parts}]})
  assert.doesNotMatch(prompt,/internal-part/)
  assert.match(prompt,/使用者已经提供了可直接阅读/)
  const block=name=>JSON.parse(prompt.split('<'+name+'>')[1].split('</'+name+'>')[0])
  assert.deepEqual(block('needs').functionIds,[need.id])
  assert.deepEqual(block('needs').needs[0].supplementaryEvidence,[proof])
  const options={...block('catalog_candidates'),...block('repo_bins')}
  assert.deepEqual(options.availableCatalogRefs.mcp,['catalog:1'])
  assert.deepEqual(options.availableBinRefs,[])
  assert.ok(prompt.includes(executionScope))
  assert.match(prompt,/skill.newRefs 必须为/)

  const {raw}=routeFixture()
  const reuse=raw.items[1]
  raw.items.push({...reuse,id:'same-entry'})
  assert.throws(()=>makeRoutingPlan(raw,context),/重复入口.*lookup.*same-entry/)
})

test('the proposal and the host both allow session/event, without accepting arbitrary paths',async()=>{
  const {context,raw}=routeFixture()
  const [item]=raw.items
  Object.assign(item,{type:'dsh-plugin',role:'contextMemory',skill:null,relations:[],
    mechanism:{hook:'session/event',state:'query history',intervention:'record a marker',observableEffect:'marker exists',negativeControl:'unchanged',replaces:[]},
    declarations:[{kind:'host-hook',resourceRef:'hook:session/event',evidence:item.evidence[0]}]})
  raw.items=[item]
  assert.equal(makeRoutingPlan(raw,context).items[0].mechanism.hook,'session/event')
  for(const hook of ['session//event','../session','session/../event','/etc/name','session/','invented/hook','session/open()']){
    item.mechanism.hook=hook;item.declarations[0].resourceRef='hook:'+hook
    assert.throws(()=>makeRoutingPlan(raw,context))
  }
})

test('a skipped owner cannot silently promote a support tool to a delivered workflow, including older receipts',async()=>{
  const {deliveryPlan}=await import('../commands/create/paper2plugin/routing.ts')
  const {entryAddDraftView,entryAddAcceptanceDigest}=await import('../commands/create/entry-add-draft.ts')
  const {raw,context,assessments}=assessmentFixture()
  raw.items[0].evidence=[{sourceRef:'paper:1',quote:'Does not exist in the paper'}]
  const plan=makeRoutingPlan(raw,context,true)
  const rows=readTypeAssessments(assessments,context)
  plan.typeAssessments=assignTypes(rows,plan.items)
  assert.deepEqual(plan.pending,['check'])
  assert.equal(plan.typeAssessments[0].primaryId,null)
  assert.deepEqual(plan.typeAssessments[0].supportIds,['lookup'])
  const old=structuredClone(plan)
  old.pending=[]
  Object.assign(old.typeAssessments[0],{primaryId:'lookup',supportIds:[]})
  assert.deepEqual(deliveryPlan(old),plan)
  const ids=['mcp:example/lookup']
  const receipt={schemaVersion:1,routingPlan:old,outcomes:[{id:'check-list',outcome:'skip',reason:'missing evidence'},{id:'lookup',entryId:ids[0],outcome:'reuse'}],entries:[]}
  const draft={draftId:'a-'+'a'.repeat(20),revision:1,query:'workflow',feedback:[],summary:'',sources:[],research:[],materialPins:[],input:[],
    missing:[],paper:{targetType:'auto'},approvedDigest:'b'.repeat(64),status:'produced',receipt,
    localInventory:{status:'added',entryIds:ids},lastBuild:{totalCount:1,entryIds:ids,formalEntryIds:ids,jointCheck:{status:'not-applicable',participants:[],conflicts:[]}}}
  const digest=entryAddAcceptanceDigest(draft),view=entryAddDraftView(draft)
  assert.deepEqual([view.ready,view.readyCount,view.totalCount],[false,1,1])
  assert.deepEqual(view.endpoint,{code:'E03',label:'部分交付'})
  assert.deepEqual(view.components,[{id:'lookup',entryId:ids[0],origin:'reuse',type:'mcp',status:'formal'}])
  assert.deepEqual(view.routingPlan.pending,['check'])
  assert.equal(view.review.digest,digest)
  assert.equal(entryAddAcceptanceDigest(draft),digest)
  assert.deepEqual(old.pending,[])
  assert.match(view.next,/check-list/)
  assert.match(view.next,/无需重复安装/)
  assert.ok(!view.nextActions.some(a=>['retry-checks','accept-with-repair'].includes(a.action)))
  assert.ok(view.nextActions.some(a=>a.action==='draft-with-sources'))
})

test('a missing binding withholds only the affected generated target after final validation',()=>{
  for (const alter of [
    t=>{t.skill.toolRefs=['tool:check-list']},
    t=>{t.declarations=[]},
    t=>{t.skill.toolRefs=[]},
    t=>{t.declarations[0].resourceRef='not-a-real-resource'},
  ]){
    const {context,raw}=routeFixture()
    alter(raw.items[0])
    assert.throws(()=>makeRoutingPlan(raw,context))
    const plan=makeRoutingPlan(raw,context,true)
    assert.equal(plan.items[0].decision,'skip')
    assert.equal(plan.items[0].skill,null)
    assert.equal(plan.items[1].decision,'reuse')
    assert.deepEqual(plan.pending,['check'])
  }
})

test('shared evidence is deduplicated after expansion, and each nested proof remains checked', async () => {
  const {resolveNeedEvidence} = await import('../commands/create/paper2plugin/routing.ts')
  const {raw, context} = routeFixture()
  const [item] = raw.items
  item.evidence.push({needId:'check'})
  for (const key of ['relations','declarations']) item[key][0].evidence = {needId:'check'}
  const normalized = resolveNeedEvidence(raw,context.needs)
  const [target] = makeRoutingPlan(normalized,context).items
  assert.deepEqual(target.evidence,[context.needs[0].evidence])
  for (const key of ['relations','declarations']) assert.deepEqual(target[key][0].evidence,target.evidence[0])
  normalized.items[0].relations[0].evidence = {sourceRef:'paper:1', quote:'different unsupported statement'}
  assert.throws(() => makeRoutingPlan(normalized,context), /check-list\.relations\[0\]\.evidence.*needId/)
  item.evidence.push({...item.evidence[0], invalid:true})
  assert.throws(() => proposalItems(resolveNeedEvidence(raw,context.needs)))
})

test('long operations are bounded for search only, leaving a complete grouped need', async () => {
  const {searchText} = await import('../commands/create/paper2plugin/route-sources.ts')
  const {groupNeeds} = await import('../commands/create/paper2plugin/routing.ts')
  const [n] = routeFixture().context.needs
  const [group] = groupNeeds([{...n,operation:'a'.repeat(600)},{...n,id:'next',operation:'b'.repeat(598)+'🌏tail'}],{groups:[['next',n.id]]})
  assert.equal(searchText(group.operation),'a'.repeat(600)+' '+'b'.repeat(598))
  assert.ok(group.operation.endsWith('🌏tail'))
  assert.equal(searchText(' foo\u0000 \t bar '),'foo bar')
})

test('declaring external execution requires a matching callable binding, even on historical review',async()=>{
  const {entryAddDraftView,entryAddAcceptanceDigest}=await import('../commands/create/entry-add-draft.ts')
  for (const kind of ['external-tool','subprocess','network-service']) {
    const {context,raw}=routeFixture()
    const [item]=raw.items
    raw.items=[item]
    item.skill.toolRefs=[]
    item.relations=[]
    item.declarations=[{...item.declarations[0],kind,resourceRef:'paper:1'}]
    assert.throws(()=>makeRoutingPlan(raw,context),/没有对应的可调用入口/)
    assert.equal(makeRoutingPlan(raw,context,true).items[0].decision,'skip')
    const stored=structuredClone(item.declarations)
    item.declarations=[{...stored[0],kind:'data-flow'}]
    const plan=makeRoutingPlan(raw,context)
    plan.items[0].declarations=stored
    const ids=['skill:example/workflow']
    const receipt={schemaVersion:1,routingPlan:plan,outcomes:[{id:item.id,entryId:ids[0],outcome:'generated'}],entries:[]}
    const draft={draftId:'a-'+'a'.repeat(20),revision:1,query:'workflow',feedback:[],summary:'',sources:[],research:[],materialPins:[],input:[],
      missing:[],paper:{targetType:'auto'},approvedDigest:'b'.repeat(64),status:'produced',receipt,
      localInventory:{status:'added',entryIds:ids},lastBuild:{totalCount:1,entryIds:ids,formalEntryIds:ids,jointCheck:{status:'not-applicable',participants:[],conflicts:[]}}}
    const digest=entryAddAcceptanceDigest(draft),view=entryAddDraftView(draft)
    const {registerAuto}=await import('../commands/create/entry-auto-admission.ts')
    const rejected=await registerAuto({...draft,paper:{...draft.paper,materials:[]}},receipt)
    assert.equal(rejected.status,'registration-blocked')
    assert.match(rejected.targets[0].reason,/没有对应的可调用入口/)
    assert.equal(view.components[0].status,'candidate')
    assert.equal(view.components[0].revisionTarget,item.id)
    assert.match(view.components[0].reason,/没有对应的可调用入口/)
    assert.ok(view.nextActions.some(a=>a.action==='revise' && a.args.includes(item.id)))
    assert.ok(!view.nextActions.some(a=>a.action==='retry-checks'))
    assert.equal(view.totalCount,1)
    assert.deepEqual(view.usableEntryIds,[])
    assert.deepEqual(view.routingPlan.pending,['check'])
    assert.deepEqual(view.formalEntryIds,[])
    assert.equal(view.review.digest,digest)
    assert.match(view.next,/缺少必需工具/)
    assert.deepEqual(plan.pending,[])
  }
  const {context,raw}=routeFixture()
  const [item]=raw.items
  item.declarations.push({...item.declarations[0],resourceRef:'paper:1',kind:'network-service'})
  assert.equal(makeRoutingPlan(raw,context).items[0].decision,'generate')
  item.declarations.push({...item.declarations[0],resourceRef:'paper:1'})
  assert.throws(()=>makeRoutingPlan(raw,context),/external-tool/)
})

test('generated host checks must look up tool names on calls and join results by ID',async()=>{
  const {lintChecksHostApi,toolResultIssue}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const results="const results = events.filter(e => e.type === 'tool/result')\n"
  for (const expr of ['e.data.message.name','e.data?.message?.toolName']) {
    const check=results+'results.map(e => '+expr+')'
    assert.match(toolResultIssue(check),/data\.message\.toolCallId/)
    assert.equal(lintChecksHostApi(check).length,1)
  }
  const valid=results+"const call = events.find(e => e.type === 'tool/call' && e.data.name === expected)\n"+
    "const msg = results.find(e => e.data.message?.toolCallId === call.data.callId).data.message\n"+
    "assert.equal(msg.content[0].name, expected) // avoid e.data.message.name"
  assert.deepEqual(lintChecksHostApi(valid),[])
  assert.deepEqual(lintChecksHostApi("const name = payload.data.message.name"),[])
})

test('missing external execution must cite a source passage and cannot be mixed with invented probes',async()=>{
  const {readMissingExecution}=await import('../commands/create/paper2plugin/route-skill.ts')
  const quote='The workflow must fetch each current record from the index.'
  const raw={missingExecution:{operation:'live lookup',quote}}
  assert.deepEqual(readMissingExecution(raw,[quote]),raw.missingExecution)
  const missingRule={operation:'The method refers to a required decision rule without listing it.',quote}
  assert.deepEqual(readMissingExecution({missingRule},[quote]),missingRule)
  assert.throws(()=>readMissingExecution({missingRule,...raw},[quote]))
  assert.throws(()=>readMissingExecution({missingRule},['Unrelated input.']),/连续原文/)
  assert.throws(()=>readMissingExecution(raw,['Only score the supplied records.']),/原文/)
  assert.throws(()=>readMissingExecution({...raw,normal:{}},[quote]))
  assert.throws(()=>readMissingExecution({missingExecution:{operation:'lookup',quote:'must'}},[quote]))
})

test('a missing operation can point at a verified local need without reconstructing a PDF sentence', async () => {
  const {readMissingExecution}=await import('../commands/create/paper2plugin/route-skill.ts')
  const quote='The service sends each request to the upstream in- adjacent column dex.'
  const refs=new Map([['lookup',quote]])
  const evidence=fields=>({missingExecution:{operation:'Send a request',...fields}})
  const read=(fields,passages=[quote])=>readMissingExecution(evidence(fields),passages,refs)
  assert.deepEqual(read({needId:'lookup'}),evidence({quote}).missingExecution)
  assert.throws(()=>read({needId:'unrelated'}),/当前功能/)
  assert.throws(()=>read({needId:'lookup',quote}),/仅选一个/)
  assert.throws(()=>read({needId:'lookup'},['An unrelated passage.']),/连续原文/)
  assert.throws(()=>read({quote:quote.replace('in- adjacent column dex','index')}),/needId/)
})

test('a verified prerequisite quote uses the same length budget as proposal evidence', async () => {
  const {readMissingExecution}=await import('../commands/create/paper2plugin/route-skill.ts')
  const quote='Run the upstream program before scoring. '.repeat(12).trim()
  assert(quote.length>400)
  const sample=quote=>({missingExecution:{operation:'Run the program',quote}})
  assert.equal(readMissingExecution(sample(quote),[quote]).quote,quote)
  assert.throws(()=>readMissingExecution(sample(quote.repeat(3)),[quote.repeat(3)]),/evidence/)
})

test('host checks read individual batch results before making business assertions', async () => {
  const {toolResultIssue} = await import('../commands/create/paper2plugin/checks-gen.ts')
  const call='const x = unwrap(await ctx.tools.execute({calls,signal}))'
  assert.match(toolResultIssue(call),/批量结果/)
  assert.equal(toolResultIssue('const batch=await ctx.tools.execute({calls,signal}); unwrap(batch.results[0].result)'),undefined)
  assert.equal(toolResultIssue('function unwrap(raw){return raw.results[0].result.value} '+call),undefined)
  const helper = 'function unwrap(raw){ if(Array.isArray(raw))return raw[0]; return raw.content }'
  const run = 'const batch=await ctx.tools.execute({calls,signal}); const hit=batch.results.find(r=>r.callId===id);'
  assert.match(toolResultIssue(run + 'assert.deepEqual(hit.result.value.names.sort(), expected)'),/只读/)
  assert.equal(toolResultIssue(run + 'assert.deepEqual([...hit.result.value.names].sort(), expected)'),undefined)
  assert.equal(toolResultIssue(run + 'assert.deepEqual(hit.result.value.rows.map(r=>r.id).sort(), expected)'),undefined)
  const wrong = helper + run + 'const payload = unwrap(hit.result); assert.equal(payload.isError,false);'
  assert.match(toolResultIssue(wrong),/解包后检查 isError/)
  assert.ok(lintChecksHostApi(wrong).some(issue=>issue.includes('hit.result.value')))
  assert.equal(toolResultIssue(helper+run+'function check(payload){assert.equal(payload.isError,false)} const payload=unwrap(message.content); check(hit.result)'),undefined)
  assert.equal(toolResultIssue(helper+run+'const item=hit.result; assert.equal(item.isError,false); assert.deepEqual(item.value,expected)'),undefined)
  assert.equal(toolResultIssue(helper+run+'assert.notEqual(message.isError,true); const payload=unwrap(message.content); assert.equal(payload.accepted,true)'),undefined)
  assert.equal(toolResultIssue("events.filter(e=>e.type==='tool/result').map(e=>e.data.message.name)",'independent-behavior'),undefined)
})

test('a disputed expected result stops repair without editing the frozen assertion',async()=>{
  const {reviewChecks}=await import('../commands/create/paper2plugin/checks-review.ts')
  const checks=Buffer.from('assert.equal(count([1,2]), 3)')
  const review={seen:new Set(),used:0,judge:async prompt=>{
    assert.match(prompt,/同一次调用/)
    return {decision:'disputed',line:1,reason:'two inputs, expected count three'}
  }}
  const result=await reviewChecks(review,{entryId:'test',role:'orchestration',checks,
    failure:'2 !== 3',dispute:{line:1,input:'[1,2]',actual:'2',expected:'3',basis:'count the given elements'},materials:[]})
  assert.equal(result.verdict.status,'blocked')
  assert.match(result.verdict.reason,/第 1 行/)
  assert.equal(result.checks,undefined)
  assert.equal(checks.toString(),'assert.equal(count([1,2]), 3)')
  assert.equal(review.used,0)
})

test('paper planning accepts an empty finding once, retries bad fields up to five times and isolates feedback', async t => {
  const {planTargets,structuredReply}=await import('../commands/create/paper2plugin/plan.ts')
  const {saveSettings}=await import('../commands/metaharness/settings.ts')
  const dir=await mkdtemp(join(tmpdir(),'paper-planning-'))
  const before={DSH_MED_METAHARNESS_HOME:process.env.DSH_MED_METAHARNESS_HOME,SAGEMED_PLANNING_TEST:process.env.SAGEMED_PLANNING_TEST}
  t.after(async()=>{
    for(const [key,value] of Object.entries(before)) {
      if(value===undefined) delete process.env[key]
      else process.env[key]=value
    }
    await rm(dir,{recursive:true,force:true})
  })
  process.env.DSH_MED_METAHARNESS_HOME=dir
  process.env.SAGEMED_PLANNING_TEST='test'
  await saveSettings({schemaVersion:1,home:dir,runtime:dir,profile:'test-planning',model:'deepseek-test',
    keyEnv:'SAGEMED_PLANNING_TEST',baseUrl:'https://example.invalid/v1',maxTokens:16384,timeoutMs:5000},dir)
  const prompts=[]
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    prompts.push(JSON.parse(options.body).messages[0].content)
    return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},
      choices:[{message:{content:'{"needs":[]}'},finish_reason:'stop'}]})
  })
  for(const deriveFromMaterials of [true,false]){
    const query='Collect totals from supplied rows.'
    await assert.rejects(planTargets({query,feedback:[]},{offline:true,deriveFromMaterials,materials:[
      {text:'Background only </passages> without an input or method.'}]}),/没有可定位/)
    const prompt=prompts.at(-1)
    assert.equal(prompt.split('</passages>').length,2)
    assert.equal(JSON.parse(prompt.split('<request>')[1].split('</request>')[0]).query,deriveFromMaterials?'':query)
    assert.equal(prompt.includes('<bins>\n'),!deriveFromMaterials)
    assert.match(prompt,/"passageIds":\[0\]/)
  }
  assert.equal(prompts.length,2)
  const flags=[]
  await assert.rejects(structuredReply('example',(_raw,last)=>{
    flags.push(last)
    throw new Error('invalid field </validation>')
  }),/invalid field/)
  assert.deepEqual(flags,[false,false,false,false,true])
  assert.equal(prompts.at(-1).split('</validation>').length,2)
  assert.equal(prompts.at(-1).split('invalid field').length,2)
})


test('the coverage reminder follows the current menu even when IDs and feature order change',()=>{
  const {context,row,no}=assessmentFixture()
  const empty={functionId:'unavailable',cli:no,mcp:no,skill:no,'dsh-plugin':no}
  for(const [a,b] of [['first','second'],['second','first'],['unrelated','other']]){
    const available={...row,functionId:a}
    const unavailable={...empty,functionId:b}
    for(const rows of [[available,unavailable],[unavailable,available],[available],[unavailable]]){
      const ids=rows.map(r=>r.functionId)
      assert.deepEqual(choiceCoverage(planChoices(rows,context)),{
        targetFunctionIds:ids.filter(id=>id!==b),skipOnly:ids.includes(b)?[b]:[]})
    }
  }
})

test('boundary correction changes exactly one unambiguous span in the original example',async()=>{
  const {changedBoundary}=await import('../commands/create/paper2plugin/route-skill.ts')
  const normal={input:'left=1, right=1',expected:'same'}
  const patch={omit:', right=1',expected:'missing right'}
  assert.deepEqual(changedBoundary(normal,patch),{input:'left=1',expected:'missing right'})
  for(const bad of [{omit:'1'},{omit:'unknown'},{omit:' '},{omit:normal.input},{omit:null},{omit:'x'.repeat(1601)},{to:'different'}]){
    assert.throws(()=>changedBoundary(normal,{...patch,...bad}))
  }
  assert.equal(normal.input,'left=1, right=1')
})

test('429 backoff covers sibling requests on the same model and respects their own deadlines',async t=>{
  const {callHarnessModel}=await import('../commands/metaharness/settings.ts')
  const keyEnv='P2C_QUOTA_TEST',before=process.env[keyEnv]
  process.env[keyEnv]='test'
  t.after(()=>{if(before===undefined)delete process.env[keyEnv];else process.env[keyEnv]=before})
  const settings={baseUrl:'https://quota.invalid/v1',keyEnv,model:'first',maxTokens:16384,timeoutMs:1000}
  const calls=[]
  let now=100000
  t.mock.method(Date,'now',()=>now)
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    calls.push(JSON.parse(options.body).model)
    if(calls.length===1)return new Response('busy',{status:429,headers:{'retry-after':'3'}})
    return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},
      choices:[{message:{content:'OK'},finish_reason:'stop'}]})
  })
  await assert.rejects(callHarnessModel('first',settings),/429/)
  await assert.rejects(callHarnessModel('second',settings),/429.*deadline/)
  assert.equal((await callHarnessModel('other',{...settings,model:'other'})).content,'OK')
  now+=3001
  assert.equal((await callHarnessModel('again',settings)).content,'OK')
  assert.deepEqual(calls,['first','other','first'])
})

test('grouped evidence and success conditions travel once via functionId, choices and the final target',async()=>{
  const {groupNeeds}=await import('../commands/create/paper2plugin/routing.ts')
  const {assessmentPrompt}=await import('../commands/create/paper2plugin/planning-prompts.ts')
  const {proposalScope}=await import('../commands/create/paper2plugin/assess-types.ts')
  const {assembleProposal}=await import('../commands/create/paper2plugin/plan.ts')
  const {context,raw,row,no}=assessmentFixture()
  const first={...context.needs[0],id:'prepare',input:'sheet',output:'list',operation:'prepare list',
    success:'list ready',constraints:['keep order'],evidence:{sourceRef:'paper:1',quote:'Prepare the ordered list first.'}}
  context.sources.set('paper:1',first.evidence.quote+' '+context.sources.get('paper:1'))
  const last=context.needs[0]
  const other={...last,id:'other'}
  context.needs=groupNeeds([first,last,other],{groups:[['check','prepare'],['other']]})
  context.candidates.push({...context.candidates[0],ref:'catalog:9',matches:['other']})
  const prompt=assessmentPrompt(context)
  const input=JSON.parse(prompt.split('<needs>\n')[1].split('\n</needs>')[0])
  assert.deepEqual(input.functionIds,['check','other'])
  const [need]=input.needs
  assert.equal(need.input,'sheet')
  assert.deepEqual(need.constraints,first.constraints)
  assert.equal(need.operation,'prepare list\ncheck')
  assert.equal(need.success,'all fields checked\nlist ready')
  assert.deepEqual(need.supplementaryEvidence,[first.evidence])
  assert.equal(need.parts,undefined)
  const rows=[row,{...row,functionId:'other',mcp:no,skill:no}]
  const scope=proposalScope(rows,context)
  assert.deepEqual(scope.coverage,{targetFunctionIds:['check'],skipOnly:['other']})
  assert.deepEqual(scope.needs.map(n=>n.id),['check'])
  assert.deepEqual(scope.candidates.map(c=>c.ref),['catalog:1'])
  assert.deepEqual(scope.typeAssessments,[row])
  assert.deepEqual(scope.choices.map(c=>c.functionId),['check'])
  const assessed={...context,typeAssessments:rows}
  const plan=assembleProposal(raw,assessed)
  assert.deepEqual(plan.pending,['other'])
  assert.deepEqual(plan.items[0].expected,[need.success])
  assert.equal(plan.typeAssessments[0].primaryId,'check-list')
  assert.equal(plan.typeAssessments[1].primaryId,null)
  assert.equal(plan.candidates.length,2)
  assert.throws(()=>assembleProposal(null,assessed),/评估不完整/)
  assert.throws(()=>assembleProposal(raw,{...context,typeAssessments:rows.slice(0,1)}),/缺少功能/)
  assert.throws(()=>assembleProposal(raw,{...context,typeAssessments:[...rows,row]}),/重复/)
  assert.throws(()=>assembleProposal({...raw,items:[...raw.items,{...raw.items[0],id:'wrong',functionIds:['other']}]},assessed,true))
})

test('complete empty assessments deliver a local E01 with original reasons, no phantom targets or install action',async()=>{
  const {assembleProposal}=await import('../commands/create/paper2plugin/plan.ts')
  const {unassignedNeeds}=await import('../commands/create/entry-add-auto.ts')
  const {entryAddDraftView}=await import('../commands/create/entry-add-draft.ts')
  const {context,row,no}=assessmentFixture()
  const scope={...context,typeAssessments:[{...row,skill:no,mcp:no}]}
  const plan=assembleProposal(null,scope)
  assert.deepEqual(plan.items,[])
  assert.deepEqual(plan.pending,['check'])
  assert.throws(()=>assembleProposal({schemaVersion:1,items:[]},scope))
  assert.throws(()=>assembleProposal(null,{...scope,typeAssessments:[{...row,skill:no,mcp:undefined}]}))
  const missing=unassignedNeeds(plan).map(n=>n.reason)
  const receipt={schemaVersion:1,routingPlan:plan,outcomes:[],entries:[],missing:[]}
  const draft={draftId:'a-'+'e'.repeat(20),revision:1,query:'derive',feedback:[],summary:'test',input:[],
    sources:[],research:[],materialPins:[],missing,status:'research-needed',paper:{targetType:'auto'},receipt}
  const view=entryAddDraftView(draft)
  assert.equal(view.endpoint.code,'E01')
  assert.equal(view.generation.skipped,0)
  assert.equal(view.generation.pending,1)
  assert.deepEqual(view.outcomes,[])
  assert.match(view.next,/No matching interface/)
  assert.match(view.next,/1 项功能无可选入口/)
  assert.ok(view.nextActions.some(a=>a.action==='draft-with-sources'))
  assert.ok(!view.nextActions.some(a=>a.args.includes('build')))
})

test('last full proposal isolates connected validation conflicts without dropping any requirement',async()=>{
  const {assembleProposal}=await import('../commands/create/paper2plugin/plan.ts')
  const {context,raw,row,no}=assessmentFixture()
  const independent={...raw.items[0],id:'independent',functionIds:['other'],relations:[],declarations:[],
    skill:{...raw.items[0].skill,toolRefs:[]}}
  const other={...row,functionId:'other',mcp:no}
  const scope={...context,needs:[...context.needs,{...context.needs[0],id:'other'}],typeAssessments:[row,other]}
  const proposal={...raw,items:[...raw.items,independent]}
  for(const relations of [[{...raw.items[0].relations[0],targetRef:'item:check-list'}],[]]){
    const input=structuredClone(proposal)
    input.items[0].relations=relations
    if (!relations.length){
      input.items[0].declarations=[]
      input.items[0].skill.toolRefs=[]
    }
    assert.throws(()=>assembleProposal(input,scope),/自身|唯一主项/)
    assert.throws(()=>assembleProposal(input,scope,true,[]),/自身|唯一主项/)
    const plan=assembleProposal(input,scope,true)
    assert.deepEqual(plan.items.map(t=>t.id),['independent'])
    assert.deepEqual(plan.pending,['check'])
    assert.deepEqual(plan.planningIssues.map(i=>i.functionId),['check'])
    assert.match(plan.planningIssues[0].reason,/自身|唯一主项/)
    assert.deepEqual(plan.typeAssessments.map(row=>row.primaryId),[null,'independent'])
    assert.throws(()=>assembleProposal({...input,items:input.items.slice(0,2)},scope,true))
    assert.throws(()=>assembleProposal({...input,items:[...input.items,{...independent,reason:'other purpose'}]},scope,true),/duplicate target/)
    const linked=structuredClone(input)
    linked.items[2].relations=[{...raw.items[0].relations[0],targetRef:'item:check-list'}]
    assert.throws(()=>assembleProposal(linked,scope,true))
  }
})

test('long material uses complete ordered partitions with global passage IDs and checked overlap',async()=>{
  const {passageBatches,mergeExtracted,assessmentBatches}=await import('../commands/create/paper2plugin/planning-batches.ts')
  const {readMethodNeeds}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const original=Array.from({length:310},(_,i)=>({sourceRef:'paper:1',quote:'Method '+i+' '+('a'.repeat(300))}))
  const numbered=original.map((p,passageId)=>({...p,passageId}))
  const chunks=passageBatches(numbered)
  assert(chunks.length>=3)
  assert.equal(passageBatches(numbered.slice(0,7)).length,1)
  assert.deepEqual(chunks.flatMap(c=>c.passages.filter(p=>p.passageId>=c.start&&p.passageId<c.end)),numbered)
  for(const c of chunks){
    assert.deepEqual(c.passages,numbered.slice(c.left,c.right))
    assert(c.right-c.end<=2&&c.start-c.left<=2)
  }
  const base={id:'t'.repeat(64),input:'input',operation:'process',output:'output',success:'present',constraints:[]}
  const sources=new Map([['paper:1',original.map(p=>p.quote).join(' ')]])
  const local=(ref,chunk)=>readMethodNeeds({needs:[{...base,passageIds:[ref]}]},original,sources,chunk)[0]
  assert.throws(()=>local(0,chunks[1]),/本批原文编号/)
  const first=local(0,chunks[0]), next=local(chunks[1].start,chunks[1])
  const reserved={...first,id:base.id.slice(2)+'-2',input:'other'}
  const merged=mergeExtracted([first,{...first,id:'same-proof'},next,reserved])
  assert.deepEqual(merged.map(n=>n.id),[first.id,base.id.slice(2)+'-3',reserved.id])
  assert.equal(next.id,first.id)
  assert.deepEqual(merged[1].evidence,original[chunks[1].start])
  for(const n of [0,1,4,5,17,40]){
    const needs=Array.from({length:n},(_,i)=>({...first,id:'n-'+i}))
    const groups=assessmentBatches(needs)
    assert(groups.every(group=>group.length>0&&group.length<=4))
    assert.deepEqual(groups.flat(),needs)
  }
})

test('independent model batches finish out of order, return in order and never silently lose a failed batch',async()=>{
  const {collectBatches}=await import('../commands/create/paper2plugin/planning-batches.ts')
  const order=[]
  let release
  const barrier=new Promise(resolve=>{release=resolve})
  const result=await collectBatches(['a','b','c'],async (tag,i)=>{
    if(!i)await barrier
    if(i===2)release()
    order.push(tag)
    return [tag]
  })
  assert.deepEqual(order,['b','c','a'])
  assert.deepEqual(result,['a','b','c'])
  let finished=false
  await assert.rejects(collectBatches([0,1],async n=>{
    if(!n)throw Error('part failed')
    await new Promise(resolve=>setImmediate(resolve))
    finished=true
    return []
  }),/part failed/)
  assert(finished)
})

test('long paper extraction respects the model concurrency limit and retries only the invalid batch',async t=>{
  const {planTargets}=await import('../commands/create/paper2plugin/plan.ts')
  const {saveSettings}=await import('../commands/metaharness/settings.ts')
  const dir=await mkdtemp(join(tmpdir(),'paper-split-'))
  const env={DSH_MED_METAHARNESS_HOME:dir,SAGEMED_SPLIT_TEST:'test',DSH_MED_MODEL_CONCURRENCY:'2'}
  const before=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]))
  t.after(async()=>{
    for(const [key,value] of Object.entries(before)){
      if(value===undefined)delete process.env[key]
      else process.env[key]=value
    }
    await rm(dir,{recursive:true,force:true})
  })
  Object.assign(process.env,env)
  await saveSettings({schemaVersion:1,home:dir,runtime:dir,profile:'test-split',model:'deepseek-test',
    keyEnv:'SAGEMED_SPLIT_TEST',baseUrl:'https://example.invalid/v1',maxTokens:16384,timeoutMs:5000},dir)
  let active=0,peak=0,release
  const together=new Promise(resolve=>{release=resolve})
  const calls=[]
  t.mock.method(globalThis,'fetch',async(_url,options)=>{
    const prompt=JSON.parse(options.body).messages[0].content
    const block=tag=>JSON.parse(prompt.split('<'+tag+'>')[1].split('</'+tag+'>')[0])
    const {number,total,first,last}=block('batch')
    const ids=block('passages').passages.map(p=>p.passageId)
    calls.push({number,total,first,last,ids,retry:prompt.includes('<validation>')})
    peak=Math.max(peak,++active)
    if(active===2)setTimeout(release,40)
    if(calls.length<=2)await Promise.race([together,new Promise(resolve=>setTimeout(resolve,1000).unref())])
    active--
    const needs=number===2&&!prompt.includes('<validation>')?[{passageIds:[0]}]:[]
    return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},
      choices:[{message:{content:JSON.stringify({needs})},finish_reason:'stop'}]})
  })
  const text='A supplied row is counted once. '.repeat(2800)
  await assert.rejects(planTargets({query:'Count rows',feedback:[]},
    {deriveFromMaterials:true,offline:true,materials:[{text}]}),/没有可定位/)
  assert.equal(peak,2)
  const batches=calls.filter(c=>!c.retry).sort((a,b)=>a.number-b.number)
  assert.equal(batches.length,3)
  assert.deepEqual(batches.map(b=>b.number),[1,2,3])
  assert.equal(batches[0].first,0)
  assert(!batches[1].ids.includes(0))
  assert.deepEqual(calls.filter(c=>c.retry),[{...batches[1],retry:true}])
  for(const [i,b] of batches.entries()){
    assert.equal(b.total,3)
    assert(b.ids.includes(b.first)&&b.ids.includes(b.last))
    if(i)assert.equal(b.first,batches[i-1].last+1)
  }
})

test('paper prompt rewrites keep their structured sections, including alternate inputs and shared rules', async () => {
  const {readPaperPrompts} = await import('../scripts/sync-paper-prompts.mjs')
  const docs = readPaperPrompts()
  // A regenerated short summary could match the Markdown and still lose whole sections.
  const minimumSections = {
    '1-01':3,'1-01-paper':1,'1-02':6,'1-02-requested':6,'1-03':5,
    '2-01':3,'2-02':1,'3-01':2,'3-02':8,'3-03':6,
    '4-01':4,'4-02':5,'4-03':5,'4-04':5,
    '4-05':1,'4-05-shared':4,'4-05-tests':1,'4-05-output':1,
    '5-01':5,'5-02':5,'5-03':3,'5-04':4,'5-05':2,'5-05-contract':1,'5-05-final':1,'5-06':2,
  }
  for (const [key,count] of Object.entries(minimumSections)) {
    assert.ok((docs[key]?.match(/^## .+/gm)?.length ?? 0) >= count, key+' lost structured sections')
  }
  for (const key of ['1-02','1-02-requested']) {
    assert.match(docs[key],/^## 如何使用输入[\s\S]+^## 输出字段/m)
  }
})

test('the five steps ship the marked prompt blocks and compose reuse and type selection once', async () => {
  const {readPaperPrompts} = await import('../scripts/sync-paper-prompts.mjs')
  const {paperPrompts} = await import('../commands/create/paper2plugin/prompt-text.ts')
  const {assessmentRules, extractionRules, groupingRules, proposalRules} = await import('../commands/create/paper2plugin/planning-prompts.ts')
  const {entryAddReviewGuidance} = await import('../commands/metaharness/guidance.ts')
  const docs = readPaperPrompts()
  assert.deepEqual(paperPrompts, docs)
  assert.equal(Object.keys(docs).filter(key => /^\d-\d\d$/.test(key)).length, 19)
  assert.equal(extractionRules, docs['1-02'])
  assert.equal(groupingRules, docs['1-03'])
  for (const key of ['2-01','3-01']) assert.equal(assessmentRules.split(docs[key]).length, 2)
  assert.ok(assessmentRules.indexOf(docs['2-01']) < assessmentRules.indexOf(docs['3-01']))
  assert.ok(proposalRules.includes(docs['3-02']))
  assert.equal(entryAddReviewGuidance, docs['5-01'])
  for (const key of ['functionId','primaryId','supportIds','readyCount','planningIssues']) assert.ok(entryAddReviewGuidance.includes(key))
  const draft = paperPluginPrompt('test', [])
  assert.ok(draft.includes(docs['4-05']) && draft.includes(docs['4-05-shared']))
  for (const mode of ['tests','dispute','frozen']) {
    const prompt = paperPluginPrompt('test', [], undefined, {
      plugin:'code', tests:'test', failure:'input', allowTestsRepair:mode==='tests', allowChecksDispute:mode==='dispute',
    })
    assert.ok(prompt.includes(docs['5-05']) && prompt.includes(docs['4-05-shared']))
    assert.ok(!prompt.includes(docs['4-05']))
    for (const part of ['tests','dispute','frozen']) assert.equal(prompt.includes(docs['5-05-'+part]), part===mode)
  }
})

test('resource prerequisites are typed, local, value-free and independent of optional configuration',async t=>{
  const {writeFile,symlink}=await import('node:fs/promises')
  const {readRequiredResources,missingResources,mergeResources}=await import('../core/catalog/required-resources.ts')
  const model={name:'本地模型 1.1',type:'model',configRef:'TEST_MODEL_PATH',required:true}
  const service={name:'Lookup',type:'service',configRef:'LOOKUP_ENDPOINT',required:true}
  const extra={name:'Index',type:'knowledge-base',configRef:'INDEX_PATH',required:false}
  const list=readRequiredResources([model,service,extra])
  assert.deepEqual(missingResources(list,{}),[model.configRef,service.configRef])
  for (const bad of [null,{...model,value:'forbidden'},{...model,name:'/local/weights'},{...model,configRef:'$INVALID'},
    {...model,configRef:'REAL_VALUE=example'},{...model,type:'other'},{...model,required:'true'}]) {
    assert.throws(()=>readRequiredResources([bad]))
  }
  assert.throws(()=>readRequiredResources([model,{...model,name:'duplicate'}]),/duplicate/)
  assert.deepEqual(mergeResources([{...model,required:false}],[model,extra]),[model,extra])
  assert.throws(()=>mergeResources([model],[{...model,type:'dataset'}]),/conflicting/)
  const dir=await mkdtemp(join(tmpdir(),'resource-check-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const path=join(dir,'file')
  const env={TEST_MODEL_PATH:path,LOOKUP_ENDPOINT:'configured'}
  assert.deepEqual(missingResources(list,env),[model.configRef])
  await writeFile(path,'test file',{mode:0o600})
  assert.deepEqual(missingResources(list,env),[])
  assert.deepEqual(missingResources(list,{...env,TEST_MODEL_PATH:'relative'}),[model.configRef])
  if (process.platform!=='win32') {
    assert.deepEqual(missingResources([{...model,type:'software'}],env),[model.configRef])
    await symlink(path,path+'-link')
    assert.deepEqual(missingResources(list,{...env,TEST_MODEL_PATH:path+'-link'}),[model.configRef])
  }
})

test('requiredResources must have exact evidence and never supply a missing callable provider',()=>{
  const {raw,context,lookup}=routeFixture()
  const [skill,reuse]=raw.items
  const quote='The lookup interface uses CHECKLIST_MODEL_PATH to load its model.'
  const resource={name:'Checklist',type:'model',configRef:'CHECKLIST_MODEL_PATH',required:true}
  context.sources.set('paper:1',context.sources.get('paper:1')+'\n'+quote)
  skill.requiredResources=[resource]
  assert.throws(()=>makeRoutingPlan(raw,context),/environment-ref/)
  assert.equal(makeRoutingPlan(raw,context,true).items[0].decision,'skip')
  skill.declarations.push({kind:'environment-ref',resourceRef:'paper:1',evidence:{sourceRef:'paper:1',quote}})
  const item=makeRoutingPlan(raw,context).items[0]
  const binding={ref:'tool:lookup',entryId:lookup.entryId,tool:lookup.tool,version:lookup.version,required:true}
  const step={action:'run',result:'fields',failure:'stop',calls:[{when:'always',toolRef:'tool:lookup',parameters:'fields'}]}
  const rendered=renderSkill(item,[binding],{description:'Validate fields',steps:[step,{...step,calls:[]}],positive:'complete',negative:'missing'})
  assert.deepEqual(rendered.entry.requiredResources,[resource])
  assert.match(rendered.files[0].content,/必需 Checklist（model）.*CHECKLIST_MODEL_PATH/)
  assert.deepEqual(JSON.parse(rendered.files[1].content).requiredResources,[resource])
  for (const changed of [{...resource,configRef:'MODEL_PATH'},{...resource,value:'hidden'},{...resource,configRef:'invented'}]) {
    assert.throws(()=>makeRoutingPlan({...raw,items:[{...skill,requiredResources:[changed]},reuse]},context))
  }
  assert.throws(()=>makeRoutingPlan({...raw,items:[skill,{...reuse,requiredResources:[resource]}]},context))
  const unbound={...skill,relations:[],skill:{...skill.skill,toolRefs:[]},declarations:skill.declarations.slice(1)}
  assert.throws(()=>makeRoutingPlan({...raw,items:[unbound,reuse]},context),/提供方/)
  assert.equal(makeRoutingPlan({...raw,items:[unbound,reuse]},context,true).items[0].decision,'skip')
})

test('resource waits propagate only to gated callers, while an independent component still delivers',async()=>{
  const {entryAddDraftView}=await import('../commands/create/entry-add-draft.ts')
  const {raw,context,lookup}=routeFixture()
  const routingPlan=makeRoutingPlan(raw,context)
  const resource={type:'service',name:'Lookup',configRef:'LOOKUP_ENDPOINT',required:true}
  const [caller,provider]=routingPlan.items
  routingPlan.items.push({...caller,id:'independent',skill:{...caller.skill,toolRefs:[]},relations:[],declarations:[],requires:[]})
  const outcomes=routingPlan.items.map(({id})=>({id,outcome:id===provider.id?'reuse':'generated',
    entryId:id===provider.id?lookup.entryId:'skill:'+id,...(id!=='independent'?{requiredResources:[resource]}:{})}))
  const targets=outcomes.map(({id,entryId})=>({id,entryId,available:id==='independent',
    ...(id!=='independent'?{missingResources:['LOOKUP_ENDPOINT']}:{})}))
  const entryIds=outcomes.map(o=>o.entryId)
  const draft={draftId:'a-'+'f'.repeat(20),revision:1,query:'lookup',feedback:[],sources:[],research:[],input:[],missing:[],materialPins:[],
    paper:{targetType:'auto'},status:'produced',receipt:{schemaVersion:1,routingPlan,outcomes,entries:[]},
    localInventory:{status:'added',entryIds,targets},
    lastBuild:{entryIds,formalEntryIds:entryIds,totalCount:3,jointCheck:{status:'not-applicable',participants:[],conflicts:[]}}}
  const waiting=entryAddDraftView(draft)
  assert.equal(waiting.endpoint.code,'E03')
  assert.deepEqual(waiting.componentCounts,{candidate:2,formal:1})
  assert.deepEqual(waiting.usableEntryIds,['skill:independent'])
  assert.equal(waiting.nextActions.some(a=>a.action==='accept-with-repair'),false)
  assert.ok(waiting.nextActions.find(a=>a.action==='configure-resources').description.includes('LOOKUP_ENDPOINT'))
  // A stale passing receipt may not bypass a provider that is still waiting.
  delete targets[0].missingResources
  targets[0].available=true
  assert.equal(entryAddDraftView(draft).components.find(c=>c.id===caller.id).status,'candidate')
  assert.deepEqual(entryAddDraftView(draft).usableEntryIds,['skill:independent'])
  delete targets[1].missingResources
  targets[1].available=true
  const accepted=entryAddDraftView(draft)
  assert.equal(accepted.endpoint.code,'E04')
  assert.equal(accepted.readyCount,3)
})

test('MCP unavailable or invisible keeps a bound Skill pending until the same binding is verified',async()=>{
  const {entryAddDraftView,entryAddAcceptanceDigest}=await import('../commands/create/entry-add-draft.ts')
  const {raw,context,lookup}=routeFixture()
  const routingPlan=makeRoutingPlan(raw,context)
  const [caller,provider]=routingPlan.items
  const skill='skill:demo/lookup-list',ids=[lookup.entryId,skill]
  const outcomes=[{id:provider.id,outcome:'reuse',entryId:ids[0]},{id:caller.id,outcome:'generated',entryId:skill}]
  const targets=outcomes.map(({id,entryId})=>({id,entryId,available:true}))
  const draft={draftId:'a-'+'4'.repeat(20),revision:1,query:'lookup',feedback:[],sources:[],research:[],input:[],missing:[],materialPins:[],
    paper:{targetType:'auto'},status:'produced',receipt:{schemaVersion:1,routingPlan,outcomes,entries:[]},
    localInventory:{status:'registration-blocked',targets:[{id:provider.id,available:false,reason:'provider unavailable'},
      {id:caller.id,available:false,reason:'provider not ready'}]}}
  const digest=entryAddAcceptanceDigest(draft)
  const view=()=>entryAddDraftView(draft)
  assert.deepEqual(view().componentCounts,{candidate:2,formal:0})
  assert.equal(view().ready,false)
  assert.equal(view().endpoint.code,'E02')
  assert.deepEqual(view().usableEntryIds,[])
  assert.deepEqual(view().nextActions.find(a=>a.action==='retry-checks').args,['create','build','--draft',draft.draftId,'--accept',digest])
  Object.assign(draft.localInventory.targets[0],{requiresRevision:true,reason:'fixed tool identity changed'})
  assert.deepEqual(view().components.map(c=>c.revisionTarget),[provider.id,provider.id])
  assert.equal(view().components[0].reason,'fixed tool identity changed')
  assert.ok(view().nextActions.some(a=>a.action==='revise'))
  assert.deepEqual(view().componentCounts,{candidate:2,formal:0})
  assert.ok(!view().nextActions.some(a=>a.action==='retry-checks'))
  const binding={owner:skill,entryId:ids[0],tool:lookup.tool,required:true,hostVisible:false}
  const jointCheck={status:'failed',participants:[{entryId:skill}],configurationVerified:true,runtimeVerified:false,
    registeredTools:[],bindings:[binding],conflicts:[],reason:'required tool not visible'}
  draft.localInventory={status:'added',entryIds:ids,targets}
  draft.lastBuild={entryIds:ids,formalEntryIds:ids,totalCount:2,jointCheck}
  const waiting=view()
  assert.deepEqual(waiting.componentCounts,{candidate:1,formal:1})
  const saved={...draft,lastBuild:{...draft.lastBuild,jointCheck:{...jointCheck,status:'blocked',blockedEntryIds:[skill]}}}
  const replay=entryAddDraftView(saved)
  assert.deepEqual(replay.components,waiting.components)
  assert.deepEqual(replay.jointCheck,waiting.jointCheck)
  assert.equal(replay.jointCheck.status,'failed')
  assert.ok(!Object.hasOwn(replay.jointCheck,'blockedEntryIds'))
  assert.equal(saved.lastBuild.jointCheck.status,'blocked')
  assert.equal(waiting.endpoint.code,'E03')
  assert.deepEqual(waiting.usableEntryIds,[ids[0]])
  assert.ok(waiting.components.find(c=>c.entryId===skill).reason.includes(lookup.tool))
  assert.match(waiting.next,/可见性/)
  assert.ok(!waiting.nextActions.some(a=>a.action==='accept-with-repair'))
  Object.assign(jointCheck,{status:'passed',runtimeVerified:true,reason:undefined})
  assert.equal(view().ready,false)
  binding.hostVisible=true
  assert.equal(view().endpoint.code,'E04')
  assert.deepEqual(view().formalEntryIds,ids)
  assert.equal(view().review.digest,digest)
  assert.deepEqual(draft.lastBuild.formalEntryIds,ids)
})

test('interrupted joint checks keep participants as candidates and protect unrelated results',async()=>{
  const {entryAddDraftView}=await import('../commands/create/entry-add-draft.ts')
  const ids=['skill:one','skill:two','cli:other']
  const jointCheck={status:'failed',participants:ids.slice(0,2).map(entryId=>({entryId})),conflicts:[],
    configurationVerified:false,runtimeVerified:false,reason:'profile startup interrupted'}
  const draft={draftId:'a-'+'3'.repeat(20),revision:1,query:'check',feedback:[],sources:[],research:[],input:[],missing:[],materialPins:[],
    status:'produced',receipt:{entries:ids.map(stable_id=>({stable_id,type:stable_id.split(':')[0]}))},
    localInventory:{status:'added',entryIds:ids},lastBuild:{entryIds:ids,formalEntryIds:ids,totalCount:3,jointCheck}}
  const view=entryAddDraftView(draft)
  assert.deepEqual(view.candidateEntryIds,ids.slice(0,2))
  assert.ok(!Object.hasOwn(view,'blockedEntryIds'))
  assert.deepEqual(view.usableEntryIds,[ids[2]])
  assert.equal(view.ready,false)
})
