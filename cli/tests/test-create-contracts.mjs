import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {fileURLToPath, pathToFileURL} from 'node:url'
import {gzipSync} from 'node:zlib'
import {parseUnambiguousJson} from '../commands/metaharness/manifest.ts'
import {definitionsUsedAsArray,toolResultIssue} from '../commands/create/paper2plugin/tool-contract.ts'
import {extractJsonObject, lintGeneratedPluginHostContract, normalizeLimitations, paperPluginPrompt, PluginPrecheckError, precheckGeneratedPlugin, retryableModelFailure, trimMaterialForPrompt, validateGeneratedPluginImports} from '../commands/create/paper2plugin/index.ts'
import {combineRoleChecksBuffers, lintChecksHostApi} from '../commands/create/paper2plugin/checks-gen.ts'
import {parseDocumentAnalysis, mechanismRoutingPlan} from '../commands/create/entry-add-mechanisms.ts'
import {captureOpenPaper, captureWebOrRepoSource, extractArticle, isPublicHttpsUrl} from '../commands/create/paper2plugin/literature.ts'
import {decompressIfGz} from '../core/shared/data-file.ts'

test('missing independent checks name the same verification command as the installation workflow',async()=>{
  const {missingIndependentCheckReason}=await import('../commands/create/user-entry-independent-check.ts')
  const id='dsh-plugin:user/added/'+'a'.repeat(24)
  const hint=missingIndependentCheckReason(id)
  assert.ok(hint.includes('sagemed-cli install verify '+id+' --checks FILE'))
  assert.match(hint,/runtimeCheck and integrationCheck/)
})

test('joint startup budgets the host and one MCP startup window regardless of tool count',async()=>{
  const {jointRuntimeTimeoutMs}=await import('../commands/create/paper2plugin/joint.ts')
  const {stdioMcpProbeTimeoutMs}=await import('../core/installer/runtime/mcp.ts')
  const local=jointRuntimeTimeoutMs()
  assert.equal(local,60000)
  assert.equal(jointRuntimeTimeoutMs({ids:new Set()}),local)
  const mcp=jointRuntimeTimeoutMs({ids:new Set(['mcp:example/tool'])})
  assert.equal(mcp,local+stdioMcpProbeTimeoutMs)
  assert.equal(jointRuntimeTimeoutMs({ids:new Set(['mcp:example/a','mcp:example/b','mcp:other/c'])}),mcp)
})

test('joint Profile is scoped to required catalog MCPs, and is removed on error',async t=>{
  const {withJointProfile}=await import('../commands/create/paper2plugin/joint.ts')
  const {lstat}=await import('node:fs/promises')
  const prior=process.env.DSH_MED_OFFLINE
  t.after(()=>{if (prior===undefined) delete process.env.DSH_MED_OFFLINE
    else process.env.DSH_MED_OFFLINE=prior})
  const required={entryId:'mcp:example/fixture/report',required:true}
  const skip=async ctx=>assert.equal(ctx,undefined)
  process.env.DSH_MED_OFFLINE='1'
  await withJointProfile([required],false,skip)
  process.env.DSH_MED_OFFLINE='0'
  await withJointProfile([required],true,skip)
  const others=[{...required,required:false},{...required,entryId:'cli:example/tool'},{...required,entryId:'mcp:user/added/fixture'}]
  await withJointProfile(others,false,skip)
  let home
  await assert.rejects(withJointProfile([...others,required,required],false,async ctx=>{
    assert.deepEqual([...ctx.ids],[required.entryId])
    home=ctx.home
    assert.ok((await lstat(join(home,'profiles',ctx.profile,'package.json'))).isFile())
    throw Error('probe interrupted')
  }),/probe interrupted/)
  await assert.rejects(lstat(home),{code:'ENOENT'})
})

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
  assert.throws(() => extractJsonObject('{"a":"private text" "b":2}'),error=>{
    assert.match(error.message,/字符位置.*对象属性值后缺少逗号/)
    assert.doesNotMatch(error.message,/private text/)
    return true
  })
  assert.throws(() => extractJsonObject('{"a":[1 2]}'),/数组元素后缺少逗号/)
  assert.throws(() => extractJsonObject('{"a" 1}'),/属性名后缺少冒号/)
  assert.throws(() => extractJsonObject('{"a":1,}'),/属性名须用双引号/)
})

test('JSON intake rejects every lost key, including escaped names and overwritten objects', () => {
  const records = [
    '{"":0,"":1}',
    '{"id":1,"\\u0069d":2}',
    '{"x":[{"a:b":1,"a\\u003ab":2}]}',
    '[{"a":{"one":1,"two":{"three":3}},"a":null}]',
    '{"x":[{},{"\\ud83d\\udca1":"a","💡":"b"}]}',
    '{"__proto__":null,"__proto__":{}}',
    '{"0":[{"id":"a:b"}],"0":[]}',
  ]
  for (const raw of records) assert.throws(() => parseUnambiguousJson(raw), /duplicate keys/)
  for (const raw of ['{id:1}', '{"a":true,}', '{} {}', '"\\q"', '[NaN]', 'null:'])
    assert.throws(() => parseUnambiguousJson(raw), SyntaxError)
  assert.throws(() => parseUnambiguousJson('{"n":[-1e400]}'), /must be finite/)
})

test('JSON intake accepts keys in distinct scopes and ignores colons in escaped string content', () => {
  const value = [
    {id:0, inputs:{id:1, '':null}},
    {id:2, url:'https://example.invalid/role:1', message:'"a": "b", {"key":false}'},
    {'"\\:':'\\\\', ':':':::', '💡':['a\\":b', '"', '\\', '\n', '\t', '😀']},
    Array.from({length:500}, (_,i) => ({id:i, children:[{id:i}]})),
  ]
  for (const indent of [undefined, 2, '\t']) {
    const raw = ' \r\n' + JSON.stringify(value, null, indent) + '\n'
    assert.deepEqual(parseUnambiguousJson(raw), value)
  }
  for (const raw of ['null', 'true', '1.5e2', '"a:b"', '{"\\u003a":"\\u0022:","1":1,"01":2}'])
    assert.deepEqual(parseUnambiguousJson(raw), JSON.parse(raw))
})

test('a partial or ambiguous reply cannot be accepted as a nested result', () => {
  const item='{"id":"first","description":"literal } and \\" \\\\"}'
  assert.deepEqual(extractJsonObject('{"items":['+item+']}').items,[JSON.parse(item)])
  assert.throws(()=>extractJsonObject('{"items":['+item+',{"id":"second'),/未闭合/)
  assert.throws(()=>extractJsonObject('```json\n['+item+']\n```'),/顶层是数组/)
  assert.throws(()=>extractJsonObject('[1,'+item+']'),/顶层是数组/)
  assert.throws(()=>extractJsonObject('{"items":['+item+',]}'),/valid JSON object/)
  assert.throws(()=>extractJsonObject('{"items":['+item+'],"items":[]}'),/重复字段/)
  assert.throws(()=>extractJsonObject('{"items":[]}\n{"items":[]}'),/一个顶层对象/)
})

test('paper mechanism admission rejects forbidden imports before loading a plugin or running its tests',async t=>{
  const {GeneratedPluginVerificationError,verifyGeneratedPlugin}=await import('../commands/create/generated-plugin-install.ts')
  const {writeFile,access}=await import('node:fs/promises')
  const root=await mkdtemp(join(tmpdir(),'paper-admission-'))
  t.after(()=>rm(root,{force:true,recursive:true}))
  const bad="import {writeFileSync} from 'node:fs'; writeFileSync('ran','unexpected')"
  for (const name of ['fs','fs/promises','child_process','cluster','net','dgram','tls','http','https','http2','dns/promises'])
    assert.throws(()=>validateGeneratedPluginImports("import 'node:"+name+"'",''),/Forbidden import.*supplied DSH context/)
  await writeFile(join(root,'index.mjs'),bad)
  await writeFile(join(root,'tests.mjs'),bad)
  await assert.rejects(verifyGeneratedPlugin(root,undefined,undefined,true),
    error=>error instanceof GeneratedPluginVerificationError && error.message.includes('node:fs'))
  await assert.rejects(access(join(root,'ran')),{code:'ENOENT'})
})

test('validateGeneratedPluginImports allows supported builtins and rejects host/relative imports in index.mjs', () => {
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

test('independent check generation reuses the first complete module and discards a rejected edit',async()=>{
  const {authorCheckScript,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const code="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({promt:'keep',responses:['ok']}) }\n"
  const edit=(before,after)=>JSON.stringify({edits:[{line:2,before,after}]})
  let count=0
  const fixed=await authorCheckScript(['context'],['permissions'],async prompt=>{
    if(!count++)return code
    assert.match(prompt,/"previousChecksMjs":\[\[1,/)
    assert.match(prompt,/promt:'keep'/)
    assert.match(prompt,/"kind":"task-argument"/)
    assert.match(prompt,/<validation_history>/)
    assert.match(prompt,/"attempt":1,"stage":"syntax"/)
    if(count===3)assert.match(prompt,/"attempt":2,"stage":"syntax"/)
    assert.doesNotMatch(prompt,/prompt:'mutated'/)
    return count===2?edit("promt:'keep'","prompt:'mutated'"):edit('promt','prompt')
  })
  assert.equal(fixed,code.replace('promt','prompt'))
  assert.equal(count,3)
  const replies=['incomplete JS',JSON.stringify({checksMjs:'invalid again'}),JSON.stringify({checksMjs:fixed})]
  assert.equal(await authorCheckScript([],['permissions'],async prompt=>{
    assert.doesNotMatch(prompt,/"previousChecksMjs":/)
    return replies.shift()
  }),fixed)
  const {maxCheckSourceBytes}=await import('../commands/create/paper2plugin/check-preparation.ts')
  await assert.rejects(authorCheckScript([],['permissions'],async()=>assert.fail('truncated source'),
    {previous:code.repeat(Math.ceil((maxCheckSourceBytes+1)/Buffer.byteLength(code))),feedback:['review']}),InvalidGeneratedChecks)
})

test('unapproved checks can regenerate after an invalid host edit while historical anchors remain scoped',async()=>{
  const {authorCheckScript}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {checkFeedbackSummary}=await import('../commands/create/paper2plugin/check-feedback.ts')
  const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const source="export async function runtimeCheck(ctx, assert){ assert.ok(ctx.tools.definitions()) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prompt:'check',responses:['done']}) }\n"
  const invalid=source.replace('assert.ok(ctx.tools.definitions())','ctx.tools.unregister("example")')
  const oldRef='C12-0123456789',prior={attempt:1,stage:'scenarios',scriptSha256:intakeHash(source),diagnostics:[
    '缺少原文要求 核对位置 '+JSON.stringify({assertion:oldRef}),'Edit 2 anchor, line 12: old source']}
  assert.deepEqual(checkFeedbackSummary([prior],intakeHash(source))[0],{...prior,currentScript:true})
  assert.deepEqual(checkFeedbackSummary([prior],intakeHash(invalid))[0].diagnostics,['缺少原文要求'])
  let authors=0,readers=0
  const result=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async(prompt,phase)=>{
    if(phase==='coverage'){
      readers++
      assert.match(prompt,/PUBLIC_REQUIREMENTS/)
      assert.doesNotMatch(prompt,/ctx\.tools\.unregister/)
      return '{"issues":[]}'
    }
    authors++
    assert.doesNotMatch(prompt,new RegExp(oldRef))
    if(authors===1)return invalid
    assert.match(prompt,/"allowRegeneration":true/)
    if(authors===2){
      assert.match(prompt,/"editLimits":/)
      assert.doesNotMatch(prompt,/"requiredOutput":"checksMjs"/)
      return JSON.stringify({edits:[{ref:'invalid-current-ref',after:'updated'}]})
    }
    assert.doesNotMatch(prompt,/"editLimits":/)
    assert.match(prompt,/"requiredOutput":"checksMjs"/)
    assert.ok(prompt.endsWith(paperPrompts['5-02-output-regeneration']))
    return JSON.stringify({checksMjs:source})
  },undefined,['PUBLIC_REQUIREMENTS'],undefined,[],{prior:[prior],record:async()=>{}})
  assert.equal(result,source)
  assert.deepEqual([authors,readers],[3,1])
  // An invalid envelope is diagnostic data for the next author. The new
  // proposal must still use the exact editable source and pass its checks.
  const before="['done']",after="['finished']"
  const edit=JSON.stringify({edits:[{before,after}]})
  let tries=0
  const fixed=await authorCheckScript([],['permissions'],async prompt=>{
    if(++tries===1)return edit.slice(0,-1)
    assert.match(prompt,/"previousReplyExcerpt":/)
    assert.equal(tries,2)
    return edit
  },{previous:source,feedback:['correct the completion text']})
  assert.equal(fixed,source.replace(before,after))
})

test('a new independent check can ask DSH about a tool result spelling without granting edits to other tokens',async()=>{
  const {authorCheckScript,reviseCheckSource}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {resultFieldReview}=await import('../commands/create/paper2plugin/module-references.ts')
  const source='export async function runtimeCheck(ctx, assert){ assert.equal(ctx.value.recordCounnt, 3) }\n'+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prompt:'check',responses:['done']}) }\n"
  const index="export function view(count){return {recordCount:count}}"
  const tests="export function check(r){return r.recordCount===98765}"
  const review=resultFieldReview(source,index,tests)
  assert.deepEqual(review.diagnostics.locations,[{kind:'result-field',line:1,token:'recordCounnt'}])
  const corrected=source.replace('recordCounnt','recordCount')
  assert.equal(review.verify(corrected).length,1)
  for(const invalid of [corrected.replace(', 3',', 4'),corrected.replace('equal','notEqual'),
    source.replace('recordCounnt','recordCounter'),corrected.replace('recordCount','recordCount || true')])
    assert.throws(()=>review.verify(invalid))
  for (const [code,impl,suite] of [
    [source,index,''],[source,index+';',tests+'; const x={recordCounnt:1}'],[source,index+'(',tests],
    [source, index+'; const x={recordCountt:1}',tests],
    [source.replace('ctx.value','ctx'),index,tests],
    [source.replace('recordCounnt','recordCounts'),index,tests],
    [source.replace('recordCounnt','recordCounnt()'),index,tests],
    [source.replace('ctx.value.recordCounnt','ctx.value.recordCounnt ?? ctx.value.recordCount'),index,tests],
  ])assert.equal(resultFieldReview(code,impl,suite),undefined)
  for(const fix of [true,false]) {
    let drafts=0,readers=0
    const output=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
      if(prompt.includes('<check_scenarios>')) {
        readers++
        assert.doesNotMatch(prompt,/field_review|IMPLEMENTATION|98765|previousChecksMjs/)
        return '{"issues":[]}'
      }
      if(!drafts++) return source
      assert.match(prompt,/<field_review>/)
      assert.match(prompt,/recordCounnt.*recordCount/s)
      assert.doesNotMatch(prompt,/98765/)
      if(!fix)return '{"edits":[]}'
      const bad={line:1,before:'recordCounnt, 3',after:'recordCount, 4'}
      if(drafts===3)assert.match(prompt,/unapproved changes/)
      return JSON.stringify({edits:[drafts===2?bad:{line:1,before:'recordCounnt',after:'recordCount'}]})
    },undefined,['PUBLIC'],{index,tests})
    assert.equal(output,fix?corrected:source)
    assert.deepEqual([drafts,readers],[fix?3:2,1])
  }
  const revision={previous:source,feedback:['Observed failure at recordCounnt, line 1.']}
  let corrections=0,readers=0
  const frozen=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    if(prompt.includes('<check_scenarios>')){
      readers++
      assert.doesNotMatch(prompt,/field_review|IMPLEMENTATION|98765|previousChecksMjs/)
      return '{"issues":[]}'
    }
    assert.match(prompt,/<field_review>/)
    corrections++
    const edit=corrections===1?{line:1,before:'recordCounnt, 3',after:'recordCount, 4'}:
      {line:1,before:'recordCounnt',after:'recordCount'}
    if(corrections>1)assert.match(prompt,/unapproved changes/)
    return JSON.stringify({edits:[edit]})
  },revision,['PUBLIC'],{index,tests})
  assert.equal(frozen,corrected)
  assert.deepEqual([corrections,readers],[2,1])
  await assert.rejects(authorCheckScript([], ['permissions'],async()=>'{"edits":[]}',revision,['PUBLIC'],{index,tests}),/沿用原文件/)
  assert.throws(()=>reviseCheckSource(source,'{"edits":[]}'),/沿用原文件/)
})

test('registered service method feedback resolves the actual binding and preserves assertions',async()=>{
  const {resultFieldReview}=await import('../commands/create/paper2plugin/module-references.ts')
  const index="export function apply(ctx){ const service={readState: id=>({id}), reset() {}}; ctx.provide('auditControl',service) }"
  const tests="export async function runtimeCheck(ctx){ return ctx.reflect.get('auditControl').readState('fixture') }"
  const source="export async function runtimeCheck(ctx,assert){ const svc=ctx.reflect.get('auditControl'); assert.equal(svc.readStat('a').id,'a') }\n"+
    "export async function integrationCheck(ctx,assert,{runTask}){ const svc=ctx.reflect.get('auditControl'); await runTask({prompt:'check',responses:['done']}); assert.equal(svc.readStat('b').id,'b') }\n"
  const review=resultFieldReview(source,index,tests)
  assert.deepEqual(review.diagnostics.locations,[{kind:'method-name',line:1,token:'readStat'},
    {kind:'method-name',line:2,token:'readStat'}])
  assert.equal(review.diagnostics.issues.length,1)
  assert.match(review.diagnostics.issues[0],/第 1、2 行/)
  const corrected=source.replaceAll('readStat','readState')
  assert.equal(review.verify(corrected).length,2)
  assert.throws(()=>review.verify(corrected.replace(",'a'", ",'changed'")))
  for(const [code,impl,suite] of [
    [source.replaceAll('auditControl','otherControl'),index,tests],
    [source,index.replace('ctx.provide','consume(service); ctx.provide'),tests],
    [source,index.replace('readState:', '...other, readState:'),tests],
    [source,index.replace("ctx.provide('auditControl',service)", "ctx.provide('auditControl',service); ctx.provide('auditControl',other)"),tests],
    [source,index,tests.replace('readState','different')],
    [source.replaceAll('svc.readStat','({readStat(){return {id:"a"}}}).readStat'),index,tests],
  ])assert.equal(resultFieldReview(code,impl,suite),undefined)
  const shadowed=source.replace("assert.equal(svc.readStat('a').id,'a')",
    "function other(svc){ return svc.readStat('a') }")
  assert.equal(resultFieldReview(shadowed,index,tests).diagnostics.locations.length,1)
})

test('independent script syntax feedback anchors a broken token without accepting a rejected revision',async()=>{
  const {authorCheckScript,reviseCheckSource}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prom pt:'same',responses:['done']}) }\n"
  let count=0
  const result=await authorCheckScript([],['permissions'],async prompt=>{
    if (!count++) return source
    assert.match(prompt,/"maxTotalChars":4096/)
    assert.match(prompt,/prom pt:'same'/)
    if (count===2) assert.match(prompt,/"syntax":\{"line":2,/)
    else assert.match(prompt,/length 1025 exceeds 1024/)
    return JSON.stringify({edits:[{line:2,before:'prom pt',after:count===2?'p'.repeat(1025):'prompt'}]})
  })
  assert.equal(count,3)
  assert.equal(result,source.replace('prom pt','prompt'))
  assert.throws(()=>reviseCheckSource(source,JSON.stringify({edits:Array(3).fill({before:'a'.repeat(850),after:'b'.repeat(650)})})),/Received 4500/)
})

test('an incomplete independent check response is regenerated as one module before review',async()=>{
  const {authorCheckScript}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
  const runtime="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }"
  const integration="export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prompt:'probe',responses:['ok']}) }"
  const fence=String.fromCharCode(96).repeat(3)
  const source=[runtime,integration].join('\n')+'\n'
  const malformed=[runtime,fence,fence+'javascript',integration].join('\n')
  let authored=0,reviewed=0
  const result=await authorCheckScript(['IMPLEMENTATION'],['orchestration'],async(prompt,phase)=>{
    if(phase==='coverage'){
      reviewed++
      assert(prompt.includes('PUBLIC'))
      assert(prompt.includes('assert.ok(ctx)')&&prompt.includes('runTask'))
      return '{"issues":[]}'
    }
    assert.equal(phase,'source')
    assert.ok(prompt.endsWith(paperPrompts['5-02-output-source']))
    if(!authored++)return malformed
    assert.match(prompt,/<dispute_revision>\nnull\n<\/dispute_revision>/)
    const diagnostic=JSON.parse(prompt.split('<validation>')[1].split('</validation>')[0])
    assert.match(diagnostic.error,/Unexpected identifier 'javascript'/)
    assert.equal(diagnostic.syntax,undefined)
    return source
  },undefined,['PUBLIC'])
  assert.deepEqual([authored,reviewed],[2,1])
  assert.equal(result,source)
})

test('failed check edits diagnose changed line numbers without creating new anchors',async()=>{
  const {authorCheckScript}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prom pt:'same',responses:['done']}) }\n"
  let count=0
  const fixed=await authorCheckScript([],['permissions'],async prompt=>{
    if (!count++) return source
    const {previousChecksMjs}=JSON.parse(prompt.split('<dispute_revision>')[1].split('</dispute_revision>')[0])
    assert.equal(previousChecksMjs[1][1],source.split('\n')[1])
    if(count===2)return JSON.stringify({edits:[{before:'prom pt',after:"\n  pro mpt"}]})
    const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
    assert.ok(prompt.endsWith(paperPrompts['5-02-output-edits']))
    assert.ok(!prompt.includes(paperPrompts['5-02-output-source']))
    const d=JSON.parse(prompt.split('<validation>')[1].split('</validation>')[0])
    assert.equal(d.syntax,undefined)
    assert.equal(d.rejectedSyntax.line,3)
    assert.match(d.rejectedSyntax.source,/pro mpt/)
    assert.deepEqual(d.rejectedSyntax.originalLines,[2])
    assert.deepEqual(d.rejectedSyntax.touching,[{edit:1,originalLine:2,originalEnd:2,proposedLine:2,proposedEnd:3}])
    assert.equal(d.rejectedSyntax.unchangedLine,undefined)
    return JSON.stringify({edits:[{line:2,before:'prom pt',after:'prompt'}]})
  })
  assert.equal(count,3)
  assert.equal(fixed,source.replace('prom pt','prompt'))
})

test('check edit feedback reports every excess, counts refs and keeps oversized replies out of the retry',async()=>{
  const {authorCheckScript}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prom pt:'same',responses:['done']}) }\n"
  const history=[]
  let calls=0
  const result=await authorCheckScript([],['permissions'],async prompt=>{
    if(++calls===1)return source
    const {previousChecksMjs}=JSON.parse(prompt.split('<dispute_revision>')[1].split('</dispute_revision>')[0])
    if(calls===2)return JSON.stringify({edits:[
      {ref:previousChecksMjs[0][2],after:'w'.repeat(1170)},
      {before:'b'.repeat(1300),after:'a'.repeat(900)},
      {before:'c'.repeat(500),after:'d'.repeat(640)}
    ]})
    const validation=JSON.parse(prompt.split('<validation>')[1].split('</validation>')[0])
    const {editUsage}=validation
    const originalChars=source.split('\n')[0].length
    const expected=originalChars+1170+1300+900+500+640
    assert.equal(editUsage.totalChars,expected)
    assert.equal(editUsage.totalExcess,expected-4096)
    assert.deepEqual(editUsage.over,[{edit:1,field:'after',length:1170,excess:146},{edit:2,field:'before',length:1300,excess:276}])
    assert.deepEqual(editUsage.sizes[0],{edit:1,beforeChars:originalChars,afterChars:1170})
    assert.equal(validation.previousReplyExcerpt,undefined)
    assert.doesNotMatch(prompt,/w{64}/)
    assert.match(prompt,/excess by fragment/)
    assert.equal(previousChecksMjs[0][1],source.split('\n')[0])
    return JSON.stringify({edits:[{line:2,before:'prom pt',after:'prompt'}]})
  },undefined,undefined,undefined,[],{prior:[],record:async round=>history.push(round)})
  assert.equal(calls,3)
  assert.deepEqual(history.map(r=>r.stage),['syntax','edits'])
  assert.match(history[1].diagnostics.join(' '),/1\.after \+146, 2\.before \+276/)
  assert.equal(result,source.replace('prom pt','prompt'))
})

test('check edits report an unchanged parser line after a rejected insertion with no new editing baseline',async()=>{
  const {authorCheckScript}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){\n"+
    "  await runTask({prom pt:'same',responses:['done']})\n}\n"
  let calls=0
  const result=await authorCheckScript([],['permissions'],async prompt=>{
    if(++calls===1)return source
    if(calls===2)return JSON.stringify({edits:[{line:1,before:'assert.ok(ctx)',after:'\n  assert.ok(ctx)\n'}]})
    const {rejectedSyntax}=JSON.parse(prompt.split('<validation>')[1].split('</validation>')[0])
    assert.equal(rejectedSyntax.line,5)
    assert.equal(rejectedSyntax.unchangedLine,3)
    assert.deepEqual(rejectedSyntax.preceding,{edit:1,originalLine:1,originalEnd:1,proposedLine:1,proposedEnd:3})
    return JSON.stringify({edits:[{line:3,before:'prom pt',after:'prompt'}]})
  })
  assert.equal(result,source.replace('prom pt','prompt'))
})

test('check edit length and range diagnostics preserve exact anchors and all-or-nothing behavior',async()=>{
  const {reviseCheckSource}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const original='alpha beta\ngamma\ndelta\nepsilon\n'
  const ranges=[],originalLines=[]
  const proposal=edits=>reviseCheckSource(original,JSON.stringify({edits}),{ranges,originalLines})
  assert.throws(()=>proposal([{before:'alpha',after:'ok'},{before:'alpha beta',after:'not ok'}]),/overlapping/)
  assert.throws(()=>proposal([{before:'gamma',after:'gamma'}]),/no change/)
  assert.throws(()=>proposal([{before:'alpha',after:'ok'},{before:'gamma',after:'x'.repeat(1025)}]),/length 1025 exceeds/)
  assert.deepEqual([ranges,originalLines],[[],[]])
  assert.equal(proposal([{before:'epsilon',after:'E'},{before:'alpha',after:'A\nA'},{before:'beta\ngamma',after:'BG'}]),'A\nA BG\ndelta\nE\n')
  assert.deepEqual(ranges,[
    {edit:2,originalLine:1,originalEnd:1,proposedLine:1,proposedEnd:2},
    {edit:3,originalLine:1,originalEnd:2,proposedLine:2,proposedEnd:2},
    {edit:1,originalLine:4,originalEnd:4,proposedLine:4,proposedEnd:4}
  ])
  assert.deepEqual(originalLines,[4,1])
})

test('independent check line refs are exact, file-specific and charged at the resolved length',async()=>{
  const {reviseCheckSource,authorCheckScript}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {checkSourceLines,repairedModule}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const source='  assert.ok(a)\n\n  assert.ok(a)\n'
  const lines=checkSourceLines(source)
  const ref=lines[2][2],after='  assert.ok(b)'
  const submit=(edits,original=source)=>reviseCheckSource(original,JSON.stringify({edits}))
  assert.match(ref,/^C3-[a-f0-9]{10}$/)
  assert.deepEqual(lines[1],[2,''])
  assert.equal(submit([{ref,after}]),'  assert.ok(a)\n\n  assert.ok(b)\n')
  assert.throws(()=>submit([{ref,after}],source+'// changed'),/stale/)
  assert.throws(()=>submit([{ref:ref.replace('C','P'),after}]),/mismatched/)
  assert.throws(()=>repairedModule(source,[{ref,after}],'tests.mjs'),/mismatched/)
  assert.throws(()=>submit([{line:3,ref,after}]))
  assert.throws(()=>submit([{ref,after},{line:3,before:'ok',after:'equal'}]),/overlap/)
  const large=Array(5).fill('x'.repeat(850)).join('\n')
  assert.throws(()=>submit(checkSourceLines(large).map(([,,ref])=>({ref,after:'y'})),large),/Received 4255/)
  assert.equal(checkSourceLines('z'.repeat(1025))[0].length,2)
  const code="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({promt:'keep',responses:['ok']}) }\n"
  let count=0
  const result=await authorCheckScript([],['permissions'],async prompt=>{
    if (!count++) return code
    const {previousChecksMjs}=JSON.parse(prompt.split('<dispute_revision>')[1].split('</dispute_revision>')[0])
    const [,line,ref]=previousChecksMjs[1]
    assert.equal(line,code.split('\n')[1])
    return JSON.stringify({edits:[{ref,after:line.replace('promt','prompt').replace('keep',count===2?'changed':'keep')}]})
  })
  assert.equal(count,3)
  assert.equal(result,code.replace('promt','prompt'))
})

test('the original reader cannot open a changed script or run while a replacement awaits review',async t=>{
  const {withCheckReviewCheckpoint}=await import('../commands/create/paper2plugin/check-preparation.ts')
  const {createHash}=await import('node:crypto')
  const root=await mkdtemp(join(tmpdir(),'paper-original-review-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const previous='export async function runtimeCheck(ctx,assert){assert.ok(ctx)}'
  const code=previous+'\n'
  const scope={draftId:'a-'+'4'.repeat(20),targetId:'control',contextSha256:hash('reviewed source'),previousSha256:hash(previous)}
  const sessions=[{stage:'5-02',profile:'paper',model:'model',sessionId:'edit-author',attempts:1,
    promptSha256:hash('revision'),responseSha256:hash(code)}]
  const usage={inputTokens:1,outputTokens:1,totalTokens:2,cachedInputTokens:null}
  const open=run=>withCheckReviewCheckpoint(scope,'paper','model',hash('reader'),root,run,root)
  const reject=(checkpoint,source)=>assert.rejects(checkpoint.original(source,async()=>assert.fail('unexpected reader'),[]),
    /original check changed or a replacement is pending/)
  await open(async checkpoint=>{
    await reject(checkpoint,code)
    await checkpoint.save({attempt:1,code},sessions,usage)
    await reject(checkpoint,previous)
  })
  await open(async checkpoint=>{
    assert.equal(checkpoint.pending.code,code)
    await reject(checkpoint,previous)
    await checkpoint.close()
  })
})

test('a prompt revision resumes the exact previously reviewed unapproved script and retains its authors',async t=>{
  const {withCheckReviewCheckpoint}=await import('../commands/create/paper2plugin/check-preparation.ts')
  const {saveCheckFeedback}=await import('../commands/create/paper2plugin/check-feedback.ts')
  const {createHash}=await import('node:crypto')
  const root=await mkdtemp(join(tmpdir(),'paper-check-prompt-change-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const scope={draftId:'a-'+'3'.repeat(20),targetId:'control',contextSha256:hash('reviewed source')}
  const code='export async function runtimeCheck(ctx,assert){assert.ok(ctx)}'
  const sessions=[{stage:'5-02',profile:'paper',model:'model',sessionId:'source-author',attempts:1,
    promptSha256:hash('source'),responseSha256:hash(code)}]
  const usage={inputTokens:1,outputTokens:1,totalTokens:2,cachedInputTokens:null}
  await withCheckReviewCheckpoint(scope,'paper','model',hash('old prompt'),root,async checkpoint=>{
    await checkpoint.save({attempt:2,code},sessions,usage)
    await checkpoint.close()
  },root)
  await saveCheckFeedback(scope,{attempt:2,stage:'scenarios',scriptSha256:hash(code),
    diagnostics:['A required disabled control has no observation.']},root)
  await withCheckReviewCheckpoint(scope,'paper','model',hash('new prompt'),root,async checkpoint=>{
    assert.deepEqual(checkpoint.pending,{attempt:2,code,sessions,usage})
    await checkpoint.close()
  },root)
  await withCheckReviewCheckpoint(scope,'paper','model',hash('new prompt'),root,async checkpoint=>{
    assert.equal(checkpoint.pending,undefined)
  },root)
  await withCheckReviewCheckpoint(scope,'paper','other',hash('new prompt'),root,async checkpoint=>{
    assert.equal(checkpoint.pending,undefined)
  },root)
  const readers=[...sessions,{...sessions[0],sessionId:'next-reader'}]
  await withCheckReviewCheckpoint(scope,'paper','model',hash('next review'),root,async checkpoint=>{
    assert.equal(checkpoint.pending.attempt,2)
    await checkpoint.save({attempt:3,code},readers,usage)
  },root)
  await withCheckReviewCheckpoint(scope,'paper','model',hash('format correction'),root,async checkpoint=>{
    assert.deepEqual(checkpoint.pending,{attempt:3,code,sessions:readers,usage})
    await checkpoint.close()
  },root)
})

test('a pending scenario review resumes its exact script and original author sessions',async t=>{
  const {withCheckReviewCheckpoint}=await import('../commands/create/paper2plugin/check-preparation.ts')
  const {authorCheckScript,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {createHash}=await import('node:crypto')
  const root=await mkdtemp(join(tmpdir(),'paper-check-review-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const hash=value=>createHash('sha256').update(value).digest('hex')
  const scope={draftId:'a-'+'1'.repeat(20),targetId:'control',contextSha256:hash('reviewed context')}
  const source="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prompt:'probe',responses:['ok']}) }\n"
  const usage={inputTokens:1,outputTokens:1,totalTokens:2,cachedInputTokens:null}
  let authors=0,readers=0,next=0
  const history=[]
  async function run(valid){
    return withCheckReviewCheckpoint(scope,'paper','model',hash('author configuration'),root,async checkpoint=>{
      const sessions=[...(checkpoint.pending?.sessions??[])]
      if(valid){
        assert.equal(checkpoint.pending.code,source)
        assert.equal(checkpoint.pending.attempt,1)
        assert.equal(sessions.length,3)
      }
      return authorCheckScript(['IMPLEMENTATION'],['permissions'],async(prompt,phase)=>{
        let response
        if(phase==='source'){authors++;response=source}
        else {
          readers++
          assert.equal(phase,'coverage')
          assert.doesNotMatch(prompt,/IMPLEMENTATION/)
          if(valid)assert.match(prompt,/<prior_review_validation>/)
          response=valid?'{"issues":[]}':'{}'
        }
        sessions.push({stage:'5-02',sessionId:'session-'+(++next),profile:'paper',model:'model',
          attempts:1,promptSha256:hash(prompt),responseSha256:hash(response)})
        return response
      },undefined,['PUBLIC'],undefined,[],{prior:[...history],record:async round=>{history.push(round)}},
        {...(checkpoint.pending?{pending:checkpoint.pending}:{}),
          save:script=>checkpoint.save(script,sessions,usage),close:()=>checkpoint.close()})
    },root)
  }
  await assert.rejects(run(false),InvalidGeneratedChecks)
  assert.equal(await run(true),source)
  assert.deepEqual([authors,readers],[1,3])
  await withCheckReviewCheckpoint(scope,'paper','model',hash('author configuration'),root,async checkpoint=>{
    assert.equal(checkpoint.pending,undefined)
  },root)
  // A validated script in the final proposal round still owes its independent
  // review; a genuine defect must not grant another generation attempt.
  const reply=[{issues:[{line:2,relatedLine:1,kind:'wrong-order'}]},
    {reviews:[{line:2,verdict:'defect',evidence:[1,2]}]}]
  await assert.rejects(authorCheckScript([],['permissions'],async(_prompt,phase)=>{
    assert(['coverage','counterevidence'].includes(phase))
    return JSON.stringify(reply.shift())
  },undefined,['PUBLIC'],undefined,[],undefined,{pending:{attempt:3,code:source},
    save:async()=>{},close:async()=>{}}),/wrong-order/)
  assert.equal(reply.length,0)
})

test('independent checks use the real probe name outside the model adapter',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=(name,declaration='')=>"export async function runtimeCheck(ctx, assert){"+declaration+
    " await ctx.tools.execute({calls:[{type:'tool-call',id:'1',name:"+name+",arguments:'{}'}]}); }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}){ await runTask({prompt:'probe',responses:[{tool:'__med_probe__',arguments:{value:'test'}},'done']}) }\n"
  await assert.rejects(verifyChecksSyntax(source("'__med_probe__'")),/only in runTask.responses/)
  await assert.rejects(verifyChecksSyntax(source('probe',"const probe='__med_probe__';")),/only in runTask.responses/)
  await verifyChecksSyntax(source("'registered-component-tool'"))
  await verifyChecksSyntax("export async function runtimeCheck(ctx,assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx,assert,{runTask}){ await runTask({prompt:'probe',responses:[{tool:'__med_probe__',arguments:{value:'test'}},'done'],before:async(agent,{probeTool})=>{ await ctx.tools.execute({agent,calls:[{id:'x',name:probeTool,arguments:'{}'}]}) }}) }")
})

test('long unapproved independent checks keep the complete source when revising a reviewed defect',async()=>{
  const {authorCheckScript}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const padding=Array.from({length:300},(_,i)=>'// preserved check context '+i+' '+'.'.repeat(80)).join('\n')
  const previous=padding+"\nexport async function runtimeCheck(ctx,assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx,assert,{runTask}){ const prompt = 'old'; await runTask({prompt,responses:['done']}) }\n"
  assert(previous.length>24000)
  const fixed=previous.replace("prompt = 'old'","prompt = 'revised'")
  let authors=0,reviewers=0
  const out=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async(prompt,phase)=>{
    if(phase==='coverage'){
      reviewers++
      assert.match(prompt,/PUBLIC_REQUIREMENTS/)
      assert.doesNotMatch(prompt,/IMPLEMENTATION/)
      assert.match(prompt,/prompt = 'revised'/)
      return '{"issues":[]}'
    }
    assert.equal(phase,'edits')
    assert.match(prompt,/preserved check context 299/)
    assert.match(prompt,/prompt = 'old'/)
    if(!authors++)return '{"edits":[]}'
    assert.match(prompt,/checksMjs/)
    return JSON.stringify({checksMjs:fixed})
  },{previous,feedback:['actual independent scenario defect'],replaceUnapproved:true},['PUBLIC_REQUIREMENTS'])
  assert.equal(out,fixed)
  assert.deepEqual([authors,reviewers],[2,1])
})

test('new checks and semantic revisions isolate the scenario reviewer and keep the proposal budget',async()=>{
  const {authorCheckScript,InvalidGeneratedChecks,scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}) {\n"+
    "  const second = 'first'\n  assert.notEqual(second,'first')\n"+
    "  await runTask({prompt:second,responses:['ok']})\n}\n"
  const edit=JSON.stringify({edits:[{line:3,before:"= 'first'",after:"= 'second'"}]})
  const review=JSON.stringify({issues:[{line:4,relatedLine:3,kind:'state-overlap'}]})
  const verdict=(decision='defect',evidence=[3,4])=>JSON.stringify({reviews:[{line:4,verdict:decision,evidence}]})
  const scope=['PUBLIC_SCOPE']
  let authors=0,readers=0,counterchecks=0
  const out=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    if(prompt.includes('<check_scenarios>')){
      assert.doesNotMatch(prompt,/IMPLEMENTATION|previousChecksMjs/)
      assert.match(prompt,/PUBLIC_SCOPE/)
      if(prompt.includes('<check_findings>')){
        assert.match(prompt,/"kind":"state-overlap"/)
        counterchecks++
        return verdict()
      }
      if(!readers++)return review
      assert.match(prompt,/second = 'second'/)
      return '{"issues":[]}'
    }
    assert.match(prompt,/IMPLEMENTATION/)
    if(!authors++)return source
    assert.match(prompt,/state-overlap.*第 4 行.*第 3 行/)
    return edit
  },undefined,scope)
  assert.deepEqual([authors,readers,counterchecks],[2,2,1])
  assert.equal(out,source.replace("= 'first'","= 'second'"))
  const requestFailure=new assert.AssertionError({message:'session profile mismatch'})
  let requests=0
  await assert.rejects(authorCheckScript([],['permissions'],async prompt=>{
    requests++
    if(prompt.includes('<check_scenarios>'))throw requestFailure
    return source
  },undefined,scope),error=>error===requestFailure)
  assert.equal(requests,2)
  let revisionAuthors=0,revisionReaders=0
  const revised=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    if(prompt.includes('<check_scenarios>')){
      revisionReaders++
      assert.match(prompt,/PUBLIC_SCOPE/)
      assert.doesNotMatch(prompt,/IMPLEMENTATION|independent review|previousChecksMjs/)
      assert.match(prompt,/second = 'second'/)
      return '{"issues":[]}'
    }
    revisionAuthors++
    assert.match(prompt,/independent review/)
    return edit
  },{previous:source,feedback:['independent review']},scope)
  assert.equal(revised,out)
  assert.deepEqual([revisionAuthors,revisionReaders],[1,1])
  const wrongInvocation=source.replace('{prompt:second','{promt:second')
  const apiEdit=JSON.stringify({edits:[{before:'promt',after:'prompt'}]})
  assert.equal(await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    assert.doesNotMatch(prompt,/<check_scenarios>/)
    assert.match(prompt,/"apiReview"/)
    return apiEdit
  },{previous:wrongInvocation,feedback:['verified task argument']},scope),source)
  const correctedAgain=JSON.stringify({edits:[{before:"= 'second'",after:"= 'third'"}]})
  const revisionReplies=[edit,review,verdict(),correctedAgain,'{"issues":[]}']
  const correction=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    if(!prompt.includes('<check_scenarios>')){
      assert.match(prompt,/independent review/)
      if(revisionReplies.length===2){
        assert.match(prompt,/state-overlap/)
        assert.match(prompt,/<validation_history>/)
      }
    }
    return revisionReplies.shift()
  },{previous:source,feedback:['independent review']},scope)
  assert.equal(correction,source.replace("= 'first'","= 'third'"))
  assert.equal(revisionReplies.length,0)
  for (const reply of ['{}','{"issues":[],"issues":[]}','{"issues":[],"patch":"replace"}',
    review.replace('overlap','extra'),review.replace('4','30'),review.replace('4','7'),review.replace('4','3')]) {
    let calls=0
    await assert.rejects(scenarioReview(scope,source,async()=>{calls++;return reply}),InvalidGeneratedChecks)
    assert.equal(calls,2)
  }
  for(const v of ['{}',verdict('refuted'),verdict('refuted',[3,7]),verdict('defect',[3,3]),verdict('ok'),
    verdict().replace('"line":4','"line":5'),verdict().replace('"evidence"','"code"')]){
    const replies=[review,v,v]
    await assert.rejects(scenarioReview(scope,source,async()=>replies.shift()),InvalidGeneratedChecks)
    assert.equal(replies.length,0)
  }
  const consistent=source.replace("second = 'first'","second = 'first' + suffix").replace('const second',"const suffix='!'; const second")
  const refuted=[review,verdict('refuted',[3,4,5])]
  assert.deepEqual(await scenarioReview(scope,consistent,async()=>refuted.shift()),[])
  const fenced=[review,verdict('refuted',[3,4,5])].map(answer=>'\x60\x60\x60json\n'+answer+'\n\x60\x60\x60')
  assert.deepEqual(await scenarioReview(scope,consistent,async()=>fenced.shift()),[])
  await assert.rejects(scenarioReview(scope,source,async()=> 'extra {"issues":[]}'),/场景覆盖/)
  const sequence=[source,review,verdict(),edit,review,verdict('uncertain'),edit.replace("= 'second'","= 'next'").replace("= 'first'","= 'second'"),review,verdict()]
  await assert.rejects(authorCheckScript([],['permissions'],async()=>sequence.shift(),undefined,scope),/state-overlap/)
  assert.equal(sequence.length,0)
  const empty='{"edits":[]}'
  const repair=[source,review,verdict(),empty,JSON.stringify({checksMjs:out}),'{"issues":[]}']
  const recovered=await authorCheckScript([],['permissions'],async prompt=>{
    if(repair.length===2){
      assert.match(prompt,/"noEdits":true/)
      assert.match(prompt,/"stage":"edits"/)
      assert.match(prompt,/state-overlap.*第 4 行.*第 3 行/)
    }
    return repair.shift()
  },undefined,scope)
  assert.equal(recovered,out)
  assert.equal(repair.length,0)
  const unresolved=[source,review,verdict(),empty,empty]
  await assert.rejects(authorCheckScript([],['permissions'],async()=>unresolved.shift(),undefined,scope),
    /return a complete checksMjs source/)
  assert.equal(unresolved.length,0)
  let frozenRequests=0
  await assert.rejects(authorCheckScript([],['permissions'],async()=>{frozenRequests++;return empty},
    {previous:source,feedback:['explicitly reviewed']},scope),InvalidGeneratedChecks)
  assert.equal(frozenRequests,1)
  let replacementAuthors=0,replacementReaders=0
  const replacement=source.replace("= 'first'","= 'complete'")
  const regenerated=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    if(prompt.includes('<check_scenarios>')){
      replacementReaders++
      assert.match(prompt,/second = 'complete'/)
      assert.doesNotMatch(prompt,/IMPLEMENTATION|previousChecksMjs/)
      assert.match(prompt,/PUBLIC_SCOPE/)
      return '{"issues":[]}'
    }
    assert.match(prompt,/"allowRegeneration":true/)
    assert.match(prompt,/original scenario cannot observe the action/)
    if(!replacementAuthors++)return empty
    assert.match(prompt,/"stage":"edits"/)
    return JSON.stringify({checksMjs:replacement})
  },{previous:source,feedback:['original scenario cannot observe the action'],replaceUnapproved:true},scope)
  assert.equal(regenerated,replacement)
  assert.deepEqual([replacementAuthors,replacementReaders],[2,1])
  const newScript=[source,review,verdict(),JSON.stringify({checksMjs:replacement}),'{"issues":[]}']
  const fromInitial=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    if(newScript.length===2){
      assert.match(prompt,/"allowRegeneration":true/)
      assert.match(prompt,/state-overlap/)
      assert.match(prompt,/"stage":"scenarios"/)
    }
    if(newScript.length===1){
      assert.match(prompt,/<check_scenarios>/)
      assert.doesNotMatch(prompt,/IMPLEMENTATION|previousChecksMjs/)
      assert.match(prompt,/second = 'complete'/)
    }
    return newScript.shift()
  },undefined,scope)
  assert.equal(fromInitial,replacement)
  assert.equal(newScript.length,0)
  await assert.rejects(authorCheckScript([],['permissions'],async prompt=>{
    assert.doesNotMatch(prompt,/"allowRegeneration":true/)
    return JSON.stringify({checksMjs:replacement})
  },{previous:source,feedback:['already approved']},scope),InvalidGeneratedChecks)
  let interfaceReaders=0
  const interfaceFixed=await authorCheckScript([],['permissions'],async prompt=>{
    if(prompt.includes('<check_scenarios>')){
      interfaceReaders++
      return '{"issues":[]}'
    }
    assert.match(prompt,/"apiReview"/)
    assert.doesNotMatch(prompt,/"allowRegeneration":true/)
    return apiEdit
  },{previous:wrongInvocation,feedback:['verified argument'],replaceUnapproved:true},scope)
  assert.equal(interfaceFixed,source)
  assert.equal(interfaceReaders,1)
})

test('malformed edit replies only retry the response format before reviewing a valid correction',async t=>{
  const {authorCheckScript,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {loadCheckFeedback,saveCheckFeedback}=await import('../commands/create/paper2plugin/check-feedback.ts')
  const {createHash}=await import('node:crypto')
  const hash=text=>createHash('sha256').update(text).digest('hex')
  const previous="export async function runtimeCheck(ctx,assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx,assert,{runTask}){\n"+
    "  const second='first'\n  assert.notEqual(second,'first')\n"+
    "  await runTask({prompt:second,responses:['ok']})\n}\n"
  const updated=previous.replace("second='first'","second='second'")
  const root=await mkdtemp(join(tmpdir(),'paper-format-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const scope={draftId:'a-'+'1'.repeat(20),targetId:'check',contextSha256:hash('scope'),previousSha256:hash(previous)}
  const requirements=[{id:1,text:'Observe the second action independently.'}]
  const revision={previous,feedback:['Observe each action.']}
  const journal=async()=>({prior:await loadCheckFeedback(scope,root),record:row=>saveCheckFeedback(scope,row,root)})
  const malformed=['{"edits":null}','{"edits":[],"edits":[]}',JSON.stringify({checksMjs:updated})]
  await assert.rejects(authorCheckScript([],['permissions'],async(prompt,phase)=>{
    assert.equal(phase,'edits')
    assert.doesNotMatch(prompt,/"allowRegeneration":true/)
    return malformed.shift()
  },revision,['public'],undefined,requirements,await journal()),InvalidGeneratedChecks)
  assert.equal(malformed.length,0)
  const next=await journal()
  assert.deepEqual(next.prior.map(r=>[r.attempt,r.stage]),[[1,'format'],[2,'format'],[3,'format']])
  const calls=[]
  const result=await authorCheckScript([],['permissions'],async(prompt,phase)=>{
    calls.push(phase)
    if(phase==='edits'){
      assert.match(prompt,/<prior_validation_history>/)
      assert.doesNotMatch(prompt,/"allowRegeneration":true|UNTRUSTED_RESPONSE/)
      if(calls.length===1)return 'UNTRUSTED_RESPONSE'
      assert.match(prompt,/"requiredOutput":"edits","applied":false/)
      return JSON.stringify({edits:[{line:3,before:"second='first'",after:"second='second'"}]})
    }
    assert.match(prompt,/second='second'/)
    return JSON.stringify({issues:[],coverage:[{id:1,assertions:[4],missing:[]}]})
  },revision,['public'],undefined,requirements,next)
  assert.equal(result,updated)
  assert.deepEqual(calls,['edits','edits','coverage'])
})

test('approved scenario check can regenerate after an independently confirmed defect and a failed exact edit',async()=>{
  const {authorCheckScript,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const previous="export async function runtimeCheck(ctx, assert){ assert.ok(ctx) }\n"+
    "export async function integrationCheck(ctx, assert, {runTask}) {\n"+
    "  const second = 'first'\n  assert.notEqual(second,'first')\n"+
    "  await runTask({prompt:second,responses:['ok']})\n}\n"
  const revised=previous.replace("= 'first'","= 'second'")
  const requirements=[{id:1,text:'Observe the second action independently.'}]
  const defect=JSON.stringify({issues:[{line:4,relatedLine:3,kind:'state-overlap'}],
    coverage:[{id:1,assertions:[4],missing:[]}]})
  const confirmed=JSON.stringify({reviews:[{line:4,verdict:'defect',evidence:[3,4]}]})
  const covered=JSON.stringify({issues:[],coverage:[{id:1,assertions:[4],missing:[]}]})
  const scope=['PUBLIC_SCOPE']
  const revision={previous,feedback:['The two observed actions shared state.']}
  const history=[]
  const replies=[
    {author:true,response:'{"edits":[]}'},
    {author:false,response:defect,original:true},
    {author:false,response:confirmed,original:true},
    {author:true,response:JSON.stringify({checksMjs:revised}),regeneration:true},
    {author:false,response:covered},
  ]
  const result=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async(prompt,phase)=>{
    const expected=replies.shift()
    assert(expected)
    if(expected.author){
      assert.equal(phase,'edits')
      assert.equal(prompt.includes('"allowRegeneration":true'),Boolean(expected.regeneration))
      assert.equal(prompt.includes('"requiredOutput":"checksMjs"'),Boolean(expected.regeneration))
      assert.equal(prompt.includes('"editLimits":'),!expected.regeneration)
      if(expected.regeneration){
        assert.match(prompt,/state-overlap/)
        assert.match(prompt,/"noEdits":true/)
      }
    }else{
      assert.doesNotMatch(prompt,/IMPLEMENTATION|<dispute_revision>/)
      assert.match(prompt,/PUBLIC_SCOPE/)
      assert.match(prompt,/Observe the second action independently/)
      assert.match(prompt,expected.original?/second = 'first'/:/second = 'second'/)
    }
    return expected.response
  },revision,scope,undefined,requirements,{prior:[],record:async row=>history.push(row)})
  assert.equal(result,revised)
  assert.equal(replies.length,0)
  assert.deepEqual(history.map(row=>[row.attempt,row.stage]),[[1,'edits'],[1,'scenarios']])
  let authorCalls=0
  await assert.rejects(authorCheckScript([],['permissions'],async(prompt,phase)=>{
    if(phase==='edits'){
      authorCalls++
      assert.doesNotMatch(prompt,/"allowRegeneration":true/)
      return '{"edits":[]}'
    }
    return covered
  },revision,scope,undefined,requirements),InvalidGeneratedChecks)
  assert.equal(authorCalls,1)
  const unresolved=['{"edits":[]}',defect,confirmed.replace('"defect"','"uncertain"')]
  await assert.rejects(authorCheckScript([],['permissions'],async()=>unresolved.shift(),
    revision,scope,undefined,requirements),InvalidGeneratedChecks)
  assert.equal(unresolved.length,0)
})

test('check preparation keeps the final rejected diagnostics for the next separately started authoring attempt',async()=>{
  const {authorCheckScript,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {loadCheckFeedback,saveCheckFeedback}=await import('../commands/create/paper2plugin/check-feedback.ts')
  const root=await mkdtemp(join(tmpdir(),'paper-check-feedback-'))
  const scope={draftId:'a-'+'1'.repeat(20),targetId:'control',contextSha256:'2'.repeat(64)}
  const journal=async()=>({prior:await loadCheckFeedback(scope,root),
    record:row=>saveCheckFeedback(scope,row,root)})
  try {
    const first=await journal()
    assert.deepEqual(first.prior,[])
    let incompleteAttempts=0
    await assert.rejects(authorCheckScript([],['permissions'],async()=> !incompleteAttempts++?'// incomplete module':JSON.stringify({checksMjs:'// incomplete module'}),
      undefined,undefined,undefined,[],first),InvalidGeneratedChecks)
    const second=await journal()
    assert.deepEqual(second.prior.map(r=>r.attempt),[1,2,3])
    assert(second.prior.every(r=>r.stage==='syntax' && r.diagnostics[0].includes('runtimeCheck')))
    assert.deepEqual(await loadCheckFeedback({...scope,targetId:'other'},root),[])
    assert.deepEqual(await loadCheckFeedback({...scope,contextSha256:'3'.repeat(64)},root),[])
    assert.deepEqual(await loadCheckFeedback({...scope,previousSha256:'4'.repeat(64)},root),[])
    const valid='export async function runtimeCheck(ctx, assert) { assert.ok(ctx) }\n'+
      "export async function integrationCheck(ctx, assert, {runTask}) { await runTask({prompt:'probe',responses:['ok']}) }\n"
    const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
    const code=await authorCheckScript([],['permissions'],async (prompt,phase,preferReasoning)=>{
      const prior=JSON.parse(prompt.match(/<prior_validation_history>\n([\s\S]+?)\n<\/prior_validation_history>/)[1])
      assert.equal(phase,'source')
      assert.equal(preferReasoning,true)
      assert.ok(prompt.endsWith(paperPrompts['5-02-output-source-json']))
      assert.ok(!prompt.includes(paperPrompts['5-02-output-edits']))
      assert.deepEqual(prior,second.prior.map(round=>({...round,currentScript:false})))
      assert.doesNotMatch(prompt,/<validation_history>/)
      assert.doesNotMatch(prompt,/incomplete module/)
      return JSON.stringify({checksMjs:valid})
    },undefined,undefined,undefined,[],second)
    assert.equal(code,valid)
    const edits=[]
    const corrected=valid.replace('assert.ok(ctx)',"assert.equal(typeof ctx,'object')")
    const proposed=JSON.stringify({edits:[{line:1,before:'missing fragment',after:'replacement'}]})
    const accepted=JSON.stringify({edits:[{line:1,before:'assert.ok(ctx)',after:"assert.equal(typeof ctx,'object')"}]})
    const outputs=[proposed,accepted]
    const result=await authorCheckScript([],['permissions'],async()=>outputs.shift(),
      {previous:valid,feedback:['verify host context']},undefined,undefined,[],
      {prior:[],record:async row=>edits.push(row)})
    assert.equal(result,corrected)
    const {createHash}=await import('node:crypto')
    assert.equal(edits[0].scriptSha256,createHash('sha256').update(valid).digest('hex'))
    assert(edits[0].diagnostics.some(text=>text.includes('anchor, line 1')))
    const more=Array.from({length:5},(_,i)=>({...second.prior[0],diagnostics:['later error '+i+'\n'] }))
    await Promise.all(more.map(row=>saveCheckFeedback(scope,row,root)))
    const bounded=await loadCheckFeedback(scope,root)
    assert.equal(bounded.length,6)
    assert(bounded.filter(r=>r.diagnostics[0].startsWith('later error')).every(r=>!r.diagnostics[0].includes('\n')))
  } finally {await rm(root,{recursive:true,force:true})}
})

test('independent check review grounds branch-specific conflicts in the applicable requirement',async()=>{
  const {scenarioReview,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=[
    'export async function runtimeCheck(ctx, assert) {',
    '  const x = await ctx.example({mode:"default",size:0})',
    '  assert.equal(x.ok,false)',
    '  const y = await ctx.example({mode:"validate",size:0})',
    '  assert.equal(y.ok,false)',
    '}',
    'export async function integrationCheck(ctx, assert) { assert.ok(ctx) }',
  ].join('\n')
  const required=[{id:1,text:'Only validate mode checks that size is positive.'}]
  const issue={line:3,relatedLine:2,kind:'wrong-condition',condition:{id:1,quote:'Only validate mode'}}
  const first={issues:[issue],coverage:[{id:1,assertions:[5],missing:[]}]}
  const replies=[first,{reviews:[{line:3,verdict:'defect',evidence:[2,3,4,5]}]}]
  const feedback=await scenarioReview(['PUBLIC'],source,async prompt=>{
    if(replies.length===1)assert.match(prompt,/"condition":\{"id":1,"quote":"Only validate mode"\}/)
    return JSON.stringify(replies.shift())
  },required)
  assert.match(feedback[0],/wrong-condition.*第 3 行.*第 2 行.*判据适用条件.*Only validate mode/)
  for(const condition of [undefined,{id:2,quote:'Only validate mode'},{id:1,quote:'all inputs'}]){
    const invalid={...first,issues:[{...issue,condition}]}
    await assert.rejects(scenarioReview([],source,async()=>JSON.stringify(invalid),required),InvalidGeneratedChecks)
  }
})

test('independent check review accounts for every declared mechanism action',async()=>{
  const {scenarioReview,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source="export async function runtimeCheck(ctx, assert){\n  assert.ok(ctx)\n}\n"+
    "export async function integrationCheck(ctx, assert, {runTask}) {\n"+
    "  const stopped = await runTask({prompt:'stop',responses:['done']})\n  assert.ok(stopped)\n}\n"
  const required=[{id:1,text:'Stop the workflow on the terminal input'},{id:2,text:'Dispatch the next call when work remains'}]
  const first={issues:[{line:6,relatedLine:5,kind:'unobserved-effect',effect:'dispatch'}],coverage:[
    {id:1,assertions:[6],missing:[]},
    {id:2,assertions:[],missing:[{quote:'Dispatch the next call when work remains',line:6}]}
  ]}
  const replies=[first,{reviews:[{line:6,verdict:'defect',evidence:[5,6]}]}]
  const feedback=await scenarioReview(['PUBLIC'],source,async prompt=>{
    assert.match(prompt,/<required_effects>/)
    if(replies.length===1)assert.match(prompt,/"uncovered":\[\{"id":2,"quote":"Dispatch the next call when work remains"/)
    return JSON.stringify(replies.shift())
  },required)
  assert.equal(replies.length,0)
  assert.match(feedback[0],/未核验要求编号 2。/)
  assert.match(feedback[0],/未覆盖的公开要求.*Dispatch the next call when work remains/)
  const quotedOnly={...first,issues:first.issues.map(({effect,...issue})=>issue)}
  const withoutLabel=[quotedOnly,{reviews:[{line:6,verdict:'defect',evidence:[5,6]}]}]
  const quotedFeedback=await scenarioReview([],source,async()=>JSON.stringify(withoutLabel.shift()),required)
  assert.match(quotedFeedback[0],/未覆盖的公开要求.*Dispatch the next call when work remains/)
  assert.equal(withoutLabel.length,0)
  // A missing action already identifies the requirement and a source line.
  // The reader need not repeat this record in issues or invent a trigger.
  const coverageOnly={...first,issues:[]}
  const onlyReplies=[coverageOnly,{reviews:[{line:6,verdict:'defect',evidence:[5,6]}]}]
  const onlyFeedback=await scenarioReview([],source,async prompt=>{
    if(onlyReplies.length===1){
      const [finding]=JSON.parse(prompt.match(/<check_findings>\n(.*)\n<\/check_findings>/)[1])
      assert.deepEqual(finding,{line:6,kind:'unobserved-effect',uncovered:[{id:2,quote:required[1].text}]})
    }
    return JSON.stringify(onlyReplies.shift())
  },required)
  assert.match(onlyFeedback[0],/对照第 6 行，复核确认.*未核验要求编号 2/)
  assert(!Object.hasOwn(JSON.parse(onlyFeedback[0].split('核对位置 ')[1]),'trigger'))
  const sameLineIssue={line:6,relatedLine:5,kind:'wrong-order'}
  const combined=[{...coverageOnly,issues:[sameLineIssue]},{reviews:[{line:6,verdict:'defect',evidence:[5,6]}]}]
  const combinedFeedback=await scenarioReview([],source,async()=>JSON.stringify(combined.shift()),required)
  assert.match(combinedFeedback[0],/wrong-order.*第 6 行与第 5 行.*未核验要求编号 2/)
  assert.equal(combined.length,0)
  for(const malformed of [
    {issues:[]},
    {...quotedOnly,coverage:[first.coverage[0],{id:2,assertions:[6],missing:[]}]},
    {...first,coverage:first.coverage.slice(0,1)},
    {...first,coverage:[first.coverage[0],{id:2,assertions:[],missing:[{quote:'invented action',line:6}]}]},
    {...first,coverage:[first.coverage[0],{id:2,assertions:[],missing:[{quote:required[1].text,line:0}]}]},
  ]) {
    let attempts=0
    await assert.rejects(scenarioReview([],source,async()=>{attempts++;return JSON.stringify(malformed)},required),InvalidGeneratedChecks)
    assert(attempts>=2)
  }
  const completeSource=source.replace('  assert.ok(stopped)\n','  assert.ok(stopped)\n  const next = await runTask({prompt:"next",responses:["done"]})\n  assert.ok(next)\n')
  const complete={issues:[],coverage:[{id:1,assertions:[6],missing:[]},{id:2,assertions:[7,8],missing:[]}]}
  assert.deepEqual(await scenarioReview([],completeSource,async()=>JSON.stringify(complete),required),[])
  const reordered={...complete,coverage:complete.coverage.slice().reverse().map(row=>({...row,id:String(row.id)}))}
  assert.deepEqual(await scenarioReview([],completeSource,async()=>JSON.stringify(reordered),required),[])
  const duplicate={...complete,coverage:[complete.coverage[0],{...complete.coverage[1],id:'1'}]}
  await assert.rejects(scenarioReview([],completeSource,async()=>JSON.stringify(duplicate),required),InvalidGeneratedChecks)
  const incomplete={...complete,coverage:complete.coverage.slice(0,1)}
  let coverageCalls=0
  assert.deepEqual(await scenarioReview([],completeSource,async(prompt,phase)=>{
    assert.equal(phase,'coverage')
    const contract=JSON.parse(prompt.match(/<coverage_contract>\n(.*)\n<\/coverage_contract>/)[1])
    if(!coverageCalls++){
      assert.deepEqual(contract,{rowIds:[1,2],rowCount:2})
      return JSON.stringify(incomplete)
    }
    assert.deepEqual(contract,{rowIds:[2],rowCount:1})
    assert.deepEqual(JSON.parse(prompt.match(/<required_effects>\n(.*)\n<\/required_effects>/)[1]),[required[1]])
    assert.match(prompt,/"issuesReviewed":true/)
    assert.match(prompt,/缺少 id 2/)
    return JSON.stringify({issues:[],coverage:[complete.coverage[1]]})
  },required),[])
  assert.equal(coverageCalls,2)
  const partlyEmpty={...complete,coverage:[complete.coverage[0],{id:2,assertions:[],missing:[]}]}
  let partialCalls=0
  assert.deepEqual(await scenarioReview([],completeSource,async(prompt,phase,reasoning)=>{
    assert.equal(phase,'coverage')
    if(partialCalls++<2)return JSON.stringify(partlyEmpty)
    assert.match(prompt,/补查一项尚未核验的覆盖要求/)
    assert.equal(reasoning,true)
    assert.deepEqual(JSON.parse(prompt.match(/<required_effects>\n(.*)\n<\/required_effects>/)[1]),[required[1]])
    return JSON.stringify({coverage:[complete.coverage[1]]})
  },required),[])
  assert.equal(partialCalls,3)
})

test('an entirely malformed compound scenario review can finish with independent requirement rows',async()=>{
  const {scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='const first = 1\nassert.equal(first,1)\nconst second = 2\nassert.equal(second,2)'
  const required=[{id:1,text:'Observe the first result'},{id:2,text:'Observe the second result'}]
  const reviewed=[]
  let combined=0,issues=0
  const findings=await scenarioReview([],source,async(prompt,phase)=>{
    assert.equal(phase,'coverage')
    if(prompt.includes('补查一项尚未核验的覆盖要求')){
      assert.doesNotMatch(prompt,/顶层同时返回 issues 和 coverage|issues 为 \[/)
      assert.match(prompt,/coverage\[0\] 须列出已核验的行/)
      assert.doesNotMatch(prompt,/issues\[0\]\.line/)
      const {rowIds}=JSON.parse(prompt.match(/<coverage_contract>\n(.*)\n<\/coverage_contract>/)[1])
      assert.equal(rowIds.length,1)
      reviewed.push(rowIds[0])
      return JSON.stringify({coverage:[{id:rowIds[0],assertions:[rowIds[0]*2],missing:[]}]})
    }
    if(prompt.includes('只核对场景自身的可定位缺陷')){
      assert.doesNotMatch(prompt,/顶层同时返回 issues 和 coverage|coverage\[0\]/)
      assert.match(prompt,/issues\[0\]\.line/)
      issues++
      return JSON.stringify({issues:[]})
    }
    combined++
    return JSON.stringify({issues:[{line:0,kind:'wrong-order'}],
      coverage:required.map(({id})=>({id,assertions:[],missing:[]}))})
  },required)
  assert.deepEqual(findings,[])
  assert.equal(combined,2)
  assert.equal(issues,1)
  assert.deepEqual(reviewed.sort(),[1,2])
})

test('an isolated coverage reader gets its own ambiguous citation error and cannot erase a missing effect',async()=>{
  const {scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='const first = 1\nassert.equal(first,1)\nconst second = 2\nassert.equal(second,2)'
  const required=[{id:1,text:'Observe the first result'},{id:7,text:'Observe and store the second result'}]
  const gap={id:7,assertions:[4],missing:[{line:4,whole:true,quote:'UNTRUSTED-ANSWER'}]}
  let calls=0
  const findings=await scenarioReview([],source,async(prompt,phase)=>{
    calls++
    assert.doesNotMatch(prompt,/UNTRUSTED-ANSWER/)
    if(phase==='counterevidence'){
      const [finding]=JSON.parse(prompt.split('<check_findings>')[1].split('</check_findings>')[0])
      assert.deepEqual(finding.uncovered,[{id:7,quote:required[1].text}])
      return JSON.stringify({reviews:[{line:4,verdict:'defect',evidence:[3,4]}]})
    }
    if(calls===1)return JSON.stringify({issues:[],coverage:[{id:1,assertions:[2],missing:[]},gap]})
    if(calls===2)return JSON.stringify({issues:[],coverage:[gap]})
    assert.match(prompt,/补查一项尚未核验的覆盖要求/)
    assert.doesNotMatch(prompt,/顶层同时返回 issues|Observe the first result/)
    const {constraint}=JSON.parse(prompt.split('<review_validation>')[1].split('</review_validation>')[0])
    assert.match(constraint,/coverage\[0\]\.missing 对应要求 7/)
    return JSON.stringify({coverage:[{id:7,assertions:[4],missing:[{line:4,whole:true}]}]})
  },required)
  assert.equal(calls,4)
  assert.match(findings[0],/未核验要求编号 7/)
})

test('a located negative report with an inexact excerpt challenges the complete frozen requirement once',async()=>{
  const {scenarioReview,hasConfirmedScenarioDefect}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='const first=run()\nassert.ok(first)\nconst copy=read()\nassert.equal(copy,first)'
  const required=[{id:1,text:'Observe the first result'},{id:7,text:'Observe and store the second result'}]
  const gap={id:7,assertions:[4],missing:[{line:4,quote:'UNTRUSTED-ANSWER'},{line:'4',quote:'store'}]}
  for(const verdict of ['defect','uncertain','refuted']){
    const phases=[]
    const findings=await scenarioReview([],source,async(prompt,phase)=>{
      phases.push(phase)
      assert.doesNotMatch(prompt,/UNTRUSTED-ANSWER/)
      if(phase==='coverage')return JSON.stringify({issues:[],coverage:[{id:1,assertions:[2],missing:[]},gap]})
      const rows=JSON.parse(prompt.split('<check_findings>')[1].split('</check_findings>')[0])
      assert.deepEqual(rows,[{line:4,kind:'unobserved-effect',uncovered:[{id:7,quote:required[1].text}]}])
      return JSON.stringify({reviews:[{line:4,verdict,evidence:[3,4]}]})
    },required)
    assert.deepEqual(phases,['coverage','counterevidence'])
    assert.equal(hasConfirmedScenarioDefect(findings),verdict==='defect')
    assert.equal(findings.length,verdict==='refuted'?0:1)
    if(findings.length){
      assert.match(findings[0],/未核验要求编号 7.*Observe and store the second result/)
      assert.doesNotMatch(findings[0],/UNTRUSTED-ANSWER/)
    }
  }
})

test('correcting assertions and refuting another failure on the same line cannot discard a located gap',async()=>{
  const {scenarioReview,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='const first=run()\nassert.ok(first)\nconst copy=read()\nassert.equal(copy,first)'
  const required=[{id:1,text:'Check the result and the stored copy'}]
  const issue={line:4,relatedLine:3,kind:'wrong-order'}
  let coverage=0,reviewed=[]
  const findings=await scenarioReview([],source,async(prompt,phase)=>{
    assert.doesNotMatch(prompt,/unverified passage/)
    if(phase==='coverage'){
      const row=coverage++===0?{id:1,assertions:[0],missing:[{line:4,quote:'unverified passage'}]}:
        {id:1,assertions:[2,4],missing:[]}
      return JSON.stringify({issues:[issue],coverage:[row]})
    }
    const [finding]=JSON.parse(prompt.split('<check_findings>')[1].split('</check_findings>')[0])
    reviewed.push(finding.kind)
    return JSON.stringify({reviews:[{line:4,verdict:finding.uncovered?'defect':'refuted',evidence:[2]}]})
  },required)
  assert.equal(coverage,2)
  assert.deepEqual(reviewed.sort(),['unobserved-effect','wrong-order'])
  assert.equal(findings.length,1)
  assert.match(findings[0],/未核验要求编号 1.*Check the result and the stored copy/)
  for(const gap of [{line:0,quote:'inexact'},{line:4,quote:''},{line:4,quote:12},
    {line:4,quote:'x'.repeat(401)},{line:4,quote:'inexact',whole:false},{line:4},{line:4,quote:'inexact',extra:1}]){
    await assert.rejects(scenarioReview([],source,async(_,phase)=>{
      assert.equal(phase,'coverage')
      return JSON.stringify({issues:[],coverage:[{id:1,assertions:[4],missing:[gap]}]})
    },required),InvalidGeneratedChecks)
  }
})

test('different scenario defects on one assertion are independently reviewed without losing either finding',async()=>{
  const {scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=[
    'export async function runtimeCheck(ctx,assert){',
    '  const first = 1',
    '  const second = 2',
    '  assert.ok(first < second)',
    '}',
  ].join('\n')
  const problems=[{line:4,relatedLine:2,kind:'wrong-order'},{line:4,relatedLine:3,kind:'wrong-scope'}]
  const reviewed=[]
  const result=await scenarioReview(['PUBLIC_REQUIREMENTS'],source,async(prompt,phase)=>{
    if(phase==='coverage')return JSON.stringify({issues:problems})
    assert.equal(phase,'counterevidence')
    const match=/<check_findings>\n([\s\S]*?)\n<\/check_findings>/.exec(prompt)
    assert(match)
    const findings=JSON.parse(match[1])
    assert.equal(findings.length,1)
    reviewed.push(findings[0].kind)
    return JSON.stringify({reviews:[{line:4,verdict:'defect',evidence:[4,findings[0].relatedLine]}]})
  })
  assert.deepEqual(reviewed.sort(),['wrong-order','wrong-scope'])
  assert(result.some(note=>note.includes('wrong-order')))
  assert(result.some(note=>note.includes('wrong-scope')))
  assert.equal(result.length,2)
})

test('scenario review batches independent coverage locations without dropping a finding',async()=>{
  const {scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const requirements=Array.from({length:11},(_,i)=>({id:i+1,text:'Observe required action '+(i+1)}))
  const source=requirements.map(({id})=>'observe('+id+')').join('\n')
  const coverage=requirements.map(({id,text})=>({id,assertions:[],missing:[{line:id,quote:text}]}))
  const batches=[]
  const result=await scenarioReview([],source,async prompt=>{
    const data=prompt.match(/<check_findings>\n(.*)\n<\/check_findings>/)
    if(!data)return JSON.stringify({issues:[],coverage})
    const batch=JSON.parse(data[1])
    const contract=JSON.parse(prompt.match(/<counterevidence_contract>\n(.*)\n<\/counterevidence_contract>/)[1])
    assert.deepEqual(contract,{lines:batch.map(f=>f.line),rowCount:batch.length})
    batches.push(batch.map(f=>f.line))
    assert(batch.every(f=>f.uncovered.length===1&&f.uncovered[0].id===f.line&&!Object.hasOwn(f,'relatedLine')))
    return JSON.stringify({reviews:batch.slice().reverse().map(f=>({line:String(f.line),verdict:'defect',evidence:[f.line]}))})
  },requirements)
  assert.deepEqual(batches.sort((a,b)=>a[0]-b[0]),[[1,2,3,4,5,6,7,8],[9,10,11]])
  assert.equal(result.length,requirements.length)
  assert(result.every((text,i)=>text.includes('未核验要求编号 '+(i+1)+'。')))
  let counterCalls=0
  const firstTwo=requirements.slice(0,2)
  const partial=await scenarioReview([],source,async(prompt,phase)=>{
    if(phase==='coverage')return JSON.stringify({issues:[],coverage:coverage.slice(0,2)})
    const contract=JSON.parse(prompt.match(/<counterevidence_contract>\n(.*)\n<\/counterevidence_contract>/)[1])
    if(!counterCalls++){
      assert.deepEqual(contract,{lines:[1,2],rowCount:2})
      return JSON.stringify({reviews:[
        {line:1,verdict:'defect',evidence:[1,2,3,4,5,6]},
        {line:2,verdict:'refuted',evidence:[0]},
      ]})
    }
    assert.deepEqual(contract,{lines:[2],rowCount:1})
    return JSON.stringify({reviews:[{line:2,verdict:'defect',evidence:[2]}]})
  },firstTwo)
  assert.equal(counterCalls,2)
  assert.equal(partial.length,2)
  assert.match(partial[0],/相关行 1、2、3、4、5、6/)
  assert.match(partial[1],/未核验要求编号 2/)
  const retried=[]
  let joinedCalls=0
  const separated=await scenarioReview([],source,async(prompt,phase)=>{
    if(phase==='coverage')return JSON.stringify({issues:[],coverage:coverage.slice(0,2)})
    const contract=JSON.parse(prompt.match(/<counterevidence_contract>\n(.*)\n<\/counterevidence_contract>/)[1])
    if(contract.rowCount===2){
      joinedCalls++
      return JSON.stringify({reviews:[]})
    }
    assert.match(prompt,/<review_validation>/)
    retried.push(contract.lines[0])
    return JSON.stringify({reviews:[{line:contract.lines[0],verdict:'defect',evidence:contract.lines}]})
  },firstTwo)
  assert.equal(joinedCalls,2)
  assert.deepEqual(retried.sort(),[1,2])
  assert.equal(separated.length,2)
})

test('scenario review can cite every real assertion in a long requirement and identifies malformed references',async()=>{
  const {scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const required=[{id:1,text:'Observe all the independent actions in this requirement'}]
  const source=Array.from({length:21},(_,i)=>'assert.ok(action'+i+')\n').join('\n')
  const lines=Array.from({length:21},(_,i)=>i*2+1)
  const result=assertions=>JSON.stringify({issues:[],coverage:[{id:1,assertions,missing:[]}]})
  for(const [bad,message] of [
    [[...lines,2],'本次有 22 项'],
    [[...lines.slice(0,-1),2],'无效数组下标：20'],
    [[...lines.slice(0,-1),lines[0]],'重复行号：1'],
    [[...lines.slice(0,-1),'reviewer-private'],'无效数组下标：20'],
  ]){
    const prompts=[],replies=[result(bad),result(lines)]
    assert.deepEqual(await scenarioReview([],source,async prompt=>{
      prompts.push(prompt)
      const match=prompt.match(/<check_scenarios>\n(.*)\n<\/check_scenarios>/)
      assert.deepEqual(JSON.parse(match[1]).map(row=>row.line),lines)
      assert(JSON.parse(match[1]).every(row=>row.source.startsWith('assert.ok(')))
      return replies.shift()
    },required),[])
    assert.equal(prompts.length,2)
    assert(prompts[1].includes('coverage[0].assertions') && prompts[1].includes(message))
    assert.doesNotMatch(prompts.join(''),/reviewer-private/)
  }
})

test('review retries identify blank citations and return only the current observation after splitting',async()=>{
  const {scenarioReview,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='prepare()\na()\n\nb()\nc()\nd()\ne()'
  const issues=[2,4].map(line=>({line,relatedLine:1,kind:'wrong-order'}))
  const observations=new Map([[2,[1,3,5]],[4,[6,'private-review',999999,7,6]]])
  const corrected=new Set()
  let combined=0
  const results=await scenarioReview([],source,async(prompt,phase)=>{
    if(phase==='coverage')return JSON.stringify({issues})
    assert.doesNotMatch(prompt,/private-review|999999/)
    const {lines}=JSON.parse(prompt.split('<counterevidence_contract>')[1].split('</counterevidence_contract>')[0])
    if(lines.length===2){
      combined++
      return JSON.stringify({reviews:lines.map(line=>({line,verdict:'defect',evidence:observations.get(line)}))})
    }
    const [line]=lines
    const {constraint}=JSON.parse(prompt.split('<review_validation>')[1].split('</review_validation>')[0])
    assert.match(constraint,/reviews\[0\]\.evidence/)
    if(line===2){
      assert.match(constraint,/疑点主行 2.*空行的下标：1.*上轮可定位的行号：1、5/)
      assert.doesNotMatch(constraint,/疑点主行 4|重复行号/)
    }else{
      assert.match(constraint,/疑点主行 4.*格式或范围.*重复行号：6.*上轮可定位的行号：6、7/)
      assert.doesNotMatch(constraint,/疑点主行 2|空行的下标/)
    }
    corrected.add(line)
    return JSON.stringify({reviews:[{line,verdict:'defect',evidence:[line,1]}]})
  })
  assert.equal(combined,2)
  assert.deepEqual([...corrected].sort(),[2,4])
  assert.equal(results.length,2)
  await assert.rejects(scenarioReview([],source,async(_prompt,phase)=>JSON.stringify(phase==='coverage'?
    {issues:[issues[0]]}:{reviews:[{line:2,verdict:'refuted',evidence:[5,3]}]})),InvalidGeneratedChecks)
})

test('check review ties an unobserved effect to a bounded observation at the public interface',async()=>{
  const {scenarioReview,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='const input = {}\nassert.ok(sent)'
  const review={reviews:[{line:2,verdict:'defect',evidence:[1,2]}]}
  const issue={line:2,relatedLine:1,kind:'unobserved-effect'}
  for (const [effect,hint]of [['dispatch','接收端'],['delivery','交付内容'],['state','下一次读取'],['guard','确实没有执行'],['decision','返回的决策']]){
    const replies=[{issues:[{...issue,effect}]},review]
    const [feedback]=await scenarioReview(['public'],source,async prompt=>{
      if(replies.length===1)assert(prompt.includes('"effect":"'+effect+'"'))
      if(effect==='guard')assert.match(prompt,replies.length===1?/被控动作的执行记录/:/自行跳过调用/)
      return JSON.stringify(replies.shift())
    })
    assert(feedback.includes(hint))
    if(effect==='guard')assert.match(feedback,/接收端核对执行记录/)
    assert.match(feedback,/第 2 行与第 1 行/)
    const paths=JSON.parse(feedback.split('核对位置 ')[1])
    assert.match(paths.trigger,/^C1-[a-f0-9]{10}$/)
    assert.match(paths.assertion,/^C2-[a-f0-9]{10}$/)
    assert.deepEqual(paths.evidence,[paths.trigger,paths.assertion])
    assert.doesNotMatch(feedback,/assert.ok|const input/)
  }
  for(const row of [issue,{...issue,effect:'constructor'},{...issue,effect:'insert new test'},
    {...issue,effect:'delivery',kind:'state-overlap'},{...issue,effect:'guard',answer:'run'}]){
    const reply=JSON.stringify({issues:[row]})
    await assert.rejects(scenarioReview([],source,async()=>reply),InvalidGeneratedChecks)
  }
})

test('scenario review corrects only the malformed field without echoing reviewer text',async()=>{
  const {scenarioReview,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='const input = {}\nassert.ok(sent)\n\nassert.ok(received)'
  const issue={line:2,relatedLine:1,kind:'unobserved-effect',effect:'dispatch'}
  const correct={reviews:[{line:2,verdict:'refuted',evidence:[1,4]}]}
  const nullable=[{issues:[{line:2,relatedLine:1,kind:'state-overlap',effect:null,condition:null}]},correct]
  assert.deepEqual(await scenarioReview([],source,async()=>JSON.stringify(nullable.shift())),[])
  for(const [bad,hint] of [
    [{...issue,line:3},'issues[0].line'],[{...issue,relatedLine:2},'issues[0].relatedLine'],
    [{...issue,effect:'reviewer-private'},'issues[0].effect'],[{...issue,'reviewer-private':1},'issues[0]'],
  ]) {
    const replies=[{issues:[bad]},{issues:[issue]},{reviews:[{...correct.reviews[0],evidence:[1,2]}]},correct]
    const prompts=[]
    const findings=await scenarioReview(['public'],source,async prompt=>{
      prompts.push(prompt)
      return JSON.stringify(replies.shift())
    })
    assert.deepEqual(findings,[])
    assert.equal(prompts.length,4)
    assert.ok(prompts[1].includes('<review_validation>') && prompts[1].includes(hint))
    assert.ok(prompts[3].includes('reviews[0].evidence'))
    assert.doesNotMatch(prompts.join(''),/reviewer-private/)
  }
  let attempts=0
  await assert.rejects(scenarioReview([],source,async()=>{
    attempts++
    return JSON.stringify({issues:[{...issue,effect:'reviewer-private'}]})
  }),error=>error instanceof InvalidGeneratedChecks && error.message.includes('issues[0].effect') &&
    !error.message.includes('reviewer-private'))
  assert.equal(attempts,2)
})

test('scenario review preserves explicit missing actions through line-format corrections',async()=>{
  const {scenarioReview,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='const input = {}\nassert.ok(sent)\n\nassert.ok(received)'
  const required=[{id:1,text:'Dispatch the request to its intended receiver'}]
  const missing={quote:required[0].text,line:'2'}
  const first={issues:[],coverage:[{id:1,assertions:['invalid range'],missing:[missing]}]}
  const corrected={issues:[],coverage:[{id:1,assertions:['4'],missing:[]}]}
  const replies=[first,corrected,{reviews:[{line:'2',verdict:'defect',evidence:['4']}]}]
  const result=await scenarioReview([],source,async(prompt,phase)=>{
    if(phase==='counterevidence'){
      const [finding]=JSON.parse(prompt.match(/<check_findings>\n(.*)\n<\/check_findings>/)[1])
      assert.deepEqual(finding,{line:2,kind:'unobserved-effect',uncovered:[{id:1,quote:required[0].text}]})
    }
    return JSON.stringify(replies.shift())
  },required)
  assert.equal(replies.length,0)
  assert.match(result[0],/未核验要求编号 1/)
  assert.match(result[0],/对照第 2 行/)
  const whole={issues:[],coverage:[{id:1,assertions:[4],missing:[{line:2,whole:true}]}]}
  const entire=[whole,{reviews:[{line:2,verdict:'defect',evidence:[4]}]}]
  const full=await scenarioReview([],source,async(prompt,phase)=>{
    if(phase==='counterevidence'){
      const [finding]=JSON.parse(prompt.match(/<check_findings>\n(.*)\n<\/check_findings>/)[1])
      assert.deepEqual(finding.uncovered,[{id:1,quote:required[0].text}])
    }
    return JSON.stringify(entire.shift())
  },required)
  assert.match(full[0],/Dispatch the request to its intended receiver/)
  const repeated={issues:[],coverage:[{id:1,assertions:[4],missing:[
    {line:2,whole:true},{line:2,quote:required[0].text},{line:4,quote:required[0].text},
  ]}]}
  const repeatedReplies=[repeated,{reviews:[
    {line:2,verdict:'defect',evidence:[4]},
    {line:4,verdict:'refuted',evidence:[2]},
  ]}]
  const uniqueFeedback=await scenarioReview([],source,async(prompt,phase)=>{
    if(phase==='counterevidence'){
      const findings=JSON.parse(prompt.match(/<check_findings>\n(.*)\n<\/check_findings>/)[1])
      assert.equal(findings.length,2)
      assert.deepEqual(findings.map(row=>row.line),[2,4])
      for(const row of findings)assert.deepEqual(row.uncovered,[{id:1,quote:required[0].text}])
    }
    return JSON.stringify(repeatedReplies.shift())
  },required)
  assert.equal(uniqueFeedback.length,1)
  assert.match(uniqueFeedback[0],/对照第 2 行/)
  await assert.rejects(scenarioReview([],source,async()=>JSON.stringify({
    issues:[],coverage:[{id:1,assertions:[4],missing:[{line:2,whole:true,quote:required[0].text}]}],
  }),required),InvalidGeneratedChecks)
  await assert.rejects(scenarioReview([],source,async()=>JSON.stringify({
    issues:[{line:2,kind:'wrong-order'}],coverage:[{id:1,assertions:[4],missing:[]}],
  }),required),InvalidGeneratedChecks)
  await assert.rejects(scenarioReview([],source,async()=>JSON.stringify({
    issues:[],coverage:[{id:1,assertions:[4,'4'],missing:[]}],
  }),required),InvalidGeneratedChecks)
})

test('agent cleanup preflight checks owned handle lifetimes in self-tests and independent checks',async()=>{
  const {checkModuleSyntax}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const {moduleReferenceIssues}=await import('../commands/create/paper2plugin/module-references.ts')
  const source=[
    'export async function runtimeCheck(host, a) {',
    '  const owned = await host.agents.create({sessionId:"one"})',
    '  try { a.ok(owned.agent) } finally {',
    '    await owned.agent.close()',
    '  }',
    '}',
  ].join('\n')
  for(const kind of ['tests.mjs','checks.mjs']){
    await assert.rejects(checkModuleSyntax(kind,source),/line 4: .*owned\.dispose\(\)/)
    await checkModuleSyntax(kind,source.replace('owned.agent.close','owned.dispose'))
    const resumed=source.replace('agents.create({sessionId:"one"})','agents.resume({id:"one"})')
    await assert.rejects(checkModuleSyntax(kind,resumed.replace('agent.close','agent.dispose')),/owned\.dispose\(\)/)
    await assert.rejects(checkModuleSyntax(kind,resumed.replace('agent.close','agent.release')),/owned\.dispose\(\)/)
    await assert.rejects(checkModuleSyntax(kind,source.replace('owned.agent.close()','host.agents.release(owned.agent)')),/no release method/)
  }
  const repairs=[]
  assert.equal(moduleReferenceIssues(source,'checks',new Map(),[],repairs).size,1)
  assert.deepEqual(repairs,[])
  for(const other of [
    source.replace('export ', ''),
    source.replace('runtimeCheck','simulate'),
    source.replace('await host.agents.create','host.agents.create'),
    source.replace('await host.agents.create','await host.agents.get'),
    source.replace('const owned','let owned').replace('a.ok(owned.agent)','owned = a.fixture'),
    source.replace('a.ok(owned.agent)','owned.agent.close = a.cleanup'),
    source.replace('a.ok(owned.agent)','const alias = owned'),
    source.replace('const owned =','host.agents = a.fixture; const owned ='),
    source.replace('await owned.agent.close()', 'const owned = a.fixture; await owned.agent.close()'),
  ])for(const mode of ['module','checks'])assert.equal(moduleReferenceIssues(other,mode).size,0,other)
})

test('agent cleanup follows a single host handle and preserves the entire check',async()=>{
  const {invocationReview,verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=[
    'export async function runtimeCheck(host, assert) {',
    '  let created = null',
    '  try {',
    '    created = await host.agents.create({sessionId:"isolated"})',
    '    assert.ok(created.agent)',
    '  } finally {',
    '    if (created?.agent) await host.agents.release(created.agent)',
    '  }',
    '}',
    'export async function integrationCheck(ctx, assert, {runTask}) {',
    '  assert.ok(await runTask({prompt:"ping",responses:["ok"]}))',
    '}',
  ].join('\n')
  const revise=s=>s.replace('host.agents.release(created.agent)','created.dispose()')
  const api=invocationReview(source,[])
  assert.deepEqual(api.verify(revise(source),7),[{line:7,kind:'agent-dispose'}])
  await assert.rejects(verifyChecksSyntax(source),/no release method/)
  await verifyChecksSyntax(revise(source))
  assert.throws(()=>api.verify(revise(source),4),/disputed line/)
  assert.throws(()=>api.verify(revise(source).replace('created.dispose','another.dispose'),7))
  assert.throws(()=>api.verify(revise(source).replace('created.agent)','true)'),7))
  assert.throws(()=>api.verify(revise(source).replace('created.dispose()','created.dispose(true)'),7))
  const resumed=source.replace('let created = null','').replace('created = await host.agents.create','const created = await host.agents.resume')
    .replace('  try {','  {').replace('  } finally {','')
  assert.equal(invocationReview(resumed,[]).verify(revise(resumed))[0].kind,'agent-dispose')
  for(const other of [
    source.replace('created = await host.agents.create','created = await fake.agents.create'),
    source.replace('created = await host.agents.create','created = host.agents.create'),
    source.replace('assert.ok(created.agent)','created = fallback'),
    source.replace('assert.ok(created.agent)','const alias = created'),
    source.replace('assert.ok(created.agent)','created.agent = other'),
    source.replace('assert.ok(created.agent)','created.dispose = fake'),
    source.replace('let created = null','host.agents = custom; let created = null'),
    source.replace('release(created.agent)','release(fixture.agent)'),
    source.replace('release(created.agent)','release(created.agent, other)'),
    source.replace('await host.agents.release','host.agents.release'),
    source.replace('if (created?.agent)','const created = fixture; if (created?.agent)'),
  ])assert.equal(invocationReview(other,[]),undefined)
})

test('tool-call argument diagnostics follow the injected runTask event and preserve the assertion',async()=>{
  const {invocationReview,verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=[
    'export async function runtimeCheck(ctx, assert) { assert.ok(ctx) }',
    'export async function integrationCheck(ctx, assert, {runTask:send}) {',
    "  const response = await send({prompt:'original',responses:['same']})",
    "  const call = response.events.find(e => e.type === 'tool/call' && e.data.name === 'lookup')",
    "  assert.deepEqual(call.data.arguments?.action, 'read')",
    '}',
  ].join('\n')
  const revise=s=>s.replace('call.data.arguments','JSON.parse(call.data.arguments)')
  const api=invocationReview(source,[])
  assert.deepEqual(api.verify(revise(source),5),[{line:5,kind:'event-arguments'}])
  await verifyChecksSyntax(revise(source),[])
  await assert.rejects(verifyChecksSyntax(source,[]),/JSON text/)
  for(const changed of [revise(source).replace("'read'","'write'"),revise(source).replace('?.action','?.other'),
      source.replace('call.data.arguments','JSON.parse(fixture)'),revise(source).replace('JSON.parse','parse')])
    assert.throws(()=>api.verify(changed,5))
  for(const other of [
    source.replace('tool/call','tool/result'), source.replace('&&','||'),
    source.replace('const response','let response'),source.replace('= await send','= await local'),
    source.replace('?.action','.length'),source.replace('const call','let call'),
    source.replace('call.data.arguments?.action','response.events.length'),
    source.replace('assert.deepEqual','const JSON = ctx; assert.deepEqual'),
    source.replace('assert.deepEqual','call.data.arguments = {}; assert.deepEqual'),
    source.replace('assert.deepEqual','const captured = call.data; assert.deepEqual'),
    source.replace('const call =','response.events = []; const call ='),
    source.replace('assert.deepEqual','Object.assign(call.data, {}); assert.deepEqual'),
    source.replace('assert.deepEqual','Object.defineProperty(JSON, "parse", {}); assert.deepEqual'),
    source.replace("e.data.name === 'lookup'", "(e.data.arguments = {})"),
  ])assert.equal(invocationReview(other,[]),undefined)
})

test('independent check diagnostics bind a proposed API erratum to exact source spans',async()=>{
  const {invocationReview,verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const module=body=>'export async function runtimeCheck(ctx, assert) { assert.ok(ctx) }\n'+
    'export async function integrationCheck(ctx, test, {runTask:send,role:tag}) {\n'+body+'\n}'
  const verify=(before,after)=>invocationReview(module(before),['orchestration']).verify(module(after),3)
  for(const [body,from,to,kind] of [
    ["await send({responses:['same'],promt:'original'})",'promt','prompt','task-argument'],
    ["if(tag==='stale') test.ok(ctx.ready)","'stale'","'orchestration'",'dispatch'],
    ["test.match(ctx.output, 'fixed text')","'fixed text'",'/fixed text/','literal-pattern'],
    ["test.ok(ctx.ready === 'function' && ctx.ready())",'ctx.ready','typeof ctx.ready','method-type'],
    ['const id=Date.randomUUID()','Date','globalThis.crypto','builtin-receiver'],
    ['const label=Math.random().toSting(16)','toSting','toString','method-name'],
    ['const label=`sample-${Date.getNow()}`','getNow','now','method-name'],
    ['const label=`sample-${Math.getRandom()}`','getRandom','random','method-name'],
  ]){
    const after=body.replace(from,to)
    assert.deepEqual(verify(body,after),[{kind,line:3}])
    await verifyChecksSyntax(module(after),['orchestration'])
    assert.throws(()=>verify(body,after+'; test.ok(true)'),/unapproved changes/)
    assert.throws(()=>verify(body,after.replace(/^/,' ')),/changed check|unapproved changes/)
    assert.throws(()=>invocationReview(module(body),['orchestration']).verify(module(after),1),/disputed line/)
  }
  const first="await send({promt:'original',responses:['same']})"
  const multiline="await send({\n responses:['same'],\n promt:'original'\n})"
  const corrected=multiline.replace('promt','prompt')
  const outer=invocationReview(module(multiline),['orchestration'])
  assert.deepEqual(outer.diagnostics.locations,[{line:5,callLine:3,kind:'task-argument',token:'promt'}])
  for(const at of [3,5])assert.deepEqual(outer.verify(module(corrected),at),[{line:5,kind:'task-argument'}])
  for(const at of [4,6])assert.throws(()=>outer.verify(module(corrected),at),/disputed line/)
  assert.throws(()=>outer.verify(module(corrected.replace('same','other')),3))
  assert.throws(()=>verify(multiline+'\n'+first,multiline+'\n'+first.replace('promt','prompt')),/disputed line/)
  const source=first+'\n'+first, valid=source.replaceAll('promt','prompt')
  assert.equal(verify(source,valid).length,2)
  for(const change of [valid.replace('original','different'),valid.replace('same','other'),valid.replace('prompt','notPrompt')])
    assert.throws(()=>verify(source,change))
  for(const expression of [
    "function local(send){send({promt:'x',responses:[]})}",
    "function local(tag){return tag==='other'}",
    'function local(Date){return Date.randomUUID()}',
    'function local(Math){return Math.random().toSting(16)}',
    'function local(Date){const id=`r-${Date.getNow()}`}',
    'const predicate=Date.getNow()',
    'const label=`r-${Date.getNow(1)}`',
    'const label=`r-${Date.getUTC()}`',
    'const label=tag`r-${Date.getNow()}`',
    'const label=`r-${Date.anythingElse()}`',
    'const label=`r-${Date.getNow()===0}`',
    'const label=`r-${Date?.getNow()}`',
    'const probe=Date.getNow; const label=`r-${Date.getNow()}`',
    "test.match(ctx.output,'a.b')", "await send({...ctx.options, responses:[]})",
  ])assert.equal(invocationReview(module(expression),['orchestration']),undefined,expression)
  assert.deepEqual(lintChecksHostApi("const runTask=()=>{}; runTask({input:'x'})"),[])
  assert.deepEqual(lintChecksHostApi("const note='runTask({input:42})'"),[])
  assert.match(lintChecksHostApi("await runTask({responses: [], input:'x'})").join(),/prompt/)
})

test('review of a host assertion type binds the injected argument and changes just the literal',async()=>{
  const {invocationReview,verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const wrap=line=>[
    'export async function runtimeCheck(host,a){',line,'a.equal(host.value,3)}',
    'export async function integrationCheck(host,a,{runTask:run}){',
    'const result=await run({prompt:"x",responses:["done"]});a.ok(result.events.length)}'
  ].join('\n')
  const before=wrap("a.ok(a && typeof a === 'object','assert required')")
  const after=before.replace("'object'","'function'")
  const api=invocationReview(before,[])
  assert.deepEqual(api.verify(after,2),[{line:2,kind:'assert-type'}])
  await verifyChecksSyntax(after)
  assert.throws(()=>api.verify(after,3))
  for(const changed of [after.replace('===','!=='),after.replace('3','4'),after.replace('assert required','message'),
    after.replace('typeof a','typeof host'),after.replace("'function'",'"function"'),after.replace("a && ","")])
    assert.throws(()=>api.verify(changed))
  for(const other of [
    "a.ok(typeof host === 'object')","a.ok(typeof a !== 'object')","a.ok(typeof a == 'object')",
    "a.ok(typeof a === 'function'||typeof a === 'object')","a.ok(!(typeof a === 'object'))",
    "function f(a){a.ok(typeof a==='object')} f({})","host.ok(typeof a === 'object')"
  ])assert.equal(invocationReview(wrap(other),[]),undefined)
})

test('independent checks validate known Context subscription and private scope access',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {moduleReferenceIssues}=await import('../commands/create/paper2plugin/module-references.ts')
  const source=[
    'function inspect(host, agent) { return [host.root.scope, agent?.ctx?.scope] }',
    'export async function runtimeCheck(host, assert) { assert.ok(host.on("agent/pre-step")) }',
    'export async function integrationCheck(host, assert, {runTask:run}) {',
    '  await run({prompt:"task",responses:["done"],before:agent=>inspect(host,agent)})',
    '}',
  ].join('\n')
  const issues=[...moduleReferenceIssues(source,'checks').values()].join('\n')
  assert.match(issues,/line 2: DSH Context\.on\(name, listener\)/)
  assert.equal((issues.match(/protected host state/g)??[]).length,2)
  await assert.rejects(verifyChecksSyntax(source),/protected host state|registers a listener/)
  const valid=source.replace('host.root.scope, agent?.ctx?.scope','host.tools.definitions(), agent.id')
    .replace('host.on("agent/pre-step")','host.on("agent/pre-step",()=>{})')
  await verifyChecksSyntax(valid)
  const fixture=source.replace('host.root.scope, agent?.ctx?.scope','({root:{scope:1}}).root.scope, ({ctx:{scope:2}}).ctx.scope')
    .replace('host.on("agent/pre-step")','({on(name){return name}}).on("agent/pre-step")')
  await verifyChecksSyntax(fixture)
})

test('a native request can recover missing display metadata without changing a command or a negative assertion',async()=>{
  const {invocationReview,verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const script=`export async function runtimeCheck(host, check) {
  const token = 'req'
  const batch = await host.tools.execute({
    calls: [{type: 'tool-call', name: 'bash', id: token, arguments: JSON.stringify({ command: "printf ok" })}]
  })
  const hit = batch.results.find(r => r.callId === token)
  check.ok(hit)
  const value = hit.result
  check.strictEqual(value.isError, false)
}
export async function integrationCheck() {}`
  const api=invocationReview(script,[])
  const amend=`, description: "Print the stored test value"`
  const amended=script.replace('"printf ok"','"printf ok"'+amend)
  assert.deepEqual(api.verify(amended,3),[{kind:'tool-metadata',line:4}])
  assert.equal(api.diagnostics.locations[0].assertionLine,9)
  const pwsh=s=>s.replace('bash','pwsh')
  assert.deepEqual(invocationReview(pwsh(script),[]).verify(pwsh(amended),4),[{kind:'tool-metadata',line:4}])
  const file=script.replace('bash','read').replace('command: "printf ok"','path: "input.txt"')
  await assert.rejects(verifyChecksSyntax(file),/Native read requires file_path/)
  assert.equal(invocationReview(file,[]),undefined)
  await verifyChecksSyntax(file.replace('isError, false','isError, true'))
  await verifyChecksSyntax(file.replace('path:','file_path:'))
  assert.throws(()=>api.verify(amended,9))
  await assert.rejects(verifyChecksSyntax(script),/Native bash needs a nonempty description/)
  await verifyChecksSyntax(amended)
  for(const other of [
    amended.replace('printf ok','printf changed'),amended.replace('isError, false','isError, true'),
    amended.replace(amend,', description: token'),amended.replace(amend,', description: " "'),
    amended.replace(amend,amend+', env: {}'),amended.replace(amend,amend+amend),
    amended.replace('id: token','id: "override"'),amended.replace('bash','custom')
  ])assert.throws(()=>api.verify(other))
  for(const other of [
    script.replace('isError, false','isError, true'),script.replace('isError','blocked'),
    script.replace('bash','custom'),script.replace('host.tools','fixture.tools'),
    script.replace('check.strictEqual','fixture.strictEqual'),
    script.replace('const token','const JSON = host.fixture\n  const token'),
    script.replace('calls:','toolSet: [], calls:'),script.replace('command:','...host.input, command:'),
    script.replace('const hit = batch','const hit = fixture'),
    script.replace('value.isError','fixture.isError'),
  ])assert.equal(invocationReview(other,[]),undefined,other)
})

test('native preflight distinguishes host calls from local functions and injected assertion fallbacks',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {pluginInjectionIssue}=await import('../commands/create/paper2plugin/module-references.ts')
  const script=(check,task='')=>[
    'export async function runtimeCheck(host,a){'+check+'}',
    'export async function integrationCheck(host,a,{runTask:run}){'+task+'}',
  ].join('\n')
  const plugin=body=>'export const inject=["agents","tools"];export function apply(host){'+body+'}'
  for(const [body,message] of [
    ['await host.agents.resume({sessionId:"one"})',/resumeSessionId/],
    ['const f=host.tools.guard; f(()=>{})',/detached tools.guard/],
    ['host.systemPrompt.section({name:"x",order:1,content:()=>"x"})',/require text/],
    ['host.systemPrompt.context({name:"x",order:1,text:async()=>"x"})',/synchronous provider/],
  ]){
    await assert.rejects(verifyChecksSyntax(script(body)),message)
    assert.match(pluginInjectionIssue(plugin(body.replace('await ',''))),message)
  }
  await assert.rejects(verifyChecksSyntax(script("a.ok(a && typeof a === 'object')")),/node:assert.*callable/)
  for(const body of [
    "a.ok(typeof a==='function' || typeof a==='object')",
    "const local={}; a.ok(typeof local==='object')",
    'host.agents.create({sessionId:"one"});host.agents.resume({resumeSessionId:"two"})',
    'host.agents.resume({sessionId:"one", ...host.options})',
    'const f=host.tools.guard.bind(host.tools); f(()=>{})',
    'const f=host.tools.guard; f.call(host.tools,()=>{})',
    'host.systemPrompt.section({name:"x",order:1,text:ctx=>ctx.agent?"ready":""})',
    'host.systemPrompt.context({name:"x",order:1,...host.options})',
    'function helper(host){const f=host.tools.guard;f();host.agents.resume({sessionId:"one"})}',
  ]){
    await verifyChecksSyntax(script(body))
    assert.equal(pluginInjectionIssue(plugin(body)),undefined)
  }
})

test('host checks distinguish live Agents from fabricated identities and reused session creation',async()=>{
  const {moduleReferenceIssues,pluginInjectionIssue}=await import('../commands/create/paper2plugin/module-references.ts')
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const script=body=>'export async function runtimeCheck(host,a){\n'+body+'\n}\nexport async function integrationCheck(){}'
  const acquire=(name,value)=>'const '+name+'=await host.agents.create({sessionId:'+value+'});'
  const unique=acquire('one','id')
  const two=acquire('two','id')
  for(const [body,message] of [
    ['const id=crypto.randomUUID();\n'+unique+'\na.ok(one.agent);\n'+two,/line 5: .*reuses the sessionId from line 3/],
    [acquire('one','"s"')+acquire('two','"s"'),/Each new Agent needs a unique session/],
    ['const id="s";try{'+unique+two+'}finally{}',/reuses the sessionId/],
    [acquire('one','""'),/non-empty sessionId/],
    ['await host.tools.execute({calls:[],agent:{session:{id:"s"}}})',/live Agent for session scope/],
  ]){
    const sites=[]
    for(const mode of ['checks','module'])
      assert.match([...moduleReferenceIssues(script(body),mode,new Map(),[],sites).values()].join(' '),message)
    assert.deepEqual(sites,[])
    await assert.rejects(verifyChecksSyntax(script(body)),message)
  }
  const stub='host.tools.execute({agent:{session:{id:"s"}}})'
  assert.match(pluginInjectionIssue('export const inject=["tools"];export function apply(host){'+stub+'}'),/live Agent/)
  for(const body of [
    'const id=crypto.randomUUID();'+unique+acquire('two','crypto.randomUUID()'),
    'let id="a";'+unique+'id="b";'+two,
    'const id="a";'+unique+'{const id="b";'+two+'}',
    'const id="a";'+unique+'await one.dispose();'+two,
    'const id="a";'+unique+'try{'+two+'}catch(e){a.ok(e)}',
    'const id="a";'+unique+'await a.rejects(()=>host.agents.create({sessionId:id}))',
    'const id="a";'+unique+'const two=await host.agents.create({sessionId:id,...host.options})',
    'const id="a";'+unique+'await host.tools.execute({agent:one.agent})',
    'function local(host){'+stub+'}',
    'await host.tools.execute({agent:{session:{id:"s"},...host.options}})',
  ])await verifyChecksSyntax(script(body))
})

test('field spelling in repeated fixture shapes is review evidence only and never a check edit',async()=>{
  const {independentCheckContext,fixtureFieldHints,moduleReferenceIssues}=await import('../commands/create/paper2plugin/module-references.ts')
  const {scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const repeated="const a={envelope:{type:1, id:'sample-value'}}\nconst b={'envelope':{id:5,type:2}}\n"
  for(const name of ['envlope','enveloppe','envelxpe','enveolpe']){
    const code=repeated+'const c={'+name+':{id:3,type:1}}'
    const hints=fixtureFieldHints(code)
    assert.equal(hints.length,1)
    assert(hints[0].includes('line 3: '+name+' and envelope (lines 1, 2)'))
    assert.doesNotMatch(hints[0],/sample-value/)
    assert.deepEqual(independentCheckContext(code,'unknown').locations.fieldHints,hints)
    const edits=[]
    moduleReferenceIssues(code,'checks',new Map(),[],edits)
    assert.deepEqual(edits,[])
    assert.deepEqual(await scenarioReview([],code,async prompt=>{
      assert.match(prompt,/<fixture_field_hints>.*envelope/s)
      return '{"issues":[]}'
    }),[])
  }
  for(const source of [
    'const c={envlope:{id:3,type:1},envelope:null}',
    'const c={envlope:{id:3,label:4}}',
    'const c={envlope:{id:3,...base}}',
    'const c={envlope:makeShape()}',
    'const c={[envlope]:{id:3,type:1}}',
    'const c={envlope:{id:3,type:1}}\nconst d={envlope:{id:5,type:4}}',
    'const c={envlope:{id:3,type:1}}\nconst d={envxlope:{id:2,type:1}}\nconst e={envxlope:{type:3,id:1}}',
    'const c={envelope:{id:3,type:4}}',
    '%%%',
  ])assert.deepEqual(fixtureFieldHints(repeated+source),[])
})

test('method case on a tool value is review evidence only and cannot authorize a check edit',async()=>{
  const {independentCheckContext,methodCaseHints,moduleReferenceIssues}=await import('../commands/create/paper2plugin/module-references.ts')
  const {scenarioReview}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const code="export function runtimeCheck(ctx,assert) {\n  assert.ok(ctx.list.indexof('a') < ctx.list.indexof('b'))\n}"
  const hints=methodCaseHints(code)
  assert.equal(hints.length,1)
  assert.match(hints[0],/line 2: indexof\(\).*indexOf\(\)/)
  assert.deepEqual(independentCheckContext(code,'unknown').locations.methodHints,hints)
  const edits=[]
  moduleReferenceIssues(code,'checks',new Map(),[],edits)
  assert.deepEqual(edits,[])
  assert.deepEqual(await scenarioReview([],code,async prompt=>{
    assert.match(prompt,/<method_case_hints>.*indexOf\(\)/s)
    return '{"issues":[]}'
  }),[])
  for(const text of [
    "const custom={indexof(){}};custom.indexof()",
    'class Foo{indexof(){}} new Foo().indexof()',
    'x.indexof=()=>1;x.indexof()',
    'value.indexof?.(item)',"const s='v.indexof()'","row.values.indexOf(2)"
  ])assert.deepEqual(methodCaseHints(text),[])
  assert.match(methodCaseHints("row.label.tolowercase()")[0],/toLowerCase/)
})

test('non-JSON property hints name only current positions and ignore shadowed globals and render failures',async()=>{
  const {nativeToolOutputHint}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const script='const value={x:undefined,\ny:NaN,z:-0,b:45n,choice:void 0}\nfunction f(undefined){return {n:undefined}}'
  const failure='INVALID_TOOL_OUTPUT: value is not lossless JSON'
  const {reviewSites}=nativeToolOutputHint(failure,script)
  assert.deepEqual(reviewSites[0],{line:1,column:16,kind:'undefined'})
  assert.deepEqual(reviewSites.map(s=>s.kind),['undefined','NaN','-0','BigInt','undefined'])
  assert.equal(nativeToolOutputHint('INVALID_TOOL_OUTPUT: output.render failed',script).reviewSites,undefined)
  assert.deepEqual(nativeToolOutputHint(failure,'const {x:unused}={};const ignored="undefined"').reviewSites,[])
  assert.deepEqual(nativeToolOutputHint(failure,'const broken = {').reviewSites,[])
  assert.equal(nativeToolOutputHint('assertion error',script),undefined)
})

test('integration event predicates use turn numbers and user message content blocks from real task events',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const {eventPredicateHints,independentCheckContext}=await import('../commands/create/paper2plugin/module-references.ts')
  const code=[
    'function text(m){return m?.content?.length}',
    'function observed(rows){return rows.some(e=>e?.type==="turn/start" && Boolean(text(e?.data?.message)))}',
    'export async function runtimeCheck(host,a){a.ok(host)}',
    'export async function integrationCheck(host,a,{runTask:run}){',
    'const trial=await run({prompt:"p",responses:["ok"]});',
    'const found=trial.events.filter(e=>e && e.type==="user/message" && typeof e.data?.content==="string");',
    'a.ok(observed(trial.events));a.ok(found.length);}',
  ].join('\n')
  const hints=eventPredicateHints(code)
  assert.equal(hints.length,2)
  assert.match(hints.join(' '),/line 6: user\/message\.data\.content.*ContentBlock/)
  assert.deepEqual(independentCheckContext(code,'unknown').locations.eventHints,hints)
  const blocks=code.replace('typeof e.data?.content==="string"','Array.isArray(e.data?.content)')
  assert.match(eventPredicateHints(blocks).join(' '),/line 2: turn\/start\.data.*turn number/)
  await verifyChecksSyntax(code.replace('a.ok(observed','a.ok(!observed').replace('a.ok(found.length)','a.equal(found.length,0)'))
  for(const example of [
    blocks.replace('Boolean(text(e?.data?.message))','Number.isInteger(e?.data?.turn)'),
    blocks.replace('turn/start','tool/result'),
    blocks.replace('a.ok(observed','observed([]); a.ok(observed'),
    code.replaceAll('trial.events','[{type:"user/message",data:{content:"text"}}]'),
  ]){
    await verifyChecksSyntax(example)
    assert.deepEqual(eventPredicateHints(example),[])
  }
})

test('event hints distinguish a consumed host result from notifications and unrelated objects',async()=>{
  const {eventPredicateHints,independentCheckContext}=await import('../commands/create/paper2plugin/module-references.ts')
  const task=body=>'export async function integrationCheck(host,a,{runTask}){\n'+body+'\n}'
  const src=task('const result=await host.emit("PRIVATE_TOPIC", "PRIVATE_VALUE");a.ok(result);\n'+
    'const other=await host.root.parallel("PRIVATE_TOPIC");a.ok(other);')
  const hints=eventPredicateHints(src)
  assert.equal(hints.length,2)
  assert.match(hints[0],/line 2: ctx.emit does not return/)
  assert.match(hints[1],/line 3: ctx.parallel does not return/)
  assert.doesNotMatch(hints.join(' '),/PRIVATE/)
  assert.deepEqual(independentCheckContext(src,'unknown').locations.eventHints,hints)
  const helper=task('function notify(h){const value=h.emit("event");return value} a.ok(notify(host))')
  assert.equal(eventPredicateHints(helper).length,1)
  for(const body of [
    'const other={emit(){return 3}};const value=other.emit("event");a.ok(value)',
    'function notify(host){const value=host.emit("event");return value} notify({emit(){return 1}})',
    'const pending=host.parallel("event");await pending',
    'const result=await host.serial("event");a.ok(result)',
    'host.emit("event");await host.parallel("event")',
    'const ignored=await host.emit("event")',
    'const name="emit";const value=host[name]("event");a.ok(value)'
  ])assert.deepEqual(eventPredicateHints(task(body)),[])
})

test('mechanism prompts distinguish queuing a follow-up from an observed turn and a successful assertion',async()=>{
  const {paperPrompts:p}=await import('../commands/create/paper2plugin/prompt-text.ts')
  assert.match(p['4-05-orchestration'],/agent\/turn-stopping.*微任务.*下一轮/)
  assert.match(p['4-05-signals'],/step\/start.*step\/end.*assistant\/message.*data\.message\.content/)
  assert.match(p['5-02'],/before 中启动的插件动作.*initialMessageId/)
  assert.match(p['5-02-host-identity'],/入队记录不能证明下一轮实际开始/)
  assert.match(p['5-02-host-identity'],/agent\/created.*正在写入的会话/)
  assert.match(p['5-02-host-identity'],/ctx\.emit.*ctx\.parallel/)
  for(const field of ['queuedAfterEnd','tasksWithLateQueue','blockUserMessages','dispatchesWithoutCall','initialRequest','stepEnds','blockAssistantMessages',
    'dispatchErrorCodes','UNKNOWN_TOOL','INVALID_ARGS','INVALID_TOOL_OUTPUT','TOOL_ACTIVATION_FAILED'])
    assert.ok(p['5-05'].includes(field))
  assert.match(p['5-06'],/实际开轮.*不能证明业务条件成立或扩大勘误白名单/)
})

test('guarded event reads follow the actual task and binding without changing check validity',async()=>{
  const {eventPredicateHints}=await import('../commands/create/paper2plugin/module-references.ts')
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const code=[
    'function read(m){return m?.content}',
    'function hasText(list){for(let i=0;i<list.length;i++){',
    'const item=list[i];if(item?.type!=="turn/start")continue;',
    'const value=read(item?.data?.message); if(value)return true;}return false}',
    'export async function runtimeCheck(host,a){a.ok(host)}',
    'export async function integrationCheck(host,a,{runTask:run}){',
    'const task=await run({prompt:"input",responses:["done"]});',
    'a.ok(!hasText(task.events));',
    'for(const event of task.events){if(event.type==="user/message"){',
    'if(typeof event.data.content==="string")a.fail("expected blocks")}}}',
  ].join('\n')
  const hints=eventPredicateHints(code)
  assert.equal(hints.length,2)
  assert.match(hints.join(' '),/line 4: turn\/start\.data/)
  assert.match(hints.join(' '),/line 10: user\/message\.data\.content/)
  await verifyChecksSyntax(code)
  for(const safe of [
    code.replaceAll('task.events','[]'),
    code.replace('read(item?.data?.message)','read(item?.data?.turn)').replace('typeof event.data.content==="string"','!Array.isArray(event.data.content)'),
    code.replace('!hasText(task.events)','!hasText(task.events)&&!hasText([])').replace('user/message','tool/result'),
    code.replace('continue;', 'break;').replace('const event of','let event of'),
    code.replace('const item=list[i]','let item=list[i]').replace('if(typeof event.data.content','const event={}; if(typeof event.data.content'),
  ])assert.deepEqual(eventPredicateHints(safe),[])
})

test('review correlates tool events with the same scripted task without deciding a negative assertion',async()=>{
  const {eventPredicateHints,independentCheckContext}=await import('../commands/create/paper2plugin/module-references.ts')
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=[
    'export async function runtimeCheck(host,a){a.ok(host)}',
    'export async function integrationCheck(host,a,{runTask:run}){',
    'const outer="first",inner="second";',
    'const one=await run({prompt:"a",responses:[{tool:outer,arguments:{next:inner}},"done"]});',
    'const two=await run({prompt:"b",responses:[{tool:inner,arguments:{}},"done"]});',
    'const three=await run({prompt:"c",responses:["done"]});',
    'const check=one.events.find(e=>e.type==="tool/call"&&e.data.name===inner);',
    'if(check){a.ok(check.data)}else{a.fail("expected invocation")}',
    'a.ok(two.events.some(e=>e.type==="tool/call"&&e.data.name==="second"));',
    'const event=three.events[0]; a.equal(three.events.some(e=>e&&e.type==="tool/result"),true);}',
  ].join('\n')
  const hints=eventPredicateHints(source)
  assert.equal(hints.length,2)
  assert.match(hints[0],/line 7: .*tools\/result.*preserve both controls/)
  assert.match(hints[1],/line 10: .*root tool call/)
  assert.deepEqual(independentCheckContext(source,'unknown').locations.eventHints,hints)
  await verifyChecksSyntax(source)
  const direct=source.replaceAll('three.events','two.events')
  for(const example of [
    direct.replace('===inner','===outer'),direct.replace('one.events','two.events'),
    direct.replace('if(check){a.ok(check.data)}else{a.fail("expected invocation")}','a.equal(check,undefined)'),
    direct.replace('if(check){a.ok(check.data)}else{a.fail("expected invocation")}','a.ok(!check)'),
    direct.replace('tool:outer','tool:host.toolName'),direct.replace('tool:outer','tool:"__med_probe__"'),
    direct.replace('one.events','[{type:"tool/call"}]'),direct.replace('responses:[{tool:outer','responses:[...host.extra,{tool:outer'),
  ])assert.deepEqual(eventPredicateHints(example),[])
})

test('event lookup uses the registered probe name returned from the same task',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const code=[
    'export async function runtimeCheck(host,a) {a.ok(host)}',
    'export async function integrationCheck(host,a,{runTask:run}){',
    'const alias="__med_probe__";',
    'const trial=await run({prompt:"p",responses:[{tool:alias,arguments:{value:"v"}},"ok"]});',
    'const found=trial.events.find(e=>e.type==="tool/call" && e.data?.name===alias);',
    'a.ok(found.data.callId);}',
  ].join('\n')
  await assert.rejects(verifyChecksSyntax(code),/probeTool.*callId/)
  await assert.rejects(verifyChecksSyntax(code.replace('===alias','==="__med_probe__"')),/probeTool/)
  await verifyChecksSyntax(code.replace('===alias','===trial.probeTool'))
  await verifyChecksSyntax(code.replace('trial.events.find','({events:[]}).events.find'))
})

test('independent tool fixtures expose a synchronous native content array',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const module=render=>[
    'function registerProbe(host) { return host.tools.register({name:"probe",output:{schema:{},render:'+render+'},execute:()=>({ok:true})}) }',
    'export async function runtimeCheck(ctx, assert) { assert.ok(ctx) }',
    'export async function integrationCheck(ctx, assert, {runTask}) {',
    '  const dispose=registerProbe(ctx); try { await runTask({prompt:"probe",responses:["done"]}) } finally { dispose() }',
    '}',
  ].join('\n')
  for(const render of ['value=>JSON.stringify(value)','()=>({type:"text",text:"x"})','async()=>[]',
    'function(args,value){return JSON.stringify(value)}','()=>null']){
    await assert.rejects(verifyChecksSyntax(module(render)),/output\.render\(args, value\).*content blocks/)
  }
  await verifyChecksSyntax(module('(_args,value)=>[{type:"text",text:JSON.stringify(value)}]'))
  await verifyChecksSyntax(module('(_args,value)=>{const nested=()=>JSON.stringify(value);return [{type:"text",text:nested()}]}'))
  await verifyChecksSyntax(module('value=>JSON.stringify(value)').replace('registerProbe(ctx)','registerProbe({tools:{register(){return ()=>{}}}})'))
})

test('preflight reports missing literal service declarations only for actual apply context reads',()=>{
  const code='export const inject=["agents"]\nexport function apply(host){host.agents.create({});host.tools.register({})}'
  assert.throws(()=>lintGeneratedPluginHostContract(code),/line 2 host\.tools.*export const inject/)
  assert.throws(()=>lintGeneratedPluginHostContract("export const apply = c => c['sessionQuery'].list()"),/sessionQuery/)
  for(const source of [
    code.replace('"agents"','"agents","tools"'),
    code.replace('["agents"]','makeServices()'),
    code.replace('["agents"]','{agents:true,tools:true}'),
    code.replace('host.tools.register({})','function f(host){host.tools.register({})}'),
    code.replace('host.tools.register({})','const note="host.tools.register"'),
    code.replace('export function','inject.push("tools")\nexport function'),
    'export function apply(ctx){ctx.on("open",()=>{})}',
  ]) assert.doesNotThrow(()=>lintGeneratedPluginHostContract(source))
})

test('generated modules and independent checks reject nonexistent direct host and built-in calls',()=>{
  for(const [body,match] of [['Math.randow()',/Math.randow/],['Math.flore(1)',/Math.flore/],
    ['const id=randomUUID()',/globalThis.crypto.randomUUID/],['ctx?.tools.use?.(handler)',/guard/],
    ['ctx.tools.unknownHook(handler)',/ToolsService/]]){
    assert.throws(()=>lintGeneratedPluginHostContract(body),match)
    assert.match(lintChecksHostApi(body).join(),match)
  }
  for(const body of [
    'ctx.tools.guard(exec=>exec.name==="example" ? "denied":undefined)',
    'globalThis.crypto.randomUUID()', 'Math.floor(Math.random()*10)',
    'function randomUUID(){ return "test" }; randomUUID()',
    'const randomUUID=()=>0; randomUUID()', 'const text="Math.broken() randomUUID() ctx.tools.use(cb)"',
    '// Math.broken() randomUUID()', '/* ctx.tools.use(fn) */ ctx.tools.definitions()',
    'account.Math.derived()', 'obj.ctx.tools.foo()'
  ]){
    assert.doesNotThrow(()=>lintGeneratedPluginHostContract(body))
    assert.deepEqual(lintChecksHostApi(body),[])
  }
})

test('native session events are observed rather than synthesized in plugins and independent checks', () => {
  for (const body of ["agent.session.append('session/event', payload)", "session?.append?.('session/event', data)"]) {
    assert.throws(()=>lintGeneratedPluginHostContract(body),/session\.append/)
    assert.match(lintChecksHostApi(body).join(),/session\.append/)
  }
  for (const body of ["ctx.emit('session/event', s, e)", 'ctx?.emit?.( "session/event", {}, {})', 'ctx.emit(`session/event`,s,e)']) {
    assert.throws(()=>lintGeneratedPluginHostContract(body), /runTask/)
    assert.match(lintChecksHostApi(body).join(),/runTask/)
  }
  const code = [
    "ctx.on('session/event', observer)", "ctx.emit('custom/value', value)",
    "session.append('custom/value', value)", "store.append('session/event', value)",
    "const note = \"agent.session.append('session/event', event)\"",
    "// ctx.emit('session/event', s, e)", "/* ctx.emit('session/event', s, e) */",
    'const text = "ctx.emit(\'session/event\', s, e)"',
  ].join('\n')
  assert.deepEqual(lintChecksHostApi(code),[])
  lintGeneratedPluginHostContract(code)
})

test('session delivery locations never imply a blocked write or copy message content',()=>{
  const request=plugin=>{
    const prompt=paperPluginPrompt('q',[],{role:'orchestration'},{plugin,tests:'',failure:'independent check failed'})
    return JSON.parse(prompt.split('<repair_request>')[1].split('</repair_request>')[0])
  }
  const source=[
    "ctx.on('session/event', onEvent)",
    "ctx.inject(['tools'], setup)",
    "// agent.send('ignored')",
    "const note = 'agent.inject(private)'",
    "  a?.followup?.({content:privateMessage})",
    "  b.steer(note)"
  ]
  const result=request(source.join('\n'))
  assert.deepEqual(result.sessionDeliverySites,{observers:[{line:1,column:1,api:'session/event'}],
    deliveries:[{line:5,column:3,api:'followup'},{line:6,column:3,api:'steer'}]})
  assert.equal(result.allowChecksDispute,false)
  assert.equal(request(source.slice(1).join('\n')).sessionDeliverySites,undefined)
  assert.equal(request(source.slice(0,4).join('\n')).sessionDeliverySites,undefined)
  assert.equal(request(source.concat(Array(12).fill(source[4])).join('\n')).sessionDeliverySites.deliveries.length,8)
})

test('session delivery hints distinguish local silent handlers from an unrelated outer try',()=>{
  const request=plugin=>{
    const prompt=paperPluginPrompt('q',[],{role:'orchestration'},{plugin,tests:'',failure:'independent check failed'})
    assert.match(prompt,/quietCatchLine/)
    const result=JSON.parse(prompt.split('<repair_request>')[1].split('</repair_request>')[0])
    assert.equal(result.allowChecksDispute,false)
    return result.sessionDeliverySites
  }
  const prefix="ctx.on('session/event', callback)\nfunction deliver(a){\n"
  const guarded=request(prefix+'try { a.followup(privateInput) }\ncatch (privateError) { return false }\n}')
  assert.deepEqual(guarded.deliveries,[{line:3,column:7,api:'followup',quietCatchLine:4}])
  assert.doesNotMatch(JSON.stringify(guarded),/privateInput|privateError/)
  for(const send of [
    'try { a.send(value) } catch {}',
    'try { a.inject(value) } catch { return }',
    'try { try { a.steer(value) } finally {} } catch { return null }'
  ])assert.equal(request(prefix+send+'}').deliveries[0].quietCatchLine,3)
  for(const send of [
    'try { a.steer(value) } catch(e) { throw e }',
    'try { a.send(value) } catch { log() }',
    'try { a.send(value) } catch(e) { return report(e) }',
    'try { defer(()=>a.inject(value)) } catch {}',
    'try {} catch { a.followup(value) }',
    'try {} catch {} finally { a.followup(value) }',
    'try { try { a.send(value) } catch (e) { throw e } } catch {}'
  ])assert.equal(request(prefix+send+'}').deliveries[0].quietCatchLine,undefined)
})

test('message publication hints locate real writes without changing checks or repeating payloads',()=>{
  const request=plugin=>{
    const prompt=paperPluginPrompt('q',[],{role:'orchestration'},{plugin,tests:'',failure:'independent check failed'})
    assert.match(prompt,/同步发布/)
    assert.match(prompt,/source\.kind/)
    return JSON.parse(prompt.split('<repair_request>')[1].split('</repair_request>')[0])
  }
  const source=[
    "const note = \"session.append('user/message', data)\"",
    "store.append('user/message', data)",
    "session.append('plugin:note/audit', data)",
    "// session.append('user/message', data)",
    "  agent.session?.append?.('user/message', {text:'untrusted body'})",
    "session.append('user/message', data, { surfaceOp:'append' })"
  ]
  assert.equal(request(source.slice(0,4).join('\n')).publicationSites,undefined)
  const result=request(source.join('\n'))
  assert.deepEqual(result.publicationSites,[{line:5,column:3,api:'session.append'},{line:6,column:1,api:'session.append'}])
  assert.equal(result.allowChecksDispute,false)
  assert.equal(request('session.append("user/message",').publicationSites,undefined)
  assert.equal(request(Array(12).fill(source[5]).join('\n')).publicationSites.length,8)
})

test('child model routing hints distinguish a task from session creation and never select a provider',()=>{
  const request=plugin=>{
    const prompt=paperPluginPrompt('q',[],{role:'orchestration'},{plugin,tests:'',failure:'one request'})
    assert.match(prompt,/agent\.model\.current\(\)/)
    return JSON.parse(prompt.split('<repair_request>')[1].split('</repair_request>')[0])
  }
  const send=';\nchild.agent.followup(input)'
  const create='const child=await ctx.agents.create({sessionId})'
  assert.deepEqual(request(create+send).childAgentSites,[{line:1,column:19,api:'ctx.agents.create'}])
  for(const source of [create,create+'; // agent.followup(input)',create.replace('ctx','other')+send,
    ...['agentOptions','setup','...options','[key]: value'].map(entry=>create.replace('{sessionId}','{sessionId,'+entry+'}')+send)])
    assert.equal(request(source).childAgentSites,undefined)
})

test('the DSH repair prompt distinguishes a failed log replay from a normal tool error',()=>{
  const prompt=failure=>paperPluginPrompt('q',[],{role:'orchestration'},{plugin:'',tests:'',failure})
  const request=failure=>JSON.parse(prompt(failure).split('<repair_request>')[1].split('</repair_request>')[0])
  const failure='SessionQueryError: failed to read stored session "abc": session contains event type "custom/x" (seq 3) unknown to this harness and not marked ignorable'
  const hint=request(failure).sessionReplayHint
  assert.match(hint,/appendPluginRecord/)
  assert.doesNotMatch(hint,/custom\/x|abc/)
  assert.equal(request('SessionQueryError: session was not found').sessionReplayHint,undefined)
  const nested=request('SessionFormatError: tool/call call-a5 has no advertised tool lifecycle').sessionReplayHint
  assert.match(nested,/ctx\.tools\.execute.*log/)
  assert.match(nested,/results/)
  assert.doesNotMatch(nested,/call-a5/)
  assert.equal(request('tool/call appears in a task').sessionReplayHint,undefined)
  const output=request('INVALID_TOOL_OUTPUT: tool "example" returned invalid output: value is not lossless JSON').nativeOutputHint
  assert.equal(output.stage,'execute-result')
  assert.match(output.guidance,/output.render 前/)
  assert.match(output.guidance,/undefined.*负零/)
  assert.equal(output.inputReview,undefined)
  const missing=request('INVALID_TOOL_OUTPUT: value is not lossless JSON [missing top-level parameters.required positions (1-based): 2,4]').nativeOutputHint
  assert.deepEqual(missing.inputReview.requiredPositions,[2,4])
  assert.match(missing.inputReview.guidance,/callId.*负例/)
  assert.equal(request('INVALID_TOOL_OUTPUT: value is not lossless JSON [missing top-level parameters.required positions (1-based): 0]').nativeOutputHint.inputReview,undefined)
  const render=request('INVALID_TOOL_OUTPUT: tool "example" returned invalid output: output.render returned non-lossless JSON').nativeOutputHint
  assert.equal(render.stage,'output-render')
  assert.equal(request('a tool result did not satisfy an independent assertion').nativeOutputHint,undefined)
  const positional='[missing top-level parameters.required positions (1-based): 1,4]'
  const invalid=request('INVALID_ARGS: missing required property "internalKey" '+positional)
  assert.equal(invalid.nativeInputHint.stage,'tool-arguments')
  assert.deepEqual(invalid.nativeInputHint.requiredPositions,[1,4])
  assert.match(invalid.nativeInputHint.guidance,/callId.*负例.*独立检查/)
  assert.doesNotMatch(JSON.stringify(invalid.nativeInputHint),/internalKey/)
  assert.equal(invalid.nativeOutputHint,undefined)
  for(const bad of ['0','1025','1,1','5,3','1,2,3,4,5,6,7,8,9']){
    assert.equal(request('INVALID_ARGS '+positional.replace('1,4',bad)).nativeInputHint.requiredPositions,undefined)
  }
  assert.equal(request('INVALID_ARGS '+positional+positional).nativeInputHint.requiredPositions,undefined)
  assert.equal(request('INVALID_TOOL_OUTPUT '+positional).nativeInputHint,undefined)
  assert.equal(request('NOT_INVALID_ARGS '+positional).nativeInputHint,undefined)

})

test('DSH plugin precheck requires a named apply export before running the tests', async () => {
  const {pluginEntryIssue}=await import('../commands/create/paper2plugin/module-references.ts')
  for (const source of [
    'export async function apply(ctx) {}',
    'export const apply = ctx => {}',
    'function register(ctx){}; export {register as apply}',
    'function apply(){}; export {apply as "apply"}',
    'function register(){}; export const {register:apply}={register}',
  ]) assert.equal(pluginEntryIssue(source),undefined)
  for (const source of [
    '// export function apply(ctx){}\nexport default function factory(){}',
    'const text="export const apply = 1"; export default {apply(){}}',
    'function apply(){}; export {apply as other}',
    'export const {apply:register} = {apply(){}}',
  ]) assert.match(pluginEntryIssue(source), /named export apply/)
  const code='\nexport default function apply(ctx){}'
  assert.match(pluginEntryIssue(code), /apply at line 2/)
  const prompt=paperPluginPrompt('q',[],{role:'orchestration'},{plugin:code,tests:'',failure:'err'})
  const req=JSON.parse(prompt.match(/<repair_request>\s*([\s\S]+?)\s*<\/repair_request>/)[1])
  assert.equal(req.entryIssue, pluginEntryIssue(code))
  for (const harness of [undefined,{role:'orchestration'}]) {
    await assert.rejects(precheckGeneratedPlugin(code,'',harness),
      e=>e instanceof PluginPrecheckError && e.fatal && /named export apply/.test(e.message))
  }
  await assert.rejects(precheckGeneratedPlugin('export const apply = ;','',{role:'orchestration'}),
    e=>e instanceof PluginPrecheckError && e.phase==='syntax')
})

test('mechanism precheck feeds back exported rules exercised only by self-tests',async()=>{
  const {unboundTestedExports}=await import('../commands/create/paper2plugin/module-references.ts')
  const plugin=[
    'export const name="probe", inject=[]',
    'export function decide(value){return value>0}',
    'export function connected(value){return value}',
    'function recurse(n){return n?recurse(n-1):0}',
    'export {recurse as remaining}',
    'export function apply(ctx){ctx.provide("probe",{run:value=>value>0,other:connected})}',
  ].join('\n')
  const tests=[
    'import {test} from "node:test"',
    'import assert from "node:assert/strict"',
    'import {decide as evaluate,connected,apply} from "./index.mjs"',
    'import * as source from "./index.mjs"',
    'test("positive",()=>{assert.equal(evaluate(1),true);assert.equal(source.remaining(2),0);assert.equal(connected(5),5)})',
    'test("negative",()=>assert.equal(evaluate(0),false))',
    'export async function runtimeCheck(ctx,assert){assert.ok(ctx)}',
  ].join('\n')
  const issues=unboundTestedExports(plugin,tests)
  assert.equal(issues.length,2)
  assert(issues.some(s=>s.includes('exported decide')))
  assert(issues.some(s=>s.includes('exported remaining')))
  assert(!issues.some(s=>s.includes('connected')||s.includes('exported apply')))
  await assert.rejects(precheckGeneratedPlugin(plugin,tests,{role:'orchestration'},true),
    error=>error instanceof PluginPrecheckError && !error.fatal && /never references/.test(error.message))
  const wired=plugin.replace('run:value=>value>0,other:connected','run:decide,other:connected,remaining:recurse')
  assert.deepEqual(unboundTestedExports(wired,tests),[])
  assert.doesNotThrow(()=>unboundTestedExports('invalid {',tests))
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

  const wrongBatch = goodTests.replace('export async function runtimeCheck() {}', 'export async function runtimeCheck(ctx) { unwrap(await ctx.tools.execute({calls,signal})) }')
  await assert.rejects(() => precheckGeneratedPlugin(goodPlugin, wrongBatch), error => error instanceof PluginPrecheckError && !error.fatal && /批量结果/.test(error.message) && /unwrap is not defined/.test(error.message))
  const firstFailure = goodTests.replace('assert.equal(add(1, 2), 3)', 'assert.fail("check the first failure")') + 'test("a later test",()=>console.log("x".repeat(2000)))'
  await assert.rejects(() => precheckGeneratedPlugin(goodPlugin, firstFailure), /check the first failure/)
  await assert.rejects(() => precheckGeneratedPlugin('export const invalid = ;', goodTests), /SyntaxError: Unexpected token/)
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
  for (const call of ['ctx.plugin.load?.({})','ctx?.plugin?.load({})'])
    assert.match(lintChecksHostApi(call)[0],/actual registered tool/)
  assert.deepEqual(lintChecksHostApi('await ctx.loader.import("@deepseek-ai/dsh-session")'),[])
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
  const {selfTestIssues}=await import('../commands/create/paper2plugin/module-references.ts')
  const incomplete='// test("x", () => {}); export async function runtimeCheck() {}\nasync function runtimeCheck(ctx,assert) {}'
  const issues=selfTestIssues(incomplete)
  assert.equal(issues.length,2)
  assert.match(issues[0],/existing declaration at line 2/)
  assert.match(issues[1],/node:test/)
  assert.deepEqual(selfTestIssues(incomplete+'\nexport {runtimeCheck};test("pass",()=>{});'),[])
  assert.deepEqual(selfTestIssues(goodTests),[])
  await assert.rejects(precheckGeneratedPlugin(goodPlugin,incomplete),/existing declaration at line 2[\s\S]+node:test/)
  for (const allowTestsRepair of [true,false]) {
    const input=paperPluginPrompt('q',mat,undefined,{plugin:goodPlugin,tests:incomplete,failure:'err',allowTestsRepair})
    const req=JSON.parse(input.match(/<repair_request>\s*([\s\S]+?)\s*<\/repair_request>/)[1])
    assert.deepEqual(req.selfTestIssues,allowTestsRepair ? issues : undefined)
  }
  const pStage1 = paperPluginPrompt('q', mat, {role: 'evaluationFeedback'}, {plugin: goodPlugin, tests: goodTests, failure: 'err', allowTestsRepair: true, history: [{round: 1, stage: 'plugin-verification', reason: 'tried x', failure: 'boom'}]})
  const pStage2 = paperPluginPrompt('q', mat, {role: 'evaluationFeedback'}, {plugin: goodPlugin, tests: goodTests, failure: 'err', allowTestsRepair: false})
  assert.match(pStage1, /"tests":\[\{"ref":/)
  assert.match(pStage1, /priorFailedAttempts/)
  assert.doesNotMatch(pStage2, /"tests":\[\{"(?:before|ref)":/)
  assert.doesNotMatch(pStage2, /checksDefect/)
  const pIndependent = paperPluginPrompt('q', mat, {role: 'evaluationFeedback'}, {plugin: goodPlugin, tests: goodTests, failure: 'err', allowChecksDispute: true, checks: 'export async function runtimeCheck() {}'})
  assert.match(pIndependent, /"checksDefect"/)
  assert.match(pIndependent, /batch.results.find/)
  assert.doesNotMatch(pIndependent, /解包 .*结果时同时兼容顶层数组/)
  assert.match(pIndependent, /"numberedFrozenIndependentChecks":"1: export async function runtimeCheck/)
  assert.doesNotMatch(pIndependent, /"tests":\[\{"(?:before|ref)":/)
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
  const decision=mechanismRoutingPlan(lenient.mechanisms,{materials:docs})
  assert.deepEqual(decision.items.map(item=>item.id),['evaluation-feedback'])
  assert.deepEqual(decision.items[0].functionIds,['evaluation-feedback'])
  assert.equal(decision.items[0].mechanism.intervention,'flag uncertain turns')
  assert.equal(decision.pending.length,0)
  assert.throws(()=>parseDocumentAnalysis(parsed,[{...docs[0],referenceOnly:true}]),/quote is absent/)
  for (const hook of ['session/event/', 'tool//call','ctx.tools..call']) {
    const copy=structuredClone(parsed)
    copy.mechanisms[3].hook=hook
    assert.throws(()=>parseDocumentAnalysis(copy,docs),/known host hook/)
  }
  const proof=structuredClone(parsed)
  const printed='On each turn, verify the ﬁnal score before approval.'
  proof.mechanisms[3].evidence[0].quote=printed.replace('ﬁ','fi')
  const fromPdf=parseDocumentAnalysis(proof,[{...docs[0],text:printed}])
  assert.equal(fromPdf.mechanisms[3].evidence[0].quote,printed)
  proof.mechanisms[3].evidence[0].quote='On each turn, verify the initial score before approval.'
  assert.throws(()=>parseDocumentAnalysis(proof,[{...docs[0],text:printed}]),/quote is absent/)
})

test('settings allow up to 393216 maxTokens, negotiateSmallerMaxTokens clamps down, and compaction preflight scales cleanly', async () => {
  const {parseSettings, negotiateSmallerMaxTokens} = await import('../commands/metaharness/settings.ts')
  const {hostCompactionConfig, validateChildCompactionConfig} = await import('../commands/metaharness/runtime.ts')
  const base = {
    schemaVersion: 1, runtime: '/tmp/runtime', home: '/tmp/home', profile: 'medical',
    baseUrl: 'https://api.example.com/v1', model: 'deepseek-v4.1-flash-1017', keyEnv: 'DSH_MED_MODEL_KEY',
    maxTokens: 131072, timeoutMs: 2400000,
  }
  assert.equal(parseSettings(base).maxTokens, 131072)
  assert.equal(parseSettings({...base, maxTokens: 262144}).maxTokens, 262144)
  const maximum=parseSettings({...base, maxTokens:393216, contextWindow:1000000})
  assert.equal(maximum.maxTokens,393216)
  const {modelPatch}=await import('../commands/metaharness/runtime.ts')
  const provider=modelPatch(maximum)[0].config.providers['medical-model']
  assert.equal(provider.defaultMaxTokens,393216)
  assert.equal(provider.models[0].maxTokens,393216)
  assert.equal(provider.models[0].contextWindow,1000000)
  assert.throws(() => parseSettings({...base, maxTokens: 393217}), /invalid maxTokens/)
  assert.throws(() => parseSettings({...base, maxTokens: 255}), /invalid maxTokens/)
  for (const tokens of [65536, 131072, 262144, 393216]) {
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
  const checks=Buffer.from('export async function runtimeCheck(ctx,assert) { assert.ok(ctx.tools.list().length) }\nexport async function integrationCheck(ctx,assert,{runTask}){assert.ok(await runTask({prompt:"a",responses:["done"]}))}')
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
  const {DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  let count=0
  const interrupted={seen:new Set(),used:0,judge:async()=>{
    if(!count++)throw new DshTaskInterruption('rate limit',true,1,'rate-limit')
    return answer
  }}
  await assert.rejects(reviewChecks(interrupted,request),DshTaskInterruption)
  assert.equal(interrupted.seen.size,0)
  assert.equal(interrupted.used,0)
  assert.equal((await reviewChecks(interrupted,request)).verdict.status,'accepted')
  // The correction on line 1 cannot clear another defect in the integration check.
  const incomplete=Buffer.from(checks.toString().replace(',responses:["done"]',''))
  const partial={seen:new Set(),used:0,judge:async()=>answer}
  assert.equal((await reviewChecks(partial,{...request,checks:incomplete})).verdict.status,'blocked')
  assert.equal(partial.used,0)
  // Approval keeps the source read-only but the independent diagnosis
  // still needs to reach the normal check-revision workflow.
  const frozen={seen:new Set(),used:0,allowCorrections:false,judge:async()=>answer}
  const original=Buffer.from(checks)
  const verdict=await reviewChecks(frozen,request)
  assert.equal(verdict.verdict.status,'blocked')
  assert.match(verdict.verdict.reason,/第 1 行的验收预期有争议/)
  assert.equal(verdict.checks,undefined)
  assert.deepEqual(checks,original)
  assert.equal(frozen.used,0)
  assert.equal(frozen.adjudications,1)
  const explicit={line:1,input:'live injected Context',expected:'a definitions array',actual:'an absent method',basis:'the host tool registry provides definitions()'}
  const {validateDispute}=await import('../commands/create/paper2plugin/checks-review.ts')
  assert.deepEqual(validateDispute(explicit,checks.toString()),explicit)
  assert.throws(()=>validateDispute({...explicit,line:8},checks.toString()),/checksDefect\.line/)
  assert.throws(()=>validateDispute({...explicit,basis:null},checks.toString()),/checksDefect\.basis/)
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

test('registration preserves previously recorded optional uses while retrying every required dependency',async()=>{
  const {registrationClaims}=await import('../commands/create/entry-auto-admission.ts')
  const evidence={sourceRef:'paper',quote:'optional audit'}
  const sources=new Map([['paper','The optional audit follows the normal report.']])
  const optional={type:'uses',targetRef:'item:audit',condition:'when requested',evidence}
  const required={type:'requires',targetRef:'item:input',condition:'always',evidence}
  const item={id:'report',capabilities:[],relations:[optional,required]}
  const plan={items:[{id:'audit'},{id:'input'},item]}
  const peers=[{id:'audit',entryId:'cli:a',available:true},{id:'input',entryId:'cli:i',available:true}]
  const claims=(targets,uses)=>registrationClaims(plan,item,sources,targets,uses && {outcomes:peers,uses})
  const without=[{id:'audit',available:false},peers[1]]
  assert.deepEqual(claims(peers,[]),claims(without))
  assert.deepEqual(claims(without,['cli:a']),claims(peers))
  assert.deepEqual(claims(peers,[]).relations.map(r=>r.to),['cli:i'])
  assert.throws(()=>claims([peers[0]],[]),/unresolved evidence or relation/)
  assert.throws(()=>claims(peers,['cli:different']),/registered optional relation/)
  assert.throws(()=>claims([{...peers[0],entryId:'cli:other'},peers[1]],['cli:a']),/peer identity changed/)
  assert.throws(()=>claims(peers,['cli:i']),/registered optional relation/)
  sources.clear()
  assert.throws(()=>claims(peers,['cli:a']),/unresolved evidence or relation/)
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
import {renderSkill,skillProcedure} from '../commands/create/paper2plugin/route-skill.ts'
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

test('later independent case audits inform the next preparation of the same public task',async t=>{
  const {reviewedPaperPair}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {rememberReviewedCaseAudit}=await import('../commands/create/paper2plugin/skill-case-proof.ts')
  const {loadCasePreparationFeedback}=await import('../commands/create/paper2plugin/case-feedback.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const root=await mkdtemp(join(tmpdir(),'case-audit-feedback-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const {context,raw}=routeFixture(),item=structuredClone(raw.items[0])
  Object.assign(item,{requires:[],relations:[],declarations:[],expected:['report missing fields']})
  item.skill.toolRefs=[]
  const inputs=['Check a nonempty field','Check an empty field'],fields={missing:'number。Count empty fields.'}
  const outcome={id:item.id,outcome:'generated',entryId:'skill:check-list',bindings:[],
    skillReview:{normal:{input:inputs[0]},boundary:{input:inputs[1]}}}
  const quote=context.sources.get('paper:1')
  const draft={draftId:'a-'+'1'.repeat(20),revision:1,query:'check fields',input:[],
    paper:{targetType:'auto',deriveFromMaterials:true,materials:[{name:'paper',source:'user-provided:paper',text:quote,sha256:intakeHash(quote)}]},
    receipt:{schemaVersion:1,outcomes:[outcome],routingPlan:{schemaVersion:1,items:[item],needs:context.needs,candidates:[]}}}
  const pair={input:JSON.stringify(inputs.map(input=>({input,fields}))),expected:[{missing:0},{missing:1}]}
  const bytes=JSON.stringify(pair),file=join(root,'cases.json')
  await writeFile(file,bytes)
  const source=await reviewedPaperPair(draft,outcome,pair,join(root,'drafts'))
  assert(source)
  // A measured delivery must rebuild the same prompt even if the active
  // review now refers to the field evidence by ID to save context.
  const {section}=await import('../commands/create/paper2plugin/prompt-section.ts')
  const extended=structuredClone(draft)
  const material=extended.paper.materials[0]
  material.text+='\n'+'Count each empty field exactly once.\n'.repeat(130)
  material.sha256=intakeHash(material.text)
  const plain=await reviewedPaperPair(extended,outcome,pair)
  const {sourceRef,quote:rule}=plain.index[0]
  const cited=await reviewedPaperPair(extended,outcome,{...pair,
    ruleEvidence:{missing:[{id:0,sourceRef,sha256:intakeHash(rule)}]}})
  const passages=section('field_passages',{byField:{missing:[0]},passages:[{passageId:0,sourceRef,quote:rule}]})
  const visible=plain.index.flatMap(({sourceRef,quote,outsidePreferredWindow},passageId)=>
    outsidePreferredWindow?[]:[{passageId,sourceRef,quote}])
  assert.equal(cited.basis,[plain.ruleBasis,passages,section('rule_index',visible)].join('\n'))
  assert.doesNotMatch(cited.basis,/from="field_passages"|"from":"field_passages"/)
  const profile={profile:'fixture',model:'fixture-model'}
  const session=(id,stage,value)=>({stage,...profile,sessionId:id,attempts:1,promptSha256:intakeHash(id),
    responseSha256:intakeHash(JSON.stringify(value)),jsonSha256:snapshotDigest(value)})
  const assignments=source.criteria.map(({id})=>({id,fields:['missing'],missing:[],units:'overall'}))
  const audit={status:'unresolved',computations:2,casesSha256:intakeHash(bytes),sourceDraftId:draft.draftId,
    issues:['disagreement'],reason:'independent answers differ',disputed:['missing'],
    sessions:[session('forward','5-03-recompute',{expected:pair.expected}),
      session('reverse','5-03-recompute',{expected:[{missing:2},{missing:0}]})],
    coverage:{criteriaSha256:snapshotDigest(source.criteria),inputsSha256:snapshotDigest(inputs),fieldsSha256:snapshotDigest(fields),
      assignments,sessions:[session('coverage','5-03-cases',{coverage:assignments})]}}
  const observed=await rememberReviewedCaseAudit(draft,outcome,file,audit,{root,profile})
  assert.deepEqual(observed.feedback,{kind:'calculation',issues:['disagreement'],affectedFields:['missing'],requirementIds:[1,2],fieldIssues:['condition']})
  assert.deepEqual(await rememberReviewedCaseAudit(draft,outcome,file,audit,{root,profile}),observed)
  assert.deepEqual(await loadCasePreparationFeedback(observed.scope,root),[observed.feedback])
  await assert.rejects(rememberReviewedCaseAudit(draft,outcome,file,{...audit,casesSha256:'0'.repeat(64)},{root,profile}))
  await assert.rejects(rememberReviewedCaseAudit(draft,outcome,file,{...audit,disputed:['unrelated']},{root,profile}))
  await assert.rejects(rememberReviewedCaseAudit(draft,outcome,file,{...audit,affectedPaths:['missing[].extra']},{root,profile}),
    /declared calculation columns/)
  assert.equal(await readFile(file,'utf8'),bytes)

  const {retainedSourceInputReview,ruleField,sourceRuleInput,sourceRuleExpected}=await import('../commands/create/paper2plugin/skill-rule-contract.ts')
  const {criteria}=source
  const acceptance={kind:'source-rules',sourceDraftId:draft.draftId,criteria,
    criteriaSha256:snapshotDigest(criteria),inputsSha256:snapshotDigest(inputs)}
  const ruleEvidence=Object.fromEntries(criteria.map(({id})=>[ruleField(id),[{id:0,sourceRef:'paper:1',sha256:intakeHash(quote)}]]))
  const openPair={input:sourceRuleInput(criteria,inputs),expected:sourceRuleExpected(criteria),acceptance,ruleEvidence}
  const openBytes=JSON.stringify(openPair),openFile=join(root,'open-cases.json')
  await writeFile(openFile,openBytes)
  const inputIssue={id:1,code:'missing-input',passageIds:[0]}
  const decisions=[{status:'unavailable',reason:'missing list',inputIssues:[inputIssue]},
    {status:'unavailable',reason:'incomplete input',inputIssues:[inputIssue,{id:2,code:'no-contrast',passageIds:[0]}]}]
  const sourceAudit={status:'unresolved',computations:0,mode:'source-rules',casesSha256:intakeHash(openBytes),
    sourceDraftId:draft.draftId,acceptanceSha256:snapshotDigest(acceptance),issues:['unavailable'],
    disputed:Object.keys(ruleEvidence),reason:'input is incomplete',ruleDesign:decisions,
    sessions:decisions.map((decision,i)=>session('source-'+i,'5-03-cases',decision))}
  const inputFeedback=await rememberReviewedCaseAudit(draft,outcome,openFile,sourceAudit,{root,profile})
  assert.deepEqual(inputFeedback.feedback,{kind:'input',issues:['inputIssue'],requirementIds:[1],affectedFields:['rule_1']})
  const disagreement=[decisions[0],{...decisions[1],inputIssues:[{...inputIssue,id:2}]}]
  const supported={status:'supported',criteria:[]}
  assert.deepEqual(retainedSourceInputReview([[decisions[0],supported],[supported,decisions[1]]]),decisions)
  assert.equal(retainedSourceInputReview([[decisions[0],supported],[decisions[1],supported]]),undefined)
  assert.equal(retainedSourceInputReview([[decisions[0],supported],[supported,disagreement[1]]]),undefined)
  assert.equal(await rememberReviewedCaseAudit(draft,outcome,openFile,{...sourceAudit,ruleDesign:disagreement,
    sessions:disagreement.map((decision,i)=>session('other-'+i,'5-03-cases',decision))},{root,profile}),undefined)
  await assert.rejects(rememberReviewedCaseAudit(draft,outcome,openFile,{...sourceAudit,sessions:[sourceAudit.sessions[0]]},{root,profile}))
  assert.deepEqual(await loadCasePreparationFeedback(inputFeedback.scope,root),[observed.feedback,inputFeedback.feedback])
  assert.equal(await readFile(openFile,'utf8'),openBytes)

  const {caseFieldDescription}=await import('../commands/create/paper2plugin/skill-case-fields.ts')
  const columns={missing:caseFieldDescription({type:'array',nullable:false,description:'Totals by record',
    items:{type:'object',nullable:false,description:'A record',properties:{
      count:{type:'number',nullable:false,description:'Missing columns'}}}},'missing')}
  const rows=[0,1].map(count=>({missing:[{count}]}))
  const structured=JSON.stringify({input:JSON.stringify(inputs.map(input=>({input,fields:columns}))),expected:rows})
  const structuredFile=join(root,'structured.json')
  await writeFile(structuredFile,structured)
  const nested={...audit,casesSha256:intakeHash(structured),affectedPaths:['missing[].count'],
    sessions:[session('structured-forward','5-03-recompute',{expected:rows}),
      session('structured-reverse','5-03-recompute',{expected:[{missing:[{count:3}]},rows[0]]})],
    coverage:{...audit.coverage,fieldsSha256:snapshotDigest(columns),
      sessions:[session('structured-coverage','5-03-cases',{coverage:assignments})]}}
  const save=change=>rememberReviewedCaseAudit(draft,outcome,structuredFile,{...nested,...change},{root,profile})
  const saved=await save({})
  assert.deepEqual(saved.feedback,{...observed.feedback,affectedPaths:['missing[].count']})
  for(const path of ['missing[0].count','missing.count','missing[].answer','missing[].constructor','missing[].count[]'])
    await assert.rejects(save({affectedPaths:[path]}),/declared calculation columns/)
  await assert.rejects(save({issues:['coverage']}),/declared calculation columns/)
  assert.deepEqual((await loadCasePreparationFeedback(saved.scope,root)).at(-1),saved.feedback)
  assert.equal(await readFile(structuredFile,'utf8'),structured)

  const incomplete=assignments.map((row,i)=>i?row:{...row,fields:[],units:'uncovered',missing:[source.criteria[0].text]})
  const partial={...audit,computations:0,sessions:[],issues:['coverage'],coverage:{...audit.coverage,assignments:incomplete,
    sessions:[session('coverage-stop','5-03-cases',{coverage:incomplete})]}}
  const remember=change=>rememberReviewedCaseAudit(draft,outcome,file,{...partial,...change},{root,profile})
  const gap=await remember({})
  assert.deepEqual(gap.feedback,{kind:'coverage',fieldIssues:['scope'],requirementIds:[1],
    missingRanges:[[1,0,source.criteria[0].text.length]]})
  for(const change of [{coverage:audit.coverage},{sessions:audit.sessions},{status:'consistent'},{issues:['inputIssue']},
      {coverage:{...partial.coverage,sessions:[]}},{coverage:{...partial.coverage,fieldsSha256:'f'.repeat(64)}},
      {coverage:{...partial.coverage,sessions:[{...partial.coverage.sessions[0],profile:'other'}]}}])
    await assert.rejects(remember(change))
  assert.equal(await readFile(file,'utf8'),bytes)
})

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
  assert.throws(()=>proposalItems({schemaVersion:1,items:[{...raw.items[0],type_assessment:{}}]}),
    /type_assessment.*每项只允许.*functionIds.*relations/)
  const {lookup}=routeFixture()
  assert.doesNotThrow(()=>checkReuse(lookup,lookup))
  assert.throws(()=>checkReuse({...lookup,version:'b'.repeat(40)},lookup))
  assert.throws(()=>checkReuse({...lookup,tool:'other'},lookup))
})

test('MCP revisions use the reviewed protocol name and preserve the rest of each frozen choice',async()=>{
  const {reviewedMcpAlias}=await import('../core/catalog/catalog-locator.ts')
  const {revisionCandidates,checkReuseIdentity}=await import('../commands/create/paper2plugin/route-sources.ts')
  const {publicMcpName}=await import('../commands/metaharness/participation.ts')
  const mapping={type:'mcp',verification:{runtimeToolAliases:{original:'short_name'}}}
  assert.equal(reviewedMcpAlias(mapping,'constructor'),undefined)
  assert.equal(reviewedMcpAlias({...mapping,type:'cli'},'original'),undefined)
  const a={entryId:'mcp:test/project/read',version:'ab',type:'mcp',digest:'a',ref:'catalog:2',matches:['f'],
    envRefs:[],tool:publicMcpName('provider','original')}
  const c={...a,tool:publicMcpName('provider',reviewedMcpAlias(mapping,'original'))}
  assert.throws(()=>checkReuseIdentity(c,a))
  const untouched={...a,ref:'catalog:3'}
  const updated=revisionCandidates([a,untouched],a.ref,()=>c)
  assert.equal(updated[1],untouched)
  assert.deepEqual(updated[0],c)
  assert.notEqual(a.tool,c.tool)
  assert.throws(()=>revisionCandidates([a],a.ref,()=>({...c,version:'cd'})))
  assert.throws(()=>revisionCandidates([a],a.ref,()=>({...c,envRefs:['NEEDS_PERMISSION']})))
  assert.deepEqual(revisionCandidates([a],a.ref,()=>undefined),[a])
})

test('auto Skill renders an explicit MCP mapping, checks failures and refuses invented calls',async()=>{
  const {raw,context,lookup}=routeFixture()
  const item=makeRoutingPlan(raw,context).items[0]
  const bindings=[{ref:'tool:lookup',entryId:lookup.entryId,tool:lookup.tool,version:lookup.version,required:true}]
  const action={action:'fetch',result:'list',failure:'report incomplete',calls:[{when:'always',toolRef:'tool:lookup',parameters:'table name'}]}
  const request={description:'Review a list',steps:[action,{...action,action:'check',calls:[]}],positive:'complete',negative:'incomplete'}
  const {files,entry}=renderSkill(item,bindings,request)
  const procedure=skillProcedure(files[0].content)
  const revise=patch=>skillProcedure(renderSkill(item,bindings,{...request,...patch}).files[0].content)
  assert.equal(revise({description:'reworded',positive:'other example'}),procedure)
  assert.equal(skillProcedure(files[0].content.replaceAll('\n','\r\n')),procedure)
  assert.notEqual(revise({steps:[{...action,failure:'stop and report'},request.steps[1]]}),procedure)
  assert.throws(()=>revise({positive:'first\n## 输出\nrepeated'}),/唯一的步骤/)
  assert.equal(entry.name,item.id)
  const other=renderSkill({...item,id:'another-task'},bindings,request)
  assert.equal(other.entry.name,'another-task')
  assert.match(other.files[0].content,/name: another-task/)
  const {readGeneratedSkillManifest}=await import('../core/installer/engine/skill-manifest.ts')
  for (const id of ['true','null','123','1e5']) {
    const task=renderSkill({...item,id},bindings,{...request,description:'Review: "test" #1'})
    assert.equal(readGeneratedSkillManifest(task.files[0].content,task.entry).name,id)
  }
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

test('fixed Skill repair applies only steps and preserves reviewed optional edges and success criteria', async()=>{
  const {repairSkillSteps}=await import('../commands/create/paper2plugin/plan.ts')
  const {raw}=routeFixture()
  const old=raw.items[0]
  old.skill.toolRefs=[]
  old.relations[0].type='uses'
  Object.assign(old,{declarations:[],requiredResources:[]})
  Object.assign(old,{expected:['all checked'],requires:[]})
  const updated={steps:['use only the supplied list','compare fields']}
  const change=repairSkillSteps(old,updated)
  assert.deepEqual(change,{...old,skill:{...old.skill,...updated}})
  assert.notDeepEqual(old.skill.steps,change.skill.steps)
  for (const steps of [[],[''],[' '],['duplicate','duplicate'],['x'.repeat(2001)],Array.from({length:33},(_,i)=>String(i))])
    assert.throws(()=>repairSkillSteps(old,{steps}))
  for (const extra of [{input:'new input'},{skill:null},{success:'accept anything'},{relations:[]},{toolRefs:[]}])
    assert.throws(()=>repairSkillSteps(old,{...updated,...extra}),/unknown field/)
  assert.throws(()=>repairSkillSteps({...old,decision:'skip'},updated),/执行步骤/)
  old.skill.toolRefs=['tool:lookup']
  assert.throws(()=>repairSkillSteps(old,updated,[]),/无工具绑定/)
  old.declarations=routeFixture().raw.items[0].declarations
  const {standaloneSkill}=await import('../commands/create/paper2plugin/routing.ts')
  assert.deepEqual(repairSkillSteps(old,updated,[]),{...old,skill:{...old.skill,...updated}})
  assert.equal(standaloneSkill(old,[]),true)
  for (const bindings of [undefined,[{ref:'tool:lookup'}]]) {
    assert.throws(()=>repairSkillSteps(old,updated,bindings),/无工具绑定/)
    assert.equal(standaloneSkill(old,bindings),false)
  }
  for (const variant of [{requires:['lookup']},{relations:[]},{relations:routeFixture().raw.items[0].relations}]) {
    assert.throws(()=>repairSkillSteps({...old,...variant},updated,[]),/无工具绑定/)
    assert.equal(standaloneSkill({...old,...variant},[]),false)
  }
  assert.equal(standaloneSkill({...old,requires:['another-item']},[]),false)
})

test('input revision pins every upstream Skill without granting a standalone handoff',async()=>{
  const {probeRevisionIdentity,standaloneSkillIdentity}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {raw}=routeFixture()
  const items=['first','second','last','other'].map((id,i,ids)=>{
    const item=structuredClone(raw.items[0])
    item.skill.toolRefs=[]
    const requires=i===1 || i===2 ? [ids[i-1]] : []
    return {...item,id,requires,relations:requires.map(ref=>({type:'requires',targetRef:'item:'+ref})),expected:['checked']}
  })
  const outcomes=items.map(({id})=>({id,outcome:'generated',entryId:'skill:'+id,version:'a'.repeat(64),
    bindings:[],skillReview:{normal:{input:'one'},boundary:{input:'two'}},files:[{sha256:'b'.repeat(64)}]}))
  const draft={paper:{targetType:'auto'},receipt:{schemaVersion:1,outcomes,routingPlan:{schemaVersion:1,items,needs:[]}}}
  const identity=()=>probeRevisionIdentity(draft,outcomes[2])
  const original=identity()
  assert.throws(()=>standaloneSkillIdentity(draft,outcomes[2]),/standalone/)
  outcomes[3].version='c'.repeat(64)
  outcomes[2].skillReview.boundary.input='new input'
  assert.equal(identity(),original)
  outcomes[0].version='d'.repeat(64)
  assert.notEqual(identity(),original)
  outcomes[0].version='a'.repeat(64)
  items[1].skill.steps=['other procedure']
  assert.notEqual(identity(),original)
  outcomes[1].bindings=[{tool:'lookup'}]
  assert.throws(identity,/上游/)
  outcomes[1].bindings=[]
  outcomes[0].outcome='failed'
  assert.throws(identity,/上游/)
  outcomes[0]={id:'first',entryId:'skill:existing',outcome:'reuse',version:'a'.repeat(40)}
  Object.assign(items[0],{decision:'reuse',reuseRef:'catalog:1',skill:null})
  const ref={ref:'catalog:1',type:'skill',entryId:outcomes[0].entryId,version:outcomes[0].version,digest:'b'.repeat(64)}
  draft.receipt.routingPlan.candidates=[ref]
  const pinned=identity()
  ref.digest='c'.repeat(64)
  assert.notEqual(identity(),pinned)
  ref.version='d'.repeat(40)
  assert.throws(identity,/目录快照/)
  items[2].requires=[]
  assert.throws(identity,/原计划/)
})

test('a missing repository citation or conflicting CLI claims withhold only those targets on the last full attempt',async()=>{
  const {prepareModelProposal}=await import('../commands/create/paper2plugin/plan.ts')
  const {raw,context}=routeFixture()
  const [owner,lookup]=raw.items
  const source={sourceRef:'repo:1',quote:'The reviewed command checks a list of fields.'}
  context.sources.set(source.sourceRef,source.quote)
  context.bins.push({sourceRef:source.sourceRef,ref:'bin:1',command:{bin:'check-list'}})
  context.needs.push({...context.needs[0],id:'lookup-fields'})
  lookup.functionIds=['lookup-fields']
  Object.assign(owner,{type:'cli',binRef:'bin:1',skill:null,relations:[],declarations:[]})
  const plan=last=>makeRoutingPlan(prepareModelProposal(raw,context.needs,last),context,last)
  assert.throws(()=>plan(false),/evidence 缺少 bin:1 所属的 repo:1/)
  const gap=plan(true)
  assert.deepEqual(gap.items.map(item=>item.decision),['skip','reuse'])
  assert.equal(gap.items[0].binRef,null)
  assert.deepEqual(gap.pending,['check'])
  assert.match(gap.items[0].reason,/repo:1/)
  owner.binRef='bin:99'
  assert.throws(()=>plan(true),/未核实 bin:99/)
  owner.binRef='bin:1'
  owner.evidence.push(source)
  assert.equal(plan(true).items[0].decision,'generate')
  const tooMany=structuredClone(raw)
  tooMany.items[0].evidence=Array.from({length:7},(_,i)=>({...source,quote:source.quote+i}))
  assert.throws(()=>proposalItems(tooMany),/evidence 最多 6 条/)
  raw.items.push({...structuredClone(owner),id:'check-duplicate'})
  const before=structuredClone(raw)
  assert.throws(()=>plan(false),/重复入口 bin:1/)
  const conflict=plan(true)
  assert.deepEqual(conflict.items.map(item=>item.decision),['skip','reuse','skip'])
  assert.deepEqual(conflict.pending,['check'])
  assert.match(conflict.items[0].reason,/check-duplicate/)
  assert.match(conflict.items[2].reason,/check-list/)
  assert.deepEqual(raw,before)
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

test('prompt trimming keeps cited appendices after a long bibliography without treating author initials as headings',async()=>{
  const {appendixBoundary}=await import('../commands/create/paper2plugin/evidence.ts')
  const body='See Appendix C for the reference rubric.\n'+'background text.\n'.repeat(900)
  const refs='\nReferences\nA. Smith, 2023. Methods, 8(1).\n'+'Smith and Smith 2020.\n'.repeat(1700)
  for(const header of ['C\n\nEvaluation Metrics','Appendix C: Rules','SUPPLEMENTARY METHODS','附录 A 评分规则']){
    const source=body+refs+header+'\nThe actual scoring rubric is here.'
    assert.equal(appendixBoundary(source,body.length),body.length+refs.length)
    const short=trimMaterialForPrompt(source,20000)
    assert.ok(short.startsWith('See Appendix C'))
    assert.match(short,/actual scoring rubric/)
    assert.doesNotMatch(short,/Smith and Smith/)
    assert.ok(short.length<=20000)
  }
  assert.equal(appendixBoundary(body+refs+'A\n\nStudy Design\n',body.length),-1)
  const indirect='The criteria are in the appendix.\n'+'Background information.\n'.repeat(750)
  const sections=['A\n\nEvaluation Methods','B. Trial Inputs','C\nDetailed Results'].map((h,i)=>
    h+'\nPublic rubric and controls for the recorded tasks, item '+i+'.\n')
  const combined=indirect+refs+sections.join('')
  assert.equal(appendixBoundary(combined,indirect.length),indirect.length+refs.length)
  const precise=body+refs+sections.join('')
  assert.equal(appendixBoundary(precise,body.length),precise.indexOf(sections[2]))
  assert.match(trimMaterialForPrompt(combined,19000),/Detailed Results/)
  assert.doesNotMatch(trimMaterialForPrompt(combined,19000),/Smith and Smith/)
  assert.equal(appendixBoundary(refs+sections.join(''),0),-1)
  for(const unrelated of [sections.slice(0,2).join(''),sections.slice().reverse().join(''),
    sections.join('').replace('Evaluation Methods','First Author, Second Author, Third Author,'),
    'A Smith\nB Clark\nC Jones\n','A\n\nStudy Design\n'+'x'.repeat(5000)])
    assert.equal(appendixBoundary(indirect+refs+unrelated,indirect.length),-1)
  const long=body+refs+'Appendix C\nRating rules\n'+'further details.\n'.repeat(3000)+'Last part of the appendix.'
  const short=trimMaterialForPrompt(long,14000)
  assert.ok(short.includes('Rating rules') && short.includes('Last part') && short.length<=14000)
  for(const cap of [5,64,600,1024,8000,12000,40000]){
    assert.ok(trimMaterialForPrompt(long,cap).length<=cap)
    assert.ok(trimMaterialForPrompt('🌾'.repeat(24000),cap).length<=cap)
  }
  assert.equal(appendixBoundary(body+refs+'Appendix'+' '.repeat(100000)+'\\\n',body.length),-1)
})

test('PDF appendix navigation follows exact table labels independent of chapter or subject',async()=>{
  const {linkedTableCaptions}=await import('../commands/create/paper2plugin/evidence.ts')
  const appendix='  Table 12: Unrelated\nTable 1: Not a prefix\nTable S3. Match a supplementary label.\n'+
    'Table 3.2: Not the cited table.\nSee Tables 2, 3 and 8.\nTable 2: Numbers\nTable 3. Rule\n表 8：条件\n'
  const refs=linkedTableCaptions(appendix,'See Table S3')
  assert.deepEqual(refs.map(t=>t.id),['S3','2','3','8'])
  assert.equal(appendix.slice(refs[0].start,refs[0].end),'Table S3. Match a supplementary label.')
  assert.deepEqual(linkedTableCaptions('Table 1: Heading only.\n','Table 11, Table 1.2.'),[])
  assert.deepEqual(linkedTableCaptions(appendix,appendix).map(t=>t.id),['2','3','8'])
  assert.deepEqual(linkedTableCaptions('Table T1: Caption\n','Tablet1 or tablets1'),[])
  assert.deepEqual(linkedTableCaptions('Table1: Caption\n','See table1.').map(t=>t.id),['1'])
  const middle='Table S9: Evaluation rules\n'
  const text='Background. '.repeat(1450)+'\n'+middle+'Further discussion. '.repeat(2600)
  const w=materialWindow('appendix',text,'Scoring is defined in Table S9.',12000)
  const visible=w.ranges.map(r=>text.slice(r.start,r.end)).join('')
  assert.ok(visible.includes(middle) && visible.length<=12000)
})

test('PDF navigation gives bounded candidate ranges on both sides without admitting any caption',async()=>{
  const {linkedTableCaptions,tableNeighborRanges}=await import('../commands/create/paper2plugin/evidence.ts')
  const doc=['Unrelated section','Figure 4. Previous figure','Allowed detail before.',
    '  TABLE S1: Rubric for text quality.','General rating rule after.',
    'Example output','Unrelated example.','Table 2. Other material','Uncited text.',
    'A.2 Next section','额外计分标准。','表 8：评价标准','一项规则。','Prompt 1','Unrelated'].join('\r\n')
  const refs=linkedTableCaptions(doc,'See Table S1 and 表 8.')
  const ranges=tableNeighborRanges(doc,refs)
  assert.deepEqual(ranges.map(({start,end})=>doc.slice(start,end).trim()),[
    'Allowed detail before.','General rating rule after.','额外计分标准。','一项规则。',
  ])
  assert.deepEqual(tableNeighborRanges(doc,[]),[])
  assert.throws(()=>tableNeighborRanges(doc,[{start:3,end:12}]))
  assert.throws(()=>tableNeighborRanges(doc,[...refs].reverse()))
  const long='x'.repeat(5000)+'\nTable1: criteria\n'+'y'.repeat(7000)
  assert.deepEqual(tableNeighborRanges(long,linkedTableCaptions(long,'see table 1')).map(s=>s.end-s.start),[2800,2800])
  const pair='Table 1. Rules\nOne line.\nTable 2. More rules\n'
  assert.deepEqual(tableNeighborRanges(pair,linkedTableCaptions(pair,'Tables 1 and 2')).map(s=>pair.slice(s.start,s.end).trim()),['One line.',''])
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
  const kinds=[]
  assert.deepEqual(compareSkillResults([{n:2,ok:true,x:null,v:[1]}],[{n:1,ok:1,v:[]}],'results',kinds),
    ['results[0].n','results[0].ok','results[0].x','results[0].v.length'])
  assert.deepEqual(kinds,['value','type','missing','length'])
  for(const v of ['{}','{"input":"x","expected":[{}]}','{"input":"x","expected":[{"v":1,"v":2}]}','{"input":"x","expected":[]}', '{"input":"x","expected":[{"a":1}],"shell":"no"}'])assert.throws(()=>parseSkillCases(v))
})

test('a corrected Skill load needs a complete matching DSH receipt and a single retry',async()=>{
  const {reviewedSkillLoads,SkillExecutionInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const home=join('test','repo&data')
  const body='Count the supplied rows.', name='review-table'
  const dir=join(home,'skills',name).replace('&','&amp;')
  const content='<skill_content name="'+name+'">\n<skill_resources>\nBase directory for this skill: '+dir+
    '\n</skill_resources>\n\n<skill_instructions>\n'+body+'\n</skill_instructions>\n</skill_content>'
  function calls(id,text=content,args={name},tool='skill'){
    const message={toolCallId:id,isError:text===null,content:[{type:'text',text}]}
    return [{type:'tool/call',data:{name:tool,callId:id,arguments:JSON.stringify(args)}},{type:'tool/result',data:{message}}]
  }
  const check=(...events)=>reviewedSkillLoads(events.flat(),[{name,body}],home)
  const bad=calls('malformed',null,{})
  assert.throws(()=>reviewedSkillLoads([], [{name,body}],home,true,3),err=>
    err instanceof SkillExecutionInterruption && err.kind==='skill-load' && !err.retryable && err.attempts===3)
  assert.throws(()=>check(calls('unknown',null,{name:'other'})),err=>
    err instanceof SkillExecutionInterruption && err.kind==='skill-load' && !err.retryable)
  assert.throws(()=>check(calls('unexpected',content,{name:'foreign-name'})),err=>
    err instanceof SkillExecutionInterruption && err.kind==='skill-load' && !err.retryable &&
    /skill_arguments/.test(err.message) && !err.message.includes('foreign-name'))
  assert.throws(()=>check(calls('forbidden',null,{name},'other')),err=>
    err instanceof SkillExecutionInterruption && err.kind==='skill-scope' && !err.retryable && /unexpected tool/.test(err.message))
  for (const [tool,category] of [['bash','execution'],['read','filesystem'],['web_fetch','network'],
    ['subagent','delegation'],['private-input','other'],['constructor','other']]){
    const badRequest=calls('hidden-id',null,{name:'private-input'},tool)
    for(const [prefix,phase] of [[[],'before load'],[calls('loading').slice(0,1),'pending load'],[calls('ok'),'after load']])
      assert.throws(()=>check(prefix,badRequest),err=>err.kind==='skill-scope' && !err.retryable &&
        err.message.includes('('+category+', '+phase+')') && !/private-input|hidden-id/.test(err.message))
  }
  assert.deepEqual(check(bad,calls('corrected')),{loaded:[name],loadRetries:1})
  assert.deepEqual(check(calls('first')),{loaded:[name],loadRetries:0})
  assert.throws(()=>check(calls('other',null,{name:'private-input'})),err=>
    /skill_arguments/.test(err.message) && !err.message.includes('private-input'))
  assert.throws(()=>check(calls('good'),bad),/already loaded/)
  assert.throws(()=>check(bad,calls('twice',null)),/single loader retry/)
  for(const events of [[bad],[bad,calls('twice',null),calls('third')],[calls('good'),bad],
    [calls('other',null,{name:'another'}),calls('good')],[calls('unexpected',content,{name},'other')],
    [calls('shadowed',content.replace(dir,'external'))],[calls('altered',content.replace(body,'new '+body))],
    [calls('prefixed',content.replace(body,'altered\n</skill_instructions>\n<skill_instructions>\n'+body))],
    [calls('empty','')],[calls('first')[0]],[calls('same'),calls('same')]]) assert.throws(()=>check(...events))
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
  const {dshRateLimited}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const end={type:'turn/end',data:{reason:{error:{code:'RATE_LIMIT'}}}}
  const run={finishReason:'error',events:[end],finalResponse:''}
  assert.equal(dshRateLimited(run),true)
  assert.equal(dshRateLimited({...run,events:[{type:'tool/call'},end]}),false)
  const call={type:'tool/call',data:{name:'skill',callId:'read'}}
  const result={type:'tool/result',data:{message:{toolCallId:'read',isError:false}}}
  assert.equal(dshRateLimited({...run,events:[call,result,end]}),true)
  for (const events of [[result,end],[result,call,end],[call,result,result,end],[call,call,result,end],[call,result,call,result,end]])
    assert.equal(dshRateLimited({...run,events}),false)
  assert.equal(dshRateLimited({...run,events:[call,end]}),false)
  assert.equal(dshRateLimited({...run,events:[call,result,{...call,data:{name:'bash',callId:'read'}},end]}),false)
  assert.equal(dshRateLimited({...run,events:[call,{...result,data:{message:{toolCallId:'read',isError:true}}},end]}),false)
  assert.equal(dshRateLimited({...run,events:[]}),false)
  assert.equal(dshRateLimited({...run,finalResponse:'{}'}),false)
  assert.equal(dshRateLimited({...run,finishReason:'completed'}),false)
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
  const {noMethodEvidence}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const missing=entryAddDraftView({...draft,error:noMethodEvidence})
  assert.ok(!missing.nextActions.some(a=>a.action==='retry-planning'))
  assert.match(missing.next,/输入、操作、输出/)
  const {noRevisionEvidence}=await import('../commands/create/paper2plugin/paper-scope.ts')
  const unchanged=entryAddDraftView({...draft,error:noRevisionEvidence})
  assert.ok(!unchanged.nextActions.some(a=>a.action==='retry-planning'))
  assert.match(unchanged.next,/原稿/)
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
  const pair={...cmd,functionIds:['check','followup']}
  assert.throws(()=>assignTypes(rows,[pair]),/共同可选 \[\]。无共同入口/)
  const multiple=rows.map((r,i)=>({...r,cli:{...no,newRefs:['bin:2','bin:'+(i+3)]}}))
  assert.throws(()=>assignTypes(multiple,[pair]),/共同可选 \["bin:2"\]/)
  assert.deepEqual(assignTypes(multiple,[{...pair,binRef:'bin:2'}]).map(r=>r.primaryId),['invoke','invoke'])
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

test('proposal scopes never treat evidence under a sibling as the selected function', async()=>{
  const {commandScopes,proposalHints}=await import('../commands/create/paper2plugin/assess-types.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const src=[
    'def alpha(x):','    def inner():','        return beta(x)','    return x+10','',
    'def beta(x):','    return x*7','',
    'def joined(x):','    return alpha(x), beta(x)','',
    'class Helper:','    def run(self,x):','        return self.worker(x)',
    '    def worker(self,x):','        return x-1',
    'def twice(x): return x','def twice(x): return x+1'
  ].join('\r\n')
  const path='run.py',sourceRef='repo:1'
  const bins=['alpha','beta','joined','Helper.run','Helper.worker','twice'].map((name,i)=>({
    ref:'bin:'+(i+1),sourceRef,command:{paths:[path],python:{path,sha256:intakeHash(src),name}}
  }))
  const repoFiles=new Map([[sourceRef,new Map([[path,src]])]])
  const passages=['    return x*7','def alpha(x):\r\n    def inner():','return x','    return x-1',
    'return x*7\r\n\r\ndef joined(x):'].map(quote=>({sourceRef,quote}))
  passages.push({sourceRef:'repo:2',quote:'    return x*7'})
  const scopes=await commandScopes({bins,repoFiles},passages)
  assert.deepEqual(scopes['bin:1'],{first:1,last:4,callNames:[],entryPassageIds:[1],otherPassageIds:[0,3,4]})
  assert.deepEqual(scopes['bin:2'].entryPassageIds,[0,4])
  assert.deepEqual(scopes['bin:3'].callNames,['alpha','beta'])
  assert.deepEqual(scopes['bin:3'].otherPassageIds,[3])
  assert.deepEqual(scopes['bin:4'].callNames,['Helper.worker'])
  assert(!scopes['bin:4'].otherPassageIds.includes(3))
  assert.equal(scopes['bin:6'],undefined)
  const menu={choices:[],bins:bins.slice(0,1)}
  const hints=proposalHints(menu,passages,scopes)
  assert.deepEqual(Object.keys(hints.pythonScopes),['bin:1'])
  assert.equal(hints.binPassageIds['bin:1'][0],1)
  assert.equal(Object.keys(await commandScopes({bins,repoFiles:new Map([[sourceRef,new Map([[path,src+'#']])]])},passages)).length,0)
  repoFiles.get(sourceRef).set('unrelated.py','def another(x):\n    return x*7\n')
  const ambiguous=await commandScopes({bins,repoFiles},passages)
  assert.deepEqual(ambiguous['bin:2'].entryPassageIds,[4])
  assert.deepEqual(ambiguous['bin:1'].otherPassageIds,[3,4])
  const expanded=[...passages,{sourceRef,quote:'def beta(x):'},{sourceRef,quote:'def joined(x):'}]
  const shared=await commandScopes({bins,repoFiles},expanded)
  const summary=proposalHints(menu,expanded,shared).pythonScopes['bin:1']
  assert.equal(summary.otherPassageCount,4)
  assert.deepEqual(summary.otherPassageIds,shared['bin:1'].otherPassageIds.slice(0,3))
  assert.equal(shared['bin:1'].otherPassageIds.length,4)
})

test('Python capability reviews check every claim, including file-prefixed excerpts, without guessing reachability',async()=>{
  const {commandScopes,pythonCapabilityReviews}=await import('../commands/create/paper2plugin/assess-types.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const path='src/operations.py',sourceRef='repo:1'
  const src=['import math','','def sibling(x):','    return chosen(x) + 1','',
    'def chosen(x):','    return nested(x)','def nested(x):','    return other(x)',
    'def other(x):','    return nested(x) if x<0 else x'].join('\n')
  const files=new Map([[path,src]]),sha256=intakeHash(src)
  const bins=['chosen','sibling'].map((name,index)=>({ref:'bin:'+(index+1),sourceRef,command:{python:{name,path,sha256}}}))
  const ctx={bins,repoFiles:new Map([[sourceRef,files]])}
  const quote=path+'\n'+src.slice(0,src.indexOf('def chosen'))
  const claim=(task,q,ref=sourceRef)=>({task,evidence:{sourceRef:ref,quote:q}})
  const capabilities=[claim('primary','def chosen(x):'),claim('another',quote),claim('reachable','def other(x):'),
    claim('multiple',src),claim('truncated',quote+'not in this file'),claim('other-source',quote,'repo:2'),
    claim('wrong-path','lib/operations.py\n'+quote),claim('empty',path+'\n')]
  const items=[{id:'first',binRef:'bin:1',capabilities},{id:'second',binRef:'bin:2',capabilities}]
  const original=structuredClone(items)
  const scopes=await commandScopes(ctx,[{sourceRef,quote}])
  assert.deepEqual(scopes['bin:1'].otherPassageIds,[0])
  assert.deepEqual(scopes['bin:2'].entryPassageIds,[0])
  assert.deepEqual(await pythonCapabilityReviews(ctx,items),[{
    targetId:'first',binRef:'bin:1',capabilityIndex:1,task:'another',path,sha256,relation:'cited-caller',
    selected:{name:'chosen',first:6,last:7},cited:{name:'sibling',first:3,last:4}
  }])
  assert.deepEqual(items,original)
  const unrelated=src+'\ndef detached(x): return x**2'
  files.set(path,unrelated)
  const bin={...bins[0],command:{python:{name:'chosen',path,sha256:intakeHash(unrelated)}}}
  const warnings=await pythonCapabilityReviews({bins:[bin],repoFiles:ctx.repoFiles},
    [{...items[0],capabilities:[claim('different','def detached(x):')]}])
  assert.equal(warnings.length,1)
  assert.equal(warnings[0].relation,'unresolved')
  files.set(path,src)
  files.set('copy.py',src)
  assert.deepEqual(await pythonCapabilityReviews(ctx,items),[])
  files.delete('copy.py')
  files.set(path,src+'# changed')
  assert.deepEqual(await pythonCapabilityReviews(ctx,items),[])
})

test('proposal scopes omit shadowed classes and keep independent declarations',async()=>{
  const {pythonFunctionScopes}=await import('../commands/create/paper2plugin/python-entries.ts')
  const text='class Duplicate:\n  def first(self): pass\nclass Duplicate:\n  def second(self): pass\ndef a(): pass\ndef b(): pass'
  const scopes=await pythonFunctionScopes([text,text,'invalid source!'])
  assert.equal(scopes.size,1)
  assert.deepEqual([...scopes.values()][0].map(fn=>fn.name),['a','b'])
})

test('proposal hints identify shared choices and cite only matching repository passage IDs',async()=>{
  const {proposalHints}=await import('../commands/create/paper2plugin/assess-types.ts')
  const menu={choices:[
    {functionId:'read',choices:[{binRef:'bin:2'},{reuseRef:'catalog:7'}]},
    {functionId:'write',choices:[{binRef:'bin:2'},{reuseRef:'catalog:8'}]}],
    bins:[{ref:'bin:2',sourceRef:'repo:1',command:{bin:'run-file',python:{name:'Worker.run'},paths:['worker.py']}}]}
  const source=[{sourceRef:'paper:1',quote:'run the plan'},{sourceRef:'repo:2',quote:'def run():'},
    {sourceRef:'repo:1',quote:'worker.py'},{sourceRef:'repo:1',quote:'def rerun():'},{sourceRef:'repo:1',quote:'def run():'}]
  const hints=proposalHints(menu,source)
  assert.deepEqual(hints.sharedRefs,{'bin:2':['read','write']})
  assert.deepEqual(hints.binPassageIds,{'bin:2':[4,2]})
  assert.deepEqual(Object.keys(hints.environmentReads),[])
  const refs=proposalHints(menu,[
    {sourceRef:'repo:1',quote:'os.getenv("PORT_ID") or os.environ["PORT_ID"]'},
    {sourceRef:'repo:1',quote:'os.environ.get("DB_HOME"); process.env.PORT_ID'},
    {sourceRef:'repo:2',quote:'os.getenv("OTHER_PROJECT")'},
    {sourceRef:'repo:1',quote:'MODEL_NAME = "example"; os.getenv(dynamic); FLAGS_VERSION'},
    {sourceRef:'paper:1',quote:'process.env["DB_HOME"]'},
  ]).environmentReads
  assert.deepEqual({...refs},{PORT_ID:[0,1],DB_HOME:[1,4]})
  const defaults=proposalHints(menu,[
    {sourceRef:'repo:1',quote:'int(os.getenv("COUNT", "111111"))\nos.getenv("COUNT", 1)'},
    {sourceRef:'repo:1',quote:'os.environ.get( "CACHE_DIR",\n root / "data" )'},
    {sourceRef:'repo:1',quote:'os.getenv("ENDPOINT") or fallback()'},
    {sourceRef:'repo:1',quote:'process.env.TOOL_HOST ?? other\nprocess.env["APP_PORT"] || defaultPort'},
    {sourceRef:'repo:1',quote:'os.environ["NEEDED"], other\ngetenv("TRAILING",)\nnext(os.getenv("ONLY"), 2)'},
    {sourceRef:'repo:2',quote:'getenv("UNRELATED", "/tmp")'},
  ])
  assert.deepEqual({...defaults.environmentFallbacks},{COUNT:[0],CACHE_DIR:[1],ENDPOINT:[2],TOOL_HOST:[3],APP_PORT:[3]})
  assert.deepEqual(defaults.environmentReads.NEEDED,[4])
  assert.deepEqual({...defaults.environmentNumbers},{COUNT:[0]})
  assert.deepEqual({...proposalHints(menu,[
    {sourceRef:'repo:1',quote:'limit = float( os.environ["LIMIT"] )'},
    {sourceRef:'repo:1',quote:'print(os.getenv("PRINTED"))\nreader.int(os.environ["OTHER"])'},
    {sourceRef:'repo:2',quote:'int(os.getenv("SKIPPED"))'},
  ]).environmentNumbers},{LIMIT:[0]})
  assert.doesNotMatch(JSON.stringify(defaults),/111111|fallback\(|UNRELATED/)
  assert.equal(hints.environmentFallbacks,undefined)
  assert.deepEqual(proposalHints(menu,[]).binPassageIds,{'bin:2':[]})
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
  assert.throws(()=>group([['check','check'],['unknown']]),error =>
    error.message.includes('"missing":["verify"]') && error.message.includes('"unknown":["unknown"]') &&
    error.message.includes('"duplicates":["check"]'))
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

test('explicit provider verification respects process-wide offline mode',async()=>{
  const {spawnSync}=await import('node:child_process')
  const result=spawnSync(process.execPath,['dist/bin/sagemed-cli.js','create','build','--draft','a-'+'1'.repeat(20),
    '--resume','--verify-reuse'],{encoding:'utf8',env:{...process.env,DSH_MED_OFFLINE:'1'}})
  assert.notEqual(result.status,0)
  assert.match(result.stderr+result.stdout,/--verify-reuse cannot override DSH_MED_OFFLINE/)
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
  const {ruleReviewPrompt,sourceReviewRule,ruleReviewSignals,ruleFailurePrompt,fixedRuleFailurePrompt,readRuleFailures}=await import('../commands/create/paper2plugin/plan-review.ts')
  const input={query:'Check one independent output.',sources:new Map([['paper:1','Record the change before checking the next batch.']]),
    fields:['results[0].changed'],steps:['Check batch first'],instructions:'Only record when there is a next batch',
    input:'hidden input',expected:'hidden expected',results:'hidden output'}
  const requirements=[{id:'task',input:'named groups',operation:'check groups',output:'one result per group',
    success:'include every group',constraints:[]}]
  const declaredContract={input:'group rows',output:'group results',success:'all groups included'}
  const criteria=[{id:1,needId:'task',source:'output',text:'Return group results'},
    {id:2,needId:'task',source:'success',text:'Include a result for every group'}]
  const delivered=(reason,verdict='failed')=>({checks:[{id:1,verdict:'satisfied',reason:'unrelated observation'},
    {id:2,verdict,reason}]})
  const firstRow=delivered('successful input must stay private','satisfied')
  const verification={reviews:[
    {result:{observations:[firstRow,delivered('private example-specific observation')]}},
    {result:{observations:[delivered('second independent reading','satisfied'),firstRow]}},
    {result:{observations:[firstRow,delivered('independent adjudication')]}}
  ]}
  const classification=ruleFailurePrompt(criteria,verification,['results[1].rule_2'])
  assert.deepEqual(classification.ids,[2])
  assert.match(classification.prompt,/private example-specific observation/)
  assert.doesNotMatch(classification.prompt,/unrelated observation|successful input must stay private/)
  const observations=JSON.parse(classification.prompt.split('<review_findings>')[1].split('</review_findings>')[0])
  assert.deepEqual(observations,[{id:2,failedRows:[{inputId:2,reviews:[
    {reviewId:1,verdict:'failed',reason:'private example-specific observation'},
    {reviewId:2,verdict:'satisfied',reason:'second independent reading'},
    {reviewId:3,verdict:'failed',reason:'independent adjudication'}
  ]}]}])
  assert.equal(ruleFailurePrompt(criteria,verification,['results[2].rule_2']),undefined)
  const failed=['results[1].rule_2']
  const signals=ruleReviewSignals(verification,failed)
  assert.deepEqual(signals,[{id:2,kind:'outcome-disputed'}])
  assert.deepEqual(ruleReviewSignals(verification,[]),[])
  assert.deepEqual(ruleReviewSignals(undefined,failed),[])
  const split=structuredClone(verification)
  split.reviews[1].result.observations[0].checks[1].verdict='correct-stop'
  assert.deepEqual(ruleReviewSignals(split,failed),[{id:2,kind:'stop-disputed'}])
  split.reviews[1].result.observations[0].checks[1].verdict='failed'
  assert.deepEqual(ruleReviewSignals(split,[...failed,...failed]),[{id:2,kind:'failed-delivery'}])
  for(const row of split.reviews)for(const item of row.result.observations)item.checks[1].verdict='correct-stop'
  assert.deepEqual(ruleReviewSignals(split,failed),[{id:2,kind:'unconfirmed-branch'}])
  const blindReview=ruleReviewPrompt({...input,reviewSignals:signals})
  assert.deepEqual(JSON.parse(blindReview.prompt.split('<failure_context>')[1].split('</failure_context>')[0]).reviewSignals,signals)
  assert.doesNotMatch(blindReview.prompt,/private example-specific|second independent reading|successful input|independent adjudication/)
  const incomplete=structuredClone(verification)
  incomplete.reviews[1].result.observations.pop()
  assert.throws(()=>ruleFailurePrompt(criteria,incomplete,['results[1].rule_2']),/incomplete/)
  const duplicate=structuredClone(verification)
  duplicate.reviews[1].result.observations[0].checks.push({id:2,verdict:'failed',reason:'duplicate'})
  assert.throws(()=>ruleFailurePrompt(criteria,duplicate,['results[1].rule_2']),/duplicate/)
  const categories=readRuleFailures({failures:[{id:2,kind:'missing-output'}]},classification.ids)
  assert.throws(()=>readRuleFailures({failures:[{id:2,kind:'missing-output',answer:'private example'}]},classification.ids))
  assert.throws(()=>readRuleFailures({failures:[{id:1,kind:'missing-output'}]},classification.ids))
  const diagnostic=ruleReviewPrompt({...input,ruleFailures:categories})
  assert.match(diagnostic.prompt,/"ruleFailures":\[\{"id":2,"kind":"missing-output"\}\]/)
  assert.doesNotMatch(diagnostic.prompt,/private example-specific observation/)
  const observedInput=JSON.stringify([{input:'private fixed probe',fields:{changed:'boolean'}}])
  const observedResults=[{changed:false,detail:'private fixed observation'}]
  const fixedDiagnosis=fixedRuleFailurePrompt(input,criteria,observedInput,observedResults)
  assert.deepEqual(fixedDiagnosis.ids,[1,2])
  assert.match(fixedDiagnosis.prompt,/private fixed probe/)
  assert.match(fixedDiagnosis.prompt,/private fixed observation/)
  assert.doesNotMatch(fixedDiagnosis.prompt,/hidden expected/)
  const fixedCategories=readRuleFailures({failures:[{id:1,kind:'missing-input'},{id:2,kind:'wrong-branch'}]},fixedDiagnosis.ids)
  const fixedBlindReview=ruleReviewPrompt({...input,ruleFailures:fixedCategories})
  assert.match(fixedBlindReview.prompt,/"kind":"wrong-branch"/)
  assert.doesNotMatch(fixedBlindReview.prompt,/private fixed|hidden expected/)
  assert.throws(()=>readRuleFailures({failures:[{id:1,kind:'wrong-branch',result:true},{id:2,kind:'unclear'}]},fixedDiagnosis.ids))
  assert.equal(fixedRuleFailurePrompt(input,criteria,observedInput,null),undefined)
  assert.equal(fixedRuleFailurePrompt(input,criteria,observedInput,[{detail:'x'.repeat(256*1024)}]),undefined)
  const first=ruleReviewPrompt({...input,requirements,declaredContract,mismatchKinds:['type'],fieldDefinitions:{changed:'boolean'}})
  assert.deepEqual(JSON.parse(first.prompt.split('<requirements>')[1].split('</requirements>')[0]),requirements)
  assert.deepEqual(JSON.parse(first.prompt.split('<current_artifact>')[1].split('</current_artifact>')[0]).declaredContract,declaredContract)
  assert.match(first.prompt,/"fieldDefinitions":\{"changed":"boolean"\}/)
  assert.ok(![...first.passages.values()].flat().some(p=>p.includes('boolean')))
  assert.match(first.prompt,/"mismatchKinds":\["type"\]/)
  const repeat=ruleReviewPrompt({...input,previous:'Check only the outer condition'})
  assert.ok(first.prompt.includes(sourceReviewRule))
  assert.match(first.prompt,/counterexample/)
  const probe='Irrelevant text. '.repeat(4800)+'Verbatim supporting passage.'+' More text.'.repeat(5200)
  const focused=ruleReviewPrompt({...input,anchors:['Verbatim supporting passage.','Invented passage.'],
    sources:new Map([['paper:1',probe]]),instructions:input.instructions+'\n## 离线自检\nhidden sample\n## 限制\nlimits'})
  assert.ok(focused.passages.get('paper:1').some(s=>s.includes('Verbatim supporting passage.')))
  assert.doesNotMatch(focused.prompt,/hidden sample|Invented passage/)
  assert.match(focused.skillMd,/limits/)
  assert.match(focused.skillMd,/Only record/)
  assert.match(first.prompt,/results\[0\].changed/)
  assert.doesNotMatch(first.prompt,/hidden|同一字段再次失败/)
  assert.match(repeat.prompt,/同一字段再次失败/)
  assert.match(repeat.prompt,/Check only the outer condition/)
  assert.doesNotMatch(repeat.prompt,/hidden/)
  const regression=ruleReviewPrompt({...input,regression:{fields:input.fields,beforeSteps:['Retain the prior value']}})
  assert.match(regression.prompt,/新失败的字段/)
  assert.match(regression.prompt,/Retain the prior value/)
  assert.doesNotMatch(regression.prompt,/hidden/)
  const history=ruleReviewPrompt({...input,previousFeedback:[{round:1,draftId:'a-'+'1'.repeat(20),
    action:'initial',failedFields:input.fields,failedFieldCount:1,mismatchKinds:['type'],
    diagnosis:{cause:'plan',rule:'read the original condition'},rejections:['unchanged steps'],rejectionCount:1,proposals:1}]})
  assert.match(history.prompt,/"previousFeedback":\[/)
  assert.match(history.prompt,/unchanged steps/)
  assert.doesNotMatch(history.prompt,/hidden/)
  const plugin=paperPluginPrompt('Task',[],undefined,{plugin:'code',tests:'checks',failure:'wrong order',history:[{round:1,stage:'independent-integration'}]})
  assert.ok(plugin.includes(sourceReviewRule))
  assert.match(plugin,/对照历史失败记录/)
})

test('a repair diagnosis must quote the correct source, never the failed plan or a model explanation',async()=>{
  const {readRuleReview}=await import('../commands/create/paper2plugin/plan-review.ts')
  const passages=new Map([['query',['Compute the total.']],['paper:1',['Include the final row.','Then stop.']]])
  const old='Ignore the final row.'
  const stepEffects=['read','change']
  const review={stepEffects,cause:'plan',checkedRule:old,assumption:old,rule:'Include every row',counterexample:'A single nonempty row',
    evidence:[{sourceRef:'paper:1',quote:'Include the final row.'}]}
  assert.deepEqual(readRuleReview(review,passages,old,2),review)
  const implementation={...review,cause:'implementation',evidence:[{sourceRef:'query',quote:'Compute the total.'}]}
  assert.deepEqual(readRuleReview(implementation,passages,old,2),implementation)
  const unclear={stepEffects,cause:'unclear',checkedRule:old,reason:'No method is stated.'}
  assert.deepEqual(readRuleReview(unclear,passages,old,2),unclear)
  for(const invalid of [{...review,stepEffects:['read']},{...unclear,stepEffects:['read','guess']},
    {...unclear,stepEffects:['read','change','none']},{...unclear,checkedRule:'not in the skill'},{...review,checkedRule:'Ignore!'},
    {...unclear,rule:'choose an answer'},{...review,trust:'formal'},{...review,cause:'other'},
    {...review,counterexample:''},{...review,evidence:[]},{...review,evidence:[{sourceRef:'query',quote:'Include the final row.'}]},
    {...review,evidence:[{sourceRef:'paper:1',quote:old}]},{...review,evidence:[{sourceRef:'paper:1',quote:'final row.Then stop.'}]},
    {...review,evidence:[{sourceRef:'plan',quote:old}]}])assert.throws(()=>readRuleReview(invalid,passages,old,2))
})

test('Skill throttling uses bounded exponential backoff with jitter and a separate retry cap',async()=>{
  const {dshRetryDelayMs}=await import('../commands/create/paper2plugin/dsh-session.ts')
  assert.deepEqual([0,1,2,3,4].map(n=>dshRetryDelayMs(n,1)),[12000,24000,48000,96000,120000])
  assert.equal(dshRetryDelayMs(0,0),9000)
  assert.throws(()=>dshRetryDelayMs(5),/invalid DSH retry/)
})

test('DSH retries only an empty closed provider stream and shares its deadline and cap with rate limits',async()=>{
  const {runDshTaskWithRetries,DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const failed=(code,message='',kind='error')=>({finishReason:'error',finalResponse:'',
    events:[{type:'turn/end',data:{reason:{kind,error:{code,message}}}}]})
  const idle=failed('TIMEOUT','pi-ai stream idle timeout after 300000ms')
  const cancelled=failed('PI_AI_ERROR','code: Cancelled. Server canceled request')
  const server=failed('SERVER'), network=failed('TRANSPORT'), limited=failed('RATE_LIMIT'),empty=failed('EMPTY_RESPONSE')
  const queue=[idle,cancelled,server,limited,network,{finishReason:'completed',finalResponse:'ok',events:[]}]
  let clock=0
  const now=()=>clock, pause=async ms=>{clock+=ms}
  const result=await runDshTaskWithRetries(500000,async remaining=>{
    assert.equal(remaining,500000-clock)
    return queue.shift()
  },pause,now)
  assert.equal(result.run.finalResponse,'ok')
  assert.equal(result.attempts,6)
  assert(clock>0)
  let requests=0
  const recovered=await runDshTaskWithRetries(50000,async()=>++requests===1?empty:
    {finishReason:'completed',finalResponse:'ok',events:[]},pause,now)
  assert.equal(recovered.attempts,2)
  for (const [first,timeout,tries] of [[server,0,6],[empty,0,6],[network,9000,1],
    ...[failed('TIMEOUT'),failed('TIMEOUT','idle timeout'),failed('PI_AI_ERROR','code: Cancelled'),
      failed('SERVER','','aborted'),failed('UNKNOWN'),failed('QUOTA'),
      {...server,finishReason:'max-tokens'},{...server,finalResponse:'partial'},
      {...server,events:[...server.events,...server.events]},
      {...empty,finalResponse:'partial'}, {...empty,events:[{type:'assistant/message'},...empty.events]},
      ...['tool/call','tool/result','tool/other','assistant/message','compaction/summary']
        .map(type=>({...idle,events:[{type},...idle.events]}))].map(run=>[run,0,1])]) {
    let n=0
    await assert.rejects(runDshTaskWithRetries(timeout,async()=>{n++;return first},pause,now),
      err=>err instanceof DshTaskInterruption && err.attempts===tries &&
        (err.kind==='provider-quota' || !err.retryable))
    assert.equal(n,tries)
  }
})

test('DSH rate limits share one deadline and never replay a non-retryable interruption',async()=>{
  const {runDshTaskWithRetries,DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  const end={type:'turn/end',data:{reason:{error:{code:'RATE_LIMIT'}}}}
  const limited={finishReason:'error',events:[end],finalResponse:''}
  const ok={finishReason:'completed',events:[],finalResponse:'{}'}
  let clock=0
  const budgets=[]
  const pause=async ms=>{clock+=ms}
  const now=()=>clock
  let nativeCalls=0
  await assert.rejects(runDshTaskWithRetries(50000,async()=>{nativeCalls++;return limited},pause,now,true),
    e=>e instanceof DshTaskInterruption && e.retryable && e.attempts===1 && e.kind==='rate-limit')
  assert.equal(nativeCalls,1)
  let adaptiveCalls=0
  await assert.rejects(runDshTaskWithRetries(50000,async()=>{adaptiveCalls++;return limited},
    pause,now,()=>adaptiveCalls===2),
    e=>e instanceof DshTaskInterruption && e.retryable && e.attempts===2 && e.kind==='rate-limit')
  assert.equal(adaptiveCalls,2)
  const {BatchQuotaPause}=await import('../commands/metaharness/batch-quota.ts')
  for (const submitted of [0,1]) {
    let n=0
    await assert.rejects(runDshTaskWithRetries(0,async()=>{
      if (n++<submitted) return limited
      throw new BatchQuotaPause('paused')
    },pause,now),e=>e instanceof DshTaskInterruption && e.retryable && e.attempts===submitted)
  }
  await assert.rejects(runDshTaskWithRetries(0,async()=>{throw Error('unconfirmed dispatch')},pause,now),
    e=>!(e instanceof DshTaskInterruption) && /unconfirmed dispatch/.test(e.message))
  clock=0
  const cooldowns=[]
  const result=await runDshTaskWithRetries(50000,async (left,cooldown)=>{
    budgets.push(left)
    cooldowns.push(cooldown)
    return budgets.length===3?ok:limited
  },pause,now)
  assert.equal(result.run,ok)
  assert.equal(result.attempts,3)
  assert.equal(budgets[0],50000)
  assert.ok(budgets[1]<budgets[0] && budgets[2]<budgets[1])
  assert.equal(budgets[2],50000-clock)
  assert.deepEqual([budgets[0]-budgets[1],budgets[1]-budgets[2]],cooldowns.slice(0,2))
  assert(cooldowns[0]>=9000 && cooldowns[0]<=12000 && cooldowns[1]>=18000 && cooldowns[1]<=24000)
  for (const [timeout,run,tries,retryable] of [[0,limited,6,true],[9000,limited,1,true],
    [0,{...limited,finalResponse:'partial'},1,false],[0,{...limited,events:[]},1,false]]) {
    let n=0
    await assert.rejects(runDshTaskWithRetries(timeout,async()=>{n++;return run},pause,now),
      err=>err instanceof DshTaskInterruption && err.attempts===tries && err.retryable===retryable)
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

test('score tables keep interleaved PDF headings only with adjacent matching levels',async()=>{
  const {labelledScaleRanges,linkedTableCaptions}=await import('../commands/create/paper2plugin/evidence.ts')
  const label='Table 9: Rating scale for the submitted text.'
  const a=['3 = Has all sections.','⋆','Coverage','2 = Has some sections.','1 = Has no sections.'].join('\n')
  const b=['3 = The text is clear.','† 2 = The text is mostly clear.','Clarity†','1 = The text is confusing.'].join('\n')
  const take=doc=>labelledScaleRanges(doc,linkedTableCaptions(doc,'See Table 9.')).map(s=>doc.slice(s.start,s.end))
  const body=a+'\nWhich score applies?\n'+b
  const doc=body+'\n'+label
  assert.deepEqual(take(doc),[a,b])
  assert.deepEqual(take(label+'\n'+body),[a,b])
  assert.deepEqual(take(label+'\n'+body.replaceAll('\n','\r\n')).map(s=>s.replaceAll('\r','')),[a,b])
  assert.deepEqual(labelledScaleRanges(doc,[]),[])
  for(const bad of [doc.replace('2 = Has','1 = Has'),doc.replace('Clarity','Coverage'),
      doc.replace('Clarity','Table 10: Other results'),doc.replace('Coverage',''),
      doc.replace('Coverage','Coverage\nTopic'),doc.replace('3 = Has all sections.\n',''),
      doc.replace('Which score applies?','Example 1'),doc.replace('Which score applies?','Instructions to reader'),
      doc.replace('2 = Has some sections.','2 ='),doc.replace('Clarity†','')+'\nClarity†'])
    assert.deepEqual(take(bad),[])
})

test('Skill retries retain only the last reviewed proposal, cited defects and validation history',async()=>{
  const {createRouteSkill}=await import('../commands/create/paper2plugin/route-skill.ts')
  const {structuredReply}=await import('../commands/create/paper2plugin/plan.ts')
  const quote='Retain the original order when sorting equal records.'
  const evidence={sourceRef:'paper:1',quote}
  const scope={query:'Sort records',feedback:[],sources:new Map([['paper:1',quote]]),
    probes:{normal:{input:'private-input',expected:'secret-answer'},boundary:{input:'empty-set',expected:'secret-answer-2'}},
    needs:[{id:'sort',input:'records',operation:'sort',constraints:[],output:'ordered records',success:'stable',evidence}]}
  const item={id:'sort',functionIds:['sort'],type:'skill',evidence:[evidence],gaps:[],expected:['stable'],
    skill:{input:'records',steps:['sort by key'],output:'ordered records',success:'stable ordering',toolRefs:[]}}
  const proposal=action=>({description:'Sort the records',positive:'ordered',negative:'missing records',
    steps:[{calls:[],action,result:'sorted records',failure:'report a missing key'}]})
  const review=problem=>({normal:'private-simulation',boundary:'private-simulation',notes:['private-note'],
    defects:problem?[{quote,problem}]:[]})
  const last=proposal('Respect ties in input order')
  const remaining=[proposal('Original </previous_skill>'),review('Missing tie handling'),{steps:[]},
    proposal('Revised tie handling'),review('Preserve identical inputs'),last,review()]
  const prompts=[]
  const ask=(prompt,parse)=>structuredReply(prompt,parse,async message=>{
    prompts.push(message)
    return {content:JSON.stringify(remaining.shift())}
  })
  const result=await createRouteSkill(item,[],scope,ask)
  assert.match(result.files[0].content,/Respect ties in input order/)
  assert.equal(remaining.length,0)
  const prior=i=>JSON.parse(prompts[i].split('<previous_skill>\n')[1].split('\n</previous_skill>')[0])
  assert.deepEqual(prior(2),{body:proposal('Original </previous_skill>'),findings:[{quote,problem:'Missing tie handling'}]})
  assert.deepEqual(prior(3),prior(2))
  assert.match(prompts[3],/previousFeedback/)
  assert.deepEqual(prior(5),{body:proposal('Revised tie handling'),findings:[{quote,problem:'Preserve identical inputs'}]})
  for(const i of [0,2,3,5])assert.doesNotMatch(prompts[i],/private-input|secret-answer|private-simulation|private-note/)
  for(const i of [0,1,4,6])assert.doesNotMatch(prompts[i],/<previous_skill>/)
  for(const i of [1,4,6])assert.doesNotMatch(prompts[i],/Missing tie handling|Preserve identical inputs|secret-answer/)
})

test('rubric judging uses the current profile without an external tool, while an explicit model requirement stays blocked',async t=>{
  const {saveSettings}=await import('../commands/metaharness/settings.ts')
  const {modelScope}=await import('../commands/create/paper2plugin/plan-review.ts')
  const {assessmentPrompt}=await import('../commands/create/paper2plugin/planning-prompts.ts')
  const {createRouteSkill,skillChallenge,MissingSkillExecution,checkProbeContrast}=await import('../commands/create/paper2plugin/route-skill.ts')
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
    {normal:{input:'A',expected:'one'},boundary:{before:'A',after:'missing rubric',expected:'report missing rubric',
      observation:{needId:'judge',field:'can_rate',normal:true,boundary:false}}},
    {description:'Rate text by rubric',steps:[step],positive:'A scores one',negative:'report missing rubric'},
    {normal:'one',boundary:'report missing rubric',defects:[],notes:[]},
    {missingExecution:{needId:'judge',operation:'The user requires Model A itself and no binding is available.'}},
    {missingExecution:{needId:'judge',operation:'The user requires Model A itself and no binding is available.'}}
  ]
  const requests=[]
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const body=JSON.parse(options.body)
    requests.push({url,model:body.model,prompt:body.messages[0].content})
    return Response.json({usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2},
      choices:[{message:{content:JSON.stringify(sequence.shift())},finish_reason:'stop'}]})
  })
  const {structuredReply}=await import('../commands/create/paper2plugin/plan.ts')
  const generated=await createRouteSkill(task,[],scope,structuredReply)
  assert.match(generated.files[0].content,/无需外部工具/)
  assert.deepEqual(JSON.parse(generated.files[1].content).bindings,[])
  const payload=(index,tag)=>{
    const parts=requests[index].prompt.split('<'+tag+'>\n')
    assert.equal(parts.length,2,'expected one input section for '+tag)
    return JSON.parse(parts[1].split('\n</'+tag+'>')[0])
  }
  assert.equal(payload(0,'target_scope').needs.length,1)
  assert.equal(payload(0,'target_scope').checkContrast,true)
  const {input,output,success}=task.skill
  assert.deepEqual(payload(0,'target_scope').declaredInterface,{input,output,success})
  assert.doesNotMatch(requests[0].prompt,/Rate text|Apply the rubric to the supplied text/)
  assert.deepEqual(generated.skillReview.verifiability,{needId:'judge',field:'can_rate'})
  for(const req of requests.slice(1)) assert.doesNotMatch(req.prompt,/can_rate/)
  const obs={needId:'judge',field:'score',normal:1,boundary:2}
  assert.deepEqual(checkProbeContrast(obs,['judge'],['score']),{needId:'judge',field:'score'})
  assert.throws(()=>checkProbeContrast(obs,['judge'],['outcome']),/fixed_fields.*outcome/)
  assert.equal(checkProbeContrast({needId:'judge',unavailable:'No objective scale.'},['judge'],['outcome']).needId,'judge')
  for(const patch of [{needId:'other'},{field:'free text'},{normal:2},{boundary:'2'},{normal:{}},{boundary:Infinity},
    {normal:'Yes',boundary:'YES'},{unavailable:'no'}]) assert.throws(()=>checkProbeContrast({...obs,...patch},['judge']))
  assert.deepEqual(checkProbeContrast({needId:'judge',unavailable:'No objective scale.'},['judge']),
    {needId:'judge',unavailable:'No objective scale.'})
  assert.equal(payload(1,'skill_plan').requiredStepCount,task.skill.steps.length)
  assert.deepEqual(payload(1,'skill_plan').plan.steps,[{index:1,instruction:'Rate text'}])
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
  const {autoReceipt}=await import('../commands/create/entry-add-auto.ts')
  const {createHash}=await import('node:crypto')
  await assert.rejects(skillChallenge({...scope,query:pinned},task,[],structuredReply),error=>{
    assert(error instanceof MissingSkillExecution)
    const gap=error.gap
    assert.deepEqual(gap,{kind:'missingExecution',operation:'The user requires Model A itself and no binding is available.',
      sourceRef:'paper:1',start:0,end:quote.length,quoteSha256:createHash('sha256').update(quote).digest('hex')})
    const receipt={schemaVersion:1,routingPlan:{schemaVersion:1,items:[{...task,decision:'generate'}],needs:scope.needs},
      outcomes:[{id:'judge',outcome:'blocked',precheckGap:gap}]}
    const restore=(precheckGap,patch={})=>autoReceipt({paper:{targetType:'auto',materials:[{text:quote}]},
      receipt:{...receipt,outcomes:[{...receipt.outcomes[0],precheckGap,...patch}]}})
    assert.deepEqual(restore(gap),receipt)
    assert.equal(restore({...gap,kind:'missingRule'}).outcomes[0].precheckGap.kind,'missingRule')
    for(const patch of [{kind:'api-key'},{start:1},{end:1},{sourceRef:'paper:2'},{quoteSha256:'0'.repeat(64)},
      {requiredResources:[]},{operation:''}])assert.throws(()=>restore({...gap,...patch}))
    for(const patch of [{outcome:'generated'},{entryId:'unexpected'},{files:[]}])assert.throws(()=>restore(gap,patch))
    return true
  })
  assert.equal(requests.length,5)
  assert.ok(requests[3].prompt.includes(pinned))
  assert.equal(payload(4,'gap_review').kind,'missingExecution')
  assert.match(requests[4].prompt,/再次核对 gap_review/)
  const normal={input:'A+B',expected:'one'},boundary={input:'A',expected:'two'}
  const viable={normal,boundary:{before:'+B',after:'',expected:'two',observation:obs}}
  sequence.push({missingExecution:{needId:'judge',operation:'Need Model A to create the supplied text.'}},viable)
  const gapStart=requests.length
  const recovered=await skillChallenge(scope,task,[],structuredReply)
  assert.deepEqual(recovered.normal,normal)
  assert.deepEqual(recovered.boundary,boundary)
  assert.equal(payload(gapStart+1,'gap_review').operation,'Need Model A to create the supplied text.')
  const retryStart=requests.length
  sequence.push({normal,boundary:{before:'B',after:'B',expected:'two'}},{boundary:{before:'+B',after:'',expected:'two',observation:{...obs,boundary:1}}},
    {boundary:{before:'+B',after:'',expected:'two',observation:obs}})
  const repaired=await skillChallenge(scope,task,[],structuredReply)
  assert.deepEqual(repaired.normal,normal)
  assert.deepEqual(repaired.boundary,boundary)
  assert.deepEqual(payload(retryStart+1,'fixed_normal'),{input:normal.input})
  assert.match(requests[retryStart+1].prompt,/只返回 boundary/)
  assert.deepEqual(payload(retryStart,'executable_fields').topLevel,['normal','boundary'])
  assert.deepEqual(payload(retryStart+1,'executable_fields'),{topLevel:['boundary'],boundary:['before','after','expected','observation']})
  assert.match(requests[retryStart+2].prompt,/同一个核心字段 score/)
  assert.deepEqual(payload(retryStart+2,'fixed_normal'),{input:normal.input})
  const unavailable={needId:obs.needId,unavailable:'No independent expected value.'}
  sequence.push({normal,boundary:{before:'+B',after:'',expected:normal.expected,observation:unavailable}})
  assert.deepEqual((await skillChallenge(scope,task,[],structuredReply)).verifiability,unavailable)
  const start=requests.length, inspected=[]
  const edit=(before,after)=>({boundary:{before,after,expected:'withheld boundary',observation:obs}})
  const pair={normal:{input:'A+B',expected:'withheld normal'},...edit('B','C')}
  sequence.push(pair,edit('B','C'),edit('B','D'),{normal:{input:'Full X',expected:'withheld'},...edit('X','Y')})
  const revised=await skillChallenge({...scope,reviewFields:['score'],checkInputs:async(inputs,field)=>{
    inspected.push([inputs,field])
    return [{issues:{score:'no-contrast'}},{issues:{score:'missing-input'}}][inspected.length-1]
  }},task,[],structuredReply)
  assert.deepEqual(inspected,[[['A+B','A+C'],'score'],[['A+B','A+D'],'score'],[['Full X','Full Y'],'score']])
  assert.equal(revised.normal.input,'Full X')
  assert.deepEqual(payload(start+1,'fixed_normal'),{input:'A+B'})
  assert.match(requests[start+2].prompt,/no-contrast/)
  assert.match(requests[start+3].prompt,/missing-input/)
  assert.doesNotMatch(requests[start+3].prompt,/^<fixed_normal>$|withheld/m)
  assert.deepEqual(payload(start+3,'executable_fields').topLevel,['normal','boundary'])
  sequence.push(pair)
  await assert.rejects(skillChallenge({...scope,reviewFields:['score'],checkInputs:async()=>{
    throw Error('independent reviewer unavailable')
  }},task,[],structuredReply),/independent reviewer unavailable/)
  assert.equal(requests.length,start+5,'no retry of the input author on a reviewer exception')
  const openObservation={needId:'judge',unavailable:'The deliverable has several valid summaries.'}
  const openPair={normal:{input:'Log A',expected:'a summary'},boundary:{
    before:'A',after:'B',expected:'another summary',observation:openObservation}}
  const fullPair={normal:{input:'Log A: first record; second record',expected:'a two-record summary'},boundary:{
    before:'second record',after:'third record',expected:'a different two-record summary',observation:openObservation}}
  sequence.push(openPair,fullPair)
  const openChecks=[]
  const revisedOpen=await skillChallenge({...scope,reviewFields:['rule_1'],reviewSourceInputs:true,
    checkInputs:async(inputs,field)=>{
      assert.equal(field,undefined)
      openChecks.push(inputs)
      return openChecks.length===1?{issues:{rule_1:'missing-input'},
        inputRequirements:{rule_1:['Each input must include two independent records.']},
        evidence:{byField:{rule_1:[0]},passages:[{passageId:0,sourceRef:'paper:1',quote:'Required record'}]}}:undefined
    }},task,[],structuredReply)
  assert.equal(openChecks.length,2)
  assert.equal(revisedOpen.normal.input,fullPair.normal.input)
  assert.match(requests.at(-1).prompt,/<input_review_history>/)
  assert.match(requests.at(-1).prompt,/Required record/)
  assert.match(requests.at(-1).prompt,/Each input must include two independent records/)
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
  assert.throws(()=>prepareModelProposal({...raw,items:[owner]},context.needs,true),/提案未通过校验.*another-target/)
  const partial=prepareModelProposal(raw,context.needs,true)
  const result=makeRoutingPlan(partial,context,true)
  const intentional={schemaVersion:1,items:[partial.items[0]]}
  assert.equal(prepareModelProposal(intentional,context.needs,true).items[0].decision,'skip')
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

test('mechanism citations resolve to one pinned file including separately captured README text',async()=>{
  const {verifiedRepoFiles,repoCitationFile,readmePaths}=await import('../commands/create/paper2plugin/repo-manifests.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const {context,raw}=routeFixture()
  const [item]=raw.items
  const readme='Remember the previous state when the window is full.'
  const sample='Record only the current marker.'
  const base={revision:'a'.repeat(40),manifests:{},samples:{'main.py':sample},readme}
  const sourceRef='repo:1'
  context.sources.set(sourceRef,readme+'\nmain.py\n'+sample)
  Object.assign(item,{type:'dsh-plugin',role:'contextMemory',skill:null,relations:[],
    mechanism:{hook:'session/event',state:'query history',intervention:'record a marker',observableEffect:'marker exists',negativeControl:'unchanged',replaces:[]},
    declarations:[{kind:'host-hook',resourceRef:'hook:session/event',evidence:item.evidence[0]}]})
  const citation={sourceRef,quote:readme}
  item.evidence.push(citation)
  raw.items=[item]
  for(const path of readmePaths){
    const probe={...base,reads:{'main.py':intakeHash(sample),[path]:intakeHash(readme)}}
    const files=verifiedRepoFiles(probe)
    assert.equal(repoCitationFile(files,readme),path)
    assert.equal(repoCitationFile(files,sample),'main.py')
    context.repoFiles=new Map([[sourceRef,files]])
    assert.equal(makeRoutingPlan(raw,context).items[0].decision,'generate')
    for(const change of [{revision:'main'},{readme:readme+' changed'},{reads:{'other.md':intakeHash(readme)}},
      {samples:{'main.py':readme},reads:{...probe.reads,'main.py':intakeHash(readme)}}]){
      context.repoFiles.set(sourceRef,verifiedRepoFiles({...probe,...change}))
      assert.throws(()=>makeRoutingPlan(raw,context),/唯一定位/)
    }
    context.repoFiles.set(sourceRef,files)
    citation.quote='main.py\n'+sample
    assert.throws(()=>makeRoutingPlan(raw,context),/唯一定位/)
    citation.quote=readme
  }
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
  const {lintChecksHostApi}=await import('../commands/create/paper2plugin/checks-gen.ts')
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

test('host observation gaps locate only the actual independent check entry for review',async()=>{
  const {hostObservationGap}=await import('../commands/create/paper2plugin/module-references.ts')
  const code=['// export function runtimeCheck(){}','export async function runtimeCheck(){}',
    'export const integrationCheck = async () => {}'].join('\n')
  const failure=text=>'independent DSH behavior/integration check failed (exit 1): AssertionError [ERR_ASSERTION]: '+text+
    '     at file:///private/run/[eval1]:220:9 { generatedMessage: false }'
  const behavior=failure('independent runtimeCheck must call real DSH host services, not only mocks')
  const task=failure('integrationCheck must complete a real Agent task using runTask')
  const gap=hostObservationGap(code,'independent-behavior',behavior)
  assert.equal(gap.line,2)
  assert.equal(gap.method,'runtimeCheck')
  assert.doesNotMatch(gap.reason,/private/)
  assert.equal(hostObservationGap(code,'independent-integration',task).line,3)
  // The host checks calls before completed tasks, even at integration time.
  assert.equal(hostObservationGap(code,'independent-integration',behavior).method,'integrationCheck')
  assert.equal(hostObservationGap(code,'independent-behavior',task),undefined)
  assert.equal(hostObservationGap(code,'plugin-verification',behavior),undefined)
  for(const bad of ['stderr '+behavior,behavior.replace('[eval1]','checks.mjs'),behavior.replace('   at','failing check line 1:'),
    behavior.replace('[eval1]','checks.mjs:3:1 at file:///private/run/[eval1]')])
    assert.equal(hostObservationGap(code,'independent-behavior',bad),undefined)
  for(const bad of ['// '+code.split('\n')[1],code+'\n{',code.replace('export async','async')])
    assert.equal(hostObservationGap(bad,'independent-behavior',behavior),undefined)
})

test('nested result spelling shows the installed self-test and failing read without granting an edit',async()=>{
  const {independentCheckContext,resultFieldReview}=await import('../commands/create/paper2plugin/module-references.ts')
  const plugin='function make(entries){return {itmes:entries}}'
  const tests='function verify(result){\n  assert.ok(result.batch.itmes.length);\n}'
  const checks='const value = reply.value;\nconst rows = value.batch.items;\nassert.ok(rows.includes("alpha"));'
  const failure='failing check line 3: assert.ok(rows.includes("alpha"));'
  const expected=[{parent:'batch',read:'items',written:'itmes',checkLine:2,testLine:2}]
  const installed={plugin,tests}
  const prior={stage:'independent-behavior',history:[],installed}
  const context=independentCheckContext(checks,failure,undefined,prior)
  assert.deepEqual(context.locations.resultFieldHints,expected)
  assert.equal(resultFieldReview(checks,plugin,tests),undefined)
  const direct='assert.ok(reply.value.batch.items.length);'
  assert.deepEqual(independentCheckContext(direct,'failing check line 1: '+direct,undefined,prior)
    .locations.resultFieldHints,[{...expected[0],checkLine:1}])
  const repair={...installed,installed,allowChecksDispute:true,stage:prior.stage,checks,failure}
  function request(changes) {
    const prompt=paperPluginPrompt('q',[],{role:'orchestration'},{...repair,...changes})
    return JSON.parse(prompt.split('<repair_request>')[1].split('</repair_request>')[0])
  }
  assert.deepEqual(request({}).independentCheck.resultFieldHints,expected)
  assert.equal(request({plugin:plugin+'\n'}).independentCheck.resultFieldHints,undefined)
  assert.equal(request({tests:tests+'\n'}).independentCheck.resultFieldHints,undefined)
  assert.equal(request({allowChecksDispute:false}).independentCheck,undefined)
})

test('nested result spelling excludes unrelated bindings, ambiguous fields and stale failure lines',async()=>{
  const {independentCheckContext}=await import('../commands/create/paper2plugin/module-references.ts')
  const plugin='const output = {itmes:[]};',tests='verify(result.batch.itmes);'
  const src='const rows = reply.value.batch.items;\nassert.ok(rows.length);'
  const failure='failing check line 2: assert.ok(rows.length);'
  const hint=(checks=src,index=plugin,suite=tests,note=failure,stage='independent-integration')=>
    independentCheckContext(checks,note,undefined,{stage,history:[],installed:{plugin:index,tests:suite}})
      .locations.resultFieldHints
  assert.equal(hint().length,1)
  for(const code of [
    src.replace('const','let'),
    src.replace('value','input'),
    src.replace('.items','["items"]'),
    src.replace('.batch','?.batch'),
    src.replace('rows =','unrelated ='),
    src.replace('\n',' { const rows = []; \n')+' }',
    src+'\nreply.value.batch.items = [];',
    src+'\nassert.ok(result.itmes);',
    src+'\n'+' '.repeat(256*1024),
  ])assert.equal(hint(code),undefined)
  assert.equal(hint(src,plugin+'const other={itens:[]};'),undefined)
  assert.equal(hint(src,plugin+'publish(out.items);'),undefined)
  assert.equal(hint(src,'inspect(out.itmes);'),undefined)
  assert.equal(hint(src,plugin,tests.replace('batch','unrelated')),undefined)
  assert.equal(hint(src,plugin,'invalid('),undefined)
  assert.equal(hint(src,plugin,tests,failure.replace('length','size')),undefined)
  assert.equal(hint(src,plugin,tests,failure,'plugin-verification'),undefined)
})

test('independent repair and referee preserve real line numbers, local bindings and both ends of a long failure',async()=>{
  const {independentCheckContext}=await import('../commands/create/paper2plugin/module-references.ts')
  const middle='//'+('x'.repeat(110))+'\n'
  const head='const flag = true;\nfunction test(flag) {\n'
  const source=head+middle.repeat(1000)+'  const item = flag && flag.ready;\n'+
    middle.repeat(400)+'  assert.ok(item);\n}'
  const note='AssertionError\n    failing check line 1404: assert.ok(item);\n    at other'
  const {numbered,locations}=independentCheckContext(source,note,1003)
  assert.equal(locations.checksTruncated,true)
  assert.equal(locations.failureLine,1404)
  assert.equal(locations.disputedLine,1003)
  assert.deepEqual(locations.bindings.find(v=>v.name==='flag'),{name:'flag',declaration:2,line:1003,columns:[16,24]})
  assert.equal(locations.bindings.find(v=>v.name==='item').declaration,1003)
  assert(numbered.length<=96000 && numbered.includes('1003:   const item') && numbered.includes('1404:   assert.ok(item);'))
  for(const row of numbered.split('\n')) {
    const [,n,text]=/^(\d+): (.*)$/.exec(row)
    assert.equal(text,source.split('\n')[Number(n)-1])
  }
})

test('unconfirmed or ambiguous check annotations never resolve a failure line or imply a binding',async()=>{
  const {independentCheckContext}=await import('../commands/create/paper2plugin/module-references.ts')
  const source='const ok = true;\nassert.ok(ok);\nassert.ok(other);'
  const note='failing check line 2: assert.ok(ok);'
  for(const failure of [note.replace('ok(ok)','ok(other)'),note+'\nfailing check line 3: assert.ok(other);',
    note+'unexpected suffix','../../checks.mjs:2','failing check line 66: no such line']) {
    const {locations}=independentCheckContext(source,failure)
    assert.equal(locations.failureLine,undefined)
    assert.deepEqual(locations.bindings,[])
  }
  assert.equal(independentCheckContext(source,note+'\n'+note).locations.failureLine,2)
  assert.equal(independentCheckContext('x('.repeat(200),'',1).locations.bindings.length,0)
})

test('independent repair matches previous rounds by stage and verified line before shortening diagnostics',async()=>{
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const stage='independent-behavior'
  const checks='const ok = true;\nassert.ok(ok);\nassert.ok(other);'
  const note='failing check line 2: assert.ok(ok);'
  const other='failing check line 3: assert.ok(other);'
  const history=[
    {round:1,stage,failure:note},
    {round:2,stage,failure:'x'.repeat(400)+' '+note+'  at original'},
    {round:3,stage:'independent-integration',failure:note},
    {round:4,stage,failure:note+'\n'+other},
    {round:5,stage,failure:note.replace('ok(ok)','ok(other)')},
    {round:6,stage:'previous',failure:note},
    {round:7,stage,failure:note+'\n'+note},
    {round:8,stage,failure:other},
  ]
  const read=(extra={})=>JSON.parse(paperPluginPrompt('scope',[],undefined,{
    plugin:'export function run(){}',tests:'',checks,allowChecksDispute:true,stage,history,failure:note,...extra,
  }).split('<repair_request>')[1].split('</repair_request>')[0])
  assert.equal(read().priorFailedAttempts[1].failure.length,320)
  assert.deepEqual(read().independentCheck.sameLineRounds,[1,2,7])
  assert.deepEqual(read({currentChecksSince:2}).independentCheck.sameLineRounds,[2,7])
  assert.equal(read({currentChecksSince:8}).independentCheck.sameLineRounds,undefined)
  assert.equal(read({failure:note+'\n'+other}).independentCheck.sameLineRounds,undefined)
  assert.equal(read({stage:'plugin-verification'}).independentCheck.sameLineRounds,undefined)
  assert.equal(read({allowChecksDispute:false}).independentCheck,undefined)
})

test('a disputed expected result stops repair without editing the frozen assertion',async()=>{
  const {reviewChecks}=await import('../commands/create/paper2plugin/checks-review.ts')
  const checks=Buffer.from('assert.equal(count([1,2]), 3)')
  const review={seen:new Set(),used:0,judge:async prompt=>{
    assert.match(prompt,/同一次调用/)
    assert.match(prompt,/"disputedLine":1/)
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
    assert.match(prompt,/保留对应 passageIds.*复写控制标签/)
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
  const {maxPaperProbeChars}=await import('../commands/create/paper2plugin/skill-case-fields.ts')
  const normal={input:'left=1, right=1',expected:'same'}
  const patch={before:', right=1',after:'',expected:'missing right'}
  assert.deepEqual(changedBoundary(normal,patch),{input:'left=1',expected:'missing right'})
  assert.deepEqual(changedBoundary(normal,{before:'right=1',after:'right=2',expected:'different'}),
    {input:'left=1, right=2',expected:'different'})
  for(const bad of [{before:'1'},{before:'unknown'},{before:' '},{before:normal.input},{before:null},{before:'x'.repeat(maxPaperProbeChars+1)},
    {after:' , right=1 '},{after:', right=1, but right is missing'},{after:1},{after:'x'.repeat(maxPaperProbeChars+1)},{omit:'right=1'}]){
    assert.throws(()=>changedBoundary(normal,{...patch,...bad}))
  }
  assert.equal(normal.input,'left=1, right=1')
  const large={input:'record\n'.repeat(2000)+'last=old',expected:'summary'}
  assert.equal(changedBoundary(large,{before:'last=old',after:'last=new',expected:'updated summary'}).input,
    'record\n'.repeat(2000)+'last=new')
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

test('an independently read host control uses its assessed mechanism as the primary',async()=>{
  const {controlPrimaryIds,proposalScope}=await import('../commands/create/paper2plugin/assess-types.ts')
  const {assembleProposal}=await import('../commands/create/paper2plugin/plan.ts')
  const {context,raw,row,no}=assessmentFixture()
  const assessed={...row,'dsh-plugin':{...no,newRefs:['contextMemory'],reason:'observe and update host state'}}
  const menu=proposalScope([assessed],context)
  const controls=[{functionId:'check'}]
  assert.deepEqual(controlPrimaryIds(menu,controls),['check'])
  assert.deepEqual(controlPrimaryIds(menu,[]),[])
  assert.deepEqual(controlPrimaryIds(proposalScope([row],context),controls),[])
  const mixed={...menu,needs:[{...menu.needs[0],parts:[menu.needs[0],{...menu.needs[0],id:'business-part'}]}]}
  assert.deepEqual(controlPrimaryIds(mixed,controls),[])
  assert.deepEqual(controlPrimaryIds({...menu,choices:[{functionId:'check',choices:[
    {type:'dsh-plugin',role:'environment',decision:'reuse',reuseRef:'catalog:2',binRef:null}]}]},controls),[])
  const scope={...context,typeAssessments:[assessed],controlPrimaries:new Set(controlPrimaryIds(menu,controls))}
  assert.throws(()=>assembleProposal(raw,scope),/运行控制.*插件入口/)
  assert.equal(assembleProposal(raw,{...scope,controlPrimaries:new Set()}).typeAssessments[0].primaryId,'check-list')
  const converted=structuredClone(raw)
  const [item]=converted.items
  Object.assign(item,{type:'dsh-plugin',role:'contextMemory',skill:null,relations:[],
    mechanism:{hook:'session/event',state:'prior state',intervention:'record state',observableEffect:'state saved',
      negativeControl:'state unchanged',replaces:[]},
    declarations:[{kind:'host-hook',resourceRef:'hook:session/event',evidence:item.evidence[0]}]})
  converted.items=[item]
  const plan=assembleProposal(converted,scope)
  assert.equal(plan.typeAssessments[0].primaryId,item.id)
  assert.equal(plan.items[0].type,'dsh-plugin')
  const skipped=structuredClone(converted)
  Object.assign(skipped.items[0],{decision:'skip',mechanism:null,evidence:[],capabilities:[],declarations:[],
    gaps:['required host event unavailable'],reason:'required host event unavailable'})
  assert.equal(assembleProposal(skipped,scope).typeAssessments[0].primaryId,null)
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

test('independent model batches finish out of order, return in order and never silently lose a failed batch',async t=>{
  const concurrency=process.env.DSH_MED_MODEL_CONCURRENCY,quota=process.env.DSH_MED_BATCH_QUOTA_DIR
  process.env.DSH_MED_MODEL_CONCURRENCY='4'
  delete process.env.DSH_MED_BATCH_QUOTA_DIR
  t.after(()=>{
    if(concurrency===undefined)delete process.env.DSH_MED_MODEL_CONCURRENCY
    else process.env.DSH_MED_MODEL_CONCURRENCY=concurrency
    if(quota===undefined)delete process.env.DSH_MED_BATCH_QUOTA_DIR
    else process.env.DSH_MED_BATCH_QUOTA_DIR=quota
  })
  const {collectBatches,settleBatches}=await import('../commands/create/paper2plugin/planning-batches.ts')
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
  const root=await mkdtemp(join(tmpdir(),'model-batches-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const {initBatchQuota}=await import('../commands/metaharness/batch-quota.ts')
  await initBatchQuota(root,1,0)
  process.env.DSH_MED_BATCH_QUOTA_DIR=root
  let running=0,peak=0
  const completed=await collectBatches([1,2,3],async value=>{
    peak=Math.max(peak,++running)
    await Promise.resolve()
    running--
    return [value]
  })
  assert.equal(peak,1)
  assert.deepEqual(completed,[1,2,3])
  delete process.env.DSH_MED_BATCH_QUOTA_DIR
  assert.deepEqual(result,['a','b','c'])
  let finished=false
  await assert.rejects(collectBatches([0,1],async n=>{
    if(!n)throw Error('part failed')
    await new Promise(resolve=>setImmediate(resolve))
    finished=true
    return []
  }),/part failed/)
  assert(finished)
  const partial=await settleBatches([0,1,2],async n=>{
    if(n===1)throw Error('one target failed')
    return n
  },1)
  assert.deepEqual(partial.map(r=>r.status),['fulfilled','rejected','fulfilled'])
  assert.equal(partial[0].value,0)
  assert.equal(partial[1].reason.message,'one target failed')
  assert.equal(partial[2].value,2)
})

test('independent model batches adjust their active workers as shared provider capacity recovers and falls',async t=>{
  const {settleBatches}=await import('../commands/create/paper2plugin/planning-batches.ts')
  const {initBatchQuota,readBatchQuota,reserveBatchCall}=await import('../commands/metaharness/batch-quota.ts')
  const dir=await mkdtemp(join(tmpdir(),'adaptive-batches-')),root=join(dir,'local'),provider=join(dir,'provider')
  const env={DSH_MED_BATCH_QUOTA_DIR:root,DSH_MED_BATCH_PACE_DIR:provider,DSH_MED_BATCH_RPM:'60000',
    DSH_MED_BATCH_PROVIDER_CONCURRENCY:'4',DSH_MED_MODEL_CONCURRENCY:'4'}
  const before=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]))
  t.after(async()=>{
    for(const [key,value] of Object.entries(before)){
      if(value===undefined)delete process.env[key]
      else process.env[key]=value
    }
    await rm(dir,{recursive:true,force:true})
  })
  Object.assign(process.env,env)
  await initBatchQuota(root,4,0)
  for(let i=0;i<2;i++){
    const release=await reserveBatchCall(root,null)
    await release(Date.now()+2)
  }
  const shared=join(provider,'provider-quota')
  assert.equal((await readBatchQuota(shared)).limit,1)
  let active=0,peak=0,reduced,after
  const values=Array.from({length:18},(_,i)=>i)
  const results=await settleBatches(values,async value=>{
    peak=Math.max(peak,++active)
    if(reduced!==undefined && after===undefined)after=active
    try{
      const release=await reserveBatchCall(root,null)
      await new Promise(resolve=>setTimeout(resolve,20))
      if(value===10){
        const previous=(await readBatchQuota(shared)).limit
        assert(previous>=2)
        await release(Date.now()+2)
        reduced=(await readBatchQuota(shared)).limit
        assert(reduced<previous)
      }else await release(0,{prompt_tokens:1,completion_tokens:1})
      return value
    }finally{active--}
  })
  assert.deepEqual(results,values.map(value=>({status:'fulfilled',value})))
  assert(peak>=2,'the running batch did not recover parallel workers')
  assert(after!==undefined && after<=reduced,'the running batch exceeded its reduced worker capacity')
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
    const controls=/whenId[\s\S]*changeId/.test(prompt)
    const {number,total,first,last,changePassageIds}=prompt.includes('<batch>')?block('batch'):{}
    const ids=block('passages').passages.map(p=>p.passageId)
    calls.push({number,total,first,last,ids,controls,changePassageIds,retry:prompt.includes('<validation>')})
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
  const batches=calls.filter(c=>!c.retry&&!c.controls).sort((a,b)=>a.number-b.number)
  assert.equal(batches.length,3)
  assert.deepEqual(batches.map(b=>b.number),[1,2,3])
  assert.equal(batches[0].first,0)
  assert(!batches[1].ids.includes(0))
  assert.deepEqual(calls.filter(c=>c.retry),[{...batches[1],retry:true}])
  const crossWindow=calls.filter(c=>c.controls&&!c.changePassageIds)
  assert.equal(crossWindow.length,1)
  assert.deepEqual(crossWindow[0].ids,[...new Set(batches.flatMap(b=>b.ids))])
  const observers=calls.filter(c=>c.controls&&c.changePassageIds).sort((a,b)=>a.changePassageIds[0]-b.changePassageIds[0])
  assert.equal(observers.length,batches.length)
  assert.deepEqual(observers.map(c=>c.ids),batches.map(c=>c.ids))
  assert.deepEqual(observers.flatMap(c=>c.changePassageIds),[...new Set(batches.flatMap(b=>b.ids))])
  for(const observer of observers)assert(observer.changePassageIds.every(id=>observer.ids.includes(id)))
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
    '1-01':3,'1-01-paper':1,'1-02':6,'1-02-controls':3,'1-02-requested':6,'1-03':5,
    '2-01':3,'2-02':1,'3-01':2,'3-02':8,'3-03':6,
    '4-01':4,'4-02':5,'4-03':5,'4-04':5,
    '4-05':1,'4-05-shared':4,'4-05-tests':1,'4-05-output':1,
    '5-01':5,'5-02':5,'5-02-output-source':1,'5-02-output-source-json':1,'5-02-output-edits':1,'5-03':3,'5-03-output-results':1,'5-03-output-delivery':1,'5-04':4,'5-05':2,'5-05-contract':1,'5-05-final':1,'5-06':2,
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
  const {readRequiredResources,missingResources,mergeResources,resourceHint}=await import('../core/catalog/required-resources.ts')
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
  const advice=resourceHint([model.configRef,service.configRef],list,env)
  assert.match(advice,/路径不存在/)
  assert(!advice.includes(path) && !advice.includes(env.LOOKUP_ENDPOINT))
  assert.match(resourceHint([model.configRef],list,{}),/未设置/)
  assert.match(resourceHint([model.configRef],list,{TEST_MODEL_PATH:'relative'}),/需要绝对路径/)
  await writeFile(path,'test file',{mode:0o600})
  assert.deepEqual(missingResources(list,env),[])
  assert.deepEqual(missingResources(list,{...env,TEST_MODEL_PATH:'relative'}),[model.configRef])
  if (process.platform!=='win32') {
    assert.deepEqual(missingResources([{...model,type:'software'}],env),[model.configRef])
    await symlink(path,path+'-link')
    assert.deepEqual(missingResources(list,{...env,TEST_MODEL_PATH:path+'-link'}),[model.configRef])
    assert.match(resourceHint([model.configRef],list,{...env,TEST_MODEL_PATH:path+'-link'}),/符号链接/)
  }
})

test('configuration feedback groups all missing names and returns only exact paper or repo passage numbers',()=>{
  const {raw,context}=routeFixture()
  const [skill]=raw.items
  const resource={type:'model',required:true,name:'Local model',configRef:'WEIGHT_DIR'}
  skill.requiredResources=[resource,{...resource,configRef:'DATA_DIR'}]
  const peer=structuredClone(skill)
  peer.id='second-target'
  peer.requiredResources=[resource,{...resource,configRef:'CACHE_DIR'}]
  raw.items.push(peer)
  context.passages=[
    {sourceRef:'paper:1',quote:'WEIGHT_DIR_FALLBACK and NEW_DATA_DIR'},
    {sourceRef:'repo:1',quote:'Set WEIGHT_DIR to private-value before use.'},
    {sourceRef:'catalog:1',quote:'DATA_DIR'},
    {sourceRef:'paper:1',quote:'See CACHE_DIR and WEIGHT_DIR.'}]
  assert.throws(()=>makeRoutingPlan(raw,context),error=>{
    const issues=JSON.parse(error.message.slice(error.message.indexOf('[{')))
    assert.deepEqual(issues,[
      {configRef:'WEIGHT_DIR',itemIds:['check-list','second-target'],passageIds:[1,3]},
      {configRef:'DATA_DIR',itemIds:['check-list'],passageIds:[]},
      {configRef:'CACHE_DIR',itemIds:['second-target'],passageIds:[3]},
    ])
    assert.doesNotMatch(error.message,/private-value/)
    return true
  })
  skill.requiredResources[0]={...resource,name:'folder/file'}
  assert.throws(()=>makeRoutingPlan(raw,context),/资源名只写/)
})

test('a boolean switch is insufficient evidence for a resource, without ignoring a genuine second citation',async()=>{
  const {raw,context}=routeFixture()
  const [item]=raw.items
  const ref='LOCAL_MODE'
  item.requiredResources=[{type:'dataset',name:'Cached inputs',required:true,configRef:ref}]
  const declare=quote=>{
    context.sources.set('repo:1',quote)
    item.declarations.push({kind:'environment-ref',resourceRef:'repo:1',evidence:{sourceRef:'repo:1',quote}})
  }
  declare('Use the cached material offline (`LOCAL_MODE=1`).')
  assert.throws(()=>makeRoutingPlan(raw,context),/开关赋值/)
  assert.equal(makeRoutingPlan(raw,context,true).items[0].decision,'skip')
  const {flagOnlyConfig}=await import('../commands/create/paper2plugin/routing.ts')
  for(const value of ['0', '"on"', "'False'", 'true']) {
    item.declarations.at(-1).evidence.quote='Set LOCAL_MODE = '+value+' before launch.'
    assert.equal(flagOnlyConfig(item,ref),true)
  }
  for(const value of ['1/data','1.0','on-server','truepath','100','/data/labels']) {
    item.declarations.at(-1).evidence.quote='Set LOCAL_MODE='+value
    assert.equal(flagOnlyConfig(item,ref),false)
  }
  item.declarations.pop()
  declare('Read the data directory from LOCAL_MODE with explicit path resolution.')
  assert.deepEqual(makeRoutingPlan(raw,context).items[0].requiredResources,item.requiredResources)
})

test('proposal diagnostics return the conditional field value, target and resource scope',()=>{
  const {raw}=routeFixture()
  const reuse=raw.items[1]
  const validate=changes=>proposalItems({...raw,items:[{...reuse,...changes}]})
  assert.throws(()=>validate({decision:'skip'}),e=>e.message.includes('id='+reuse.id) &&
    e.message.includes('decision=skip') && e.message.includes('必须为 "reuse"') && e.message.includes('MCP'))
  assert.throws(()=>validate({requiredResources:[{type:'model',name:'Model',configRef:'MODEL_PATH',required:true}]}),
    /省略 requiredResources/)
  assert.throws(()=>validate({type:'unsupported'}),/可选值 .*mcp/)
  assert.throws(()=>proposalItems({schemaVersion:2,items:[]}),/该字段必须为 1/)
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
  assert.deepEqual(view().components[1].pendingDependencies,[lookup.entryId])
  assert.deepEqual(view().components[1].pendingRootDependencies,[lookup.entryId])
  assert.ok(view().nextActions.some(a=>a.action==='verify-upstream' && a.description.includes(lookup.entryId)))
  assert.ok(!view().nextActions.some(a=>a.action==='generate-checks'))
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

test('fixed comparison patterns are reviewer clues only and cannot relax the frozen task',async()=>{
  const {fixedResultPattern,skillTaskPrompt,taskResultDifferences,executionFeedback}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const {ruleReviewPrompt}=await import('../commands/create/paper2plugin/plan-review.ts')
  const expected=[{samples:[{value:32.5177}]},{samples:[{value:-7.1321}]}]
  const rounded=[{samples:[{value:32.52}]},{samples:[{value:-7.13}]}]
  const before=structuredClone({expected,rounded})
  const pattern=fixedResultPattern(expected,rounded)
  assert.equal(pattern,'display-rounding')
  assert.equal(fixedResultPattern(expected,[...expected].reverse()),'row-order')
  assert.equal(fixedResultPattern(expected,[{samples:null},rounded[1]]),'null-output')
  for(const invalid of [expected,[],null,[rounded[0],expected[1]],[rounded[0],{samples:[]}],
    [rounded[0],{samples:[{value:-7.1}]}],[rounded[0],{samples:[{value:'-7.13'}]}]])
    assert.equal(fixedResultPattern(expected,invalid),undefined)
  assert.equal(fixedResultPattern([0,0],[0,0]),undefined)
  assert.equal(fixedResultPattern([32.5177,-32.5177],[32.52,-32.52]),undefined)
  assert.equal(fixedResultPattern([2,4],[2+1e-9,4+1e-9]),undefined)
  const mismatchKinds=[]
  const fields=taskResultDifferences(expected,rounded,false,mismatchKinds)
  assert.deepEqual(fields,['results[0].samples[0].value','results[1].samples[0].value'])
  const review=ruleReviewPrompt({query:'Measure',steps:[],instructions:'Use the units in the table.',
    sources:new Map(),fields,mismatchKinds,pattern,failedFieldCount:fields.length,unconfirmedChanges:[fields[0]]})
  assert.ok(review.prompt.includes('"pattern":"display-rounding"'))
  assert.ok(review.prompt.includes('"unconfirmedChanges":["results[0].samples[0].value"]'))
  assert.doesNotMatch(review.prompt,/32\.5177|32\.52|7\.13/)
  const input=JSON.stringify([{input:'batch',fields:{samples:'measurements'}}])
  const blind=skillTaskPrompt(['measure'],input,executionFeedback(input,fields,mismatchKinds))
  assert.doesNotMatch(blind,/display-rounding|row-order|32\.5177|32\.52|7\.13|unconfirmedChanges/)
  const {caseFindings}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const feedback=caseFindings(fields,mismatchKinds,pattern)
  assert.match(feedback,/舍入/)
  assert.doesNotMatch(feedback,/32\.5177|32\.52|7\.13/)
  assert.deepEqual({expected,rounded},before)
})

test('identical fixed rows flag independently checkable branches only for the blind reviewer',async()=>{
  const {caseFindings,executionFeedback,fixedResultPattern,skillTaskPrompt,taskResultDifferences}=
    await import('../commands/create/paper2plugin/skill-cases.ts')
  const {ruleReviewPrompt}=await import('../commands/create/paper2plugin/plan-review.ts')
  const expected=[{x:0,pass:false},{x:9281,pass:true}]
  const actual=[{x:0,pass:false},{pass:false,x:0}]
  const pattern=fixedResultPattern(expected,actual)
  assert.equal(pattern,'identical-rows')
  const mismatchKinds=[]
  const fields=taskResultDifferences(expected,actual,false,mismatchKinds)
  assert.deepEqual(fields,['results[1].x','results[1].pass'])
  assert.match(caseFindings(fields,mismatchKinds,pattern),/独立状态/)
  const review=ruleReviewPrompt({query:'Check',steps:[],instructions:'Apply the rules to each sample.',
    sources:new Map(),fields,mismatchKinds,pattern})
  assert.match(review.prompt,/"pattern":"identical-rows"/)
  assert.match(review.prompt,/不能强求不同/)
  assert.doesNotMatch(review.prompt,/9281/)
  const input=JSON.stringify([{input:'first',fields:{x:'total',pass:'flag'}},{input:'second',fields:{x:'total',pass:'flag'}}])
  const blind=skillTaskPrompt(['check'],input,executionFeedback(input,fields,mismatchKinds))
  assert.doesNotMatch(blind,/identical-rows|两条实跑结果完全相同|9281/)
  const twice=value=>[value,structuredClone(value)]
  const sample=n=>({rows:[{value:n}]})
  assert.equal(fixedResultPattern([sample(1),sample(2)],twice(sample(0))),'identical-rows')
  for(const [ref,got] of [
    [twice(sample(1)),twice(sample(0))],[[sample(1),sample(1+1e-9)],twice(sample(0))],
    [[sample(1),sample(2)],twice({rows:[{value:0,extra:1}]})],
    [[sample(1),sample(2)],twice({rows:[]})],[[sample(1),sample(2)],twice(sample('0'))],
    [[sample(1),sample(2)],twice({})],[[{a:1},{b:2}],twice({a:0,b:0})],
    [[1,2],[0,0]],[[[1],[2]],[[0],[0]]],[[sample(1),sample(2)],[sample(0),sample(1e-12)]]
  ])assert.equal(fixedResultPattern(ref,got),undefined)
  assert.equal(fixedResultPattern([sample(1),sample(2)],twice(sample(null))),'null-output')
  assert.equal(fixedResultPattern([sample(1.12),sample(1.14)],twice(sample(1.1))),'display-rounding')
})

test('only stable, comparable differences are marked as new after a Skill revision',async()=>{
  const {revisionDifferences}=await import('../commands/create/paper2plugin/skill-recheck.ts')
  const run=(draftId,action,sessionId,...differences)=>({draftId,action,sessionId,differences})
  const a='results[0].count',b='results[1].rate',c='results[1].flag',d='results[0].table[1].score'
  const prev=[run('a','initial','1',a),run('a','execute','2','results[0].table.length')]
  const first=run('b','revise','3',a,b,d)
  const next=run('b','execute','4',a,b,c,d)
  assert.deepEqual(revisionDifferences([]),{changed:[],uncertain:[]})
  assert.deepEqual(revisionDifferences([first,next]),{changed:[],uncertain:[]})
  assert.deepEqual(revisionDifferences([...prev,first]),{changed:[],uncertain:[a,b,d]})
  assert.deepEqual(revisionDifferences([...prev,first,next]),{changed:[b],uncertain:[a,c,d]})
  assert.deepEqual(revisionDifferences([...prev,first,{...next,sessionId:'3'}]).changed,[])
  for(const blocked of ['results','results.length'])
    assert.deepEqual(revisionDifferences([run('a','initial','1',blocked),first,next]).changed,[])
  assert.deepEqual(revisionDifferences([run('a','initial','1','results[1]'),first,next]).changed,[a,d])
  assert.deepEqual(revisionDifferences([run('a','initial','1','results[0].table[1]'),first,next]).changed,[a,b])
})

test('a focused Skill recheck can see only public field names and error kinds without answer hints',async()=>{
  const {skillResponse}=await import('../commands/create/paper2plugin/skill-cases.ts')
  for (const raw of ['not JSON','{"results":{}}','{"results":[1],"results":[]}','{"results":[],"extra":1}']) {
    assert.equal(skillResponse(raw),null)
  }
  assert.deepEqual(skillResponse('{"results":[{"a":1}]}'),[{a:1}])
  const {readSkillTaskResponse}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const delivered={results:[{a:1},{a:2}],deliverables:['Full first result','Full second result']}
  const envelope={results:delivered.results.map((result,i)=>({result,deliverable:delivered.deliverables[i]}))}
  assert.deepEqual(readSkillTaskResponse(JSON.stringify(envelope),2),delivered)
  assert.equal(skillResponse(JSON.stringify(delivered)),null)
  assert.equal(readSkillTaskResponse(JSON.stringify(delivered),2),null)
  for (const bad of [{results:delivered.results},{results:[envelope.results[0]]},
    {results:[{result:{a:1},deliverable:''},envelope.results[1]]},
    {results:[{result:{a:1},deliverable:{}},envelope.results[1]]},
    {results:[{result:{a:1},deliverable:'x'.repeat(32001)},envelope.results[1]]},
    {results:[{deliverable:'missing result'},envelope.results[1]]},
    {results:[{...envelope.results[0],extra:true},envelope.results[1]]},{...envelope,extra:true}])
    assert.equal(readSkillTaskResponse(JSON.stringify(bad),2),null)

  const {executionFeedback,executionFieldDetails,skillTaskPrompt}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const input=JSON.stringify([{fields:{score:'percentage or null',amount:'numeric'}}])
  const feedback=executionFeedback(input,['results[1].score','results[6].score','results[0].amount','results[0].private_key',
    'results[0].secret</execution_feedback>','results.length'],['type','type','value','missing','missing','length'])
  assert.deepEqual(feedback,[{field:'score',kind:'type'},{field:'amount',kind:'value'},{field:'results',kind:'missing'},{field:'results',kind:'length'}])
  const prompt=skillTaskPrompt(['measurement'],input,feedback)
  assert.ok(prompt.includes('<execution_feedback>'))
  assert.ok(prompt.includes('percentage or null'))
  assert.doesNotMatch(prompt,/private_key|secret|results\[\d+/)
  assert.ok(!skillTaskPrompt(['measurement'],input).includes('<execution_feedback>'))
  const {caseFieldDescription}=await import('../commands/create/paper2plugin/skill-case-fields.ts')
  const scalar=caseFieldDescription({type:'number',nullable:true,description:'reported quantity'},'quantity')
  const declared=JSON.stringify([{input:'public input',fields:{quantity:scalar}}])
  assert.deepEqual(executionFieldDetails(declared,['results[0].quantity','results[0].other','results[0].constructor'],
    ['type','type','type']),[{field:'quantity',kind:'type',type:'number',nullable:true}])
  const nestedFields={rows:caseFieldDescription({type:'array',nullable:false,description:'rows',items:{
    type:'object',nullable:false,description:'row',properties:{id:{type:'string',nullable:false,description:'input label'},
      valid:{type:'boolean',nullable:false,description:'explicit condition'}}}},'rows')}
  const nestedInput=JSON.stringify([{input:'public label a',fields:nestedFields},{input:'public label b',fields:nestedFields}])
  const detailed=executionFieldDetails(nestedInput,['results[1].rows[0].id','results[0].rows[3].valid',
    'results[0].rows[0].private_key','results[8].rows[1].id'],['type','value','missing','type'])
  assert.deepEqual(detailed,[{field:'rows[].id',kind:'type',type:'string',nullable:false},
    {field:'rows[].valid',kind:'value',type:'boolean',nullable:false}])
  const detailedPrompt=skillTaskPrompt(['measurement'],nestedInput,[{field:'rows',kind:'type'}],undefined,false,undefined,detailed)
  assert(detailedPrompt.includes('<execution_field_details>'))
  assert.doesNotMatch(detailedPrompt,/private_key|results\[\d+\]|rows\[\d+\]/)

  for (const data of ['free text with "amount"',JSON.stringify([{input:'amount',fields:{score:'percentage'}}])]) {
    assert.deepEqual(executionFeedback(data,['results[1].amount'],['value']),[{field:'results',kind:'value'}])
  }
})

test('paper case feedback isolates both rows and aggregates fresh Skill loads without falling back on incomplete replies',async t=>{
  const {isolatedSkillRows}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const skills=[{name:'count',body:'count entries',manifest:'counter'}]
  const feedback=[{field:'count',kind:'type'}]
  const input=JSON.stringify(['first-row','last-row'].map(input=>({input,fields:{count:'number | null。count'}})))
  const reply=id=>({response:JSON.stringify({results:[{count:id}]}),sessionId:'row-'+id,
    profile:'test',model:'solver',attempts:1,loaded:['count'],loadRetries:id,
    usage:{inputTokens:10,outputTokens:5,totalTokens:15,cachedInputTokens:2,modelCalls:1,messagesWithoutUsage:0,accounting:'reported'}})
  const barrier=Promise.withResolvers()
  const requests=[]
  const {session,results}=await isolatedSkillRows(input,skills,feedback,async(prompt,loaded)=>{
    const i=requests.length
    requests.push(prompt)
    assert.deepEqual(loaded,skills)
    if(i) barrier.resolve()
    else await barrier.promise
    return reply(i)
  })
  assert.deepEqual(results,[{count:0},{count:1}])
  assert.deepEqual(session.rowSessions.map(r=>[r.index,r.sessionId]),[[0,'row-0'],[1,'row-1']])
  assert.equal(session.attempts,2)
  assert.equal(session.loadRetries,1)
  assert.equal(session.usage.totalTokens,30)
  assert.equal(session.usage.cachedInputTokens,4)
  assert.equal(session.usage.modelCalls,2)
  for (const [i,prompt] of requests.entries()) {
    assert.match(prompt,/<execution_feedback>/)
    assert.match(prompt,/<result_shape>\n{"count":1/)
    assert.ok(prompt.includes(i?'last-row':'first-row'))
    assert.ok(!prompt.includes(i?'first-row':'last-row'))
  }
  const withOutput=await isolatedSkillRows(input,skills,feedback,async prompt=>{
    const row=prompt.includes('first-row')?0:1
    assert.match(prompt,/<delivery_contract>\n{"count":1}/)
    return {...reply(row),response:JSON.stringify({results:[{result:{count:row},deliverable:'Count '+row}]})}
  },true)
  assert.deepEqual(withOutput.results,[{count:0},{count:1}])
  assert.deepEqual(withOutput.deliverables,['Count 0','Count 1'])
  const blind=await isolatedSkillRows(input,skills,undefined,async prompt=>{
    assert.doesNotMatch(prompt,/<execution_feedback>/)
    const row=prompt.includes('first-row')?0:1
    assert.match(prompt,/<delivery_contract>\n{"count":1}/)
    return {...reply(row),response:JSON.stringify({results:[{result:{count:row},deliverable:'Count '+row}]})}
  },true)
  assert.deepEqual(blind.results,withOutput.results)
  assert.deepEqual(blind.deliverables,withOutput.deliverables)
  assert.deepEqual(blind.session.rowSessions,withOutput.session.rowSessions)
  const missingDelivery=await isolatedSkillRows(input,skills,feedback,async prompt=>{
    assert.match(prompt,/<response_format_feedback>\n\["invalid-json"\]/)
    const row=prompt.includes('first-row')?0:1
    return {...reply(row),response:JSON.stringify({results:[{result:{count:row}}]})}
  },true,['invalid-json'])
  assert.equal(missingDelivery.results,null)
  assert.deepEqual(missingDelivery.responseIssues,['missing-deliverables'])
  const solve=(patch)=>isolatedSkillRows(input,skills,feedback,async prompt=>
    prompt.includes('first-row')?reply(0):{...reply(1),...patch})
  for (const response of ['wrong','{"results":[]}','{"results":[1,2]}']) assert.equal((await solve({response})).results,null)
  for (const patch of [{sessionId:'row-0'},{profile:'wrong'},{model:'other'},{loaded:[]}]) await assert.rejects(solve(patch))
  await assert.rejects(isolatedSkillRows('arbitrary',skills,feedback,async()=>assert.fail()))

  // A serial deployment should give each row its own full task deadline.
  // The two fresh calls are still required and keep their original order.
  const root=await mkdtemp(join(tmpdir(),'row-quotas-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const keys=['DSH_MED_BATCH_QUOTA_DIR','DSH_MED_BATCH_PACE_DIR','DSH_MED_BATCH_RPM','DSH_MED_BATCH_PROVIDER_CONCURRENCY']
  const prior=keys.map(key=>process.env[key])
  t.after(()=>keys.forEach((key,i)=>{
    if(prior[i]===undefined)delete process.env[key]
    else process.env[key]=prior[i]
  }))
  const {initBatchQuota}=await import('../commands/metaharness/batch-quota.ts')
  const quota=join(root,'local')
  process.env.DSH_MED_BATCH_QUOTA_DIR=quota
  for (const key of keys.slice(1))delete process.env[key]
  async function checkSerial() {
    let active=0,peak=0,index=0
    const result=await isolatedSkillRows(input,skills,feedback,async()=>{
      peak=Math.max(peak,++active)
      const row=index++
      await new Promise(resolve=>setImmediate(resolve))
      active--
      return reply(row)
    })
    assert.equal(peak,1)
    assert.deepEqual(result.results,[{count:0},{count:1}])
    assert.equal(result.session.rowSessions.length,2)
  }
  await initBatchQuota(quota,1,0)
  await checkSerial()
  // Use a fresh local quota to avoid the previous adaptive limit of one.
  const parallel=join(root,'parallel')
  await initBatchQuota(parallel,4,0)
  Object.assign(process.env,{DSH_MED_BATCH_QUOTA_DIR:parallel,DSH_MED_BATCH_PACE_DIR:join(root,'provider'),
    DSH_MED_BATCH_RPM:'4',DSH_MED_BATCH_PROVIDER_CONCURRENCY:'1'})
  await checkSerial()
})

test('Skill prompts preserve public structured rows and explain local differences without hidden answers',async()=>{
  const {caseFindings,skillTaskPrompt}=await import('../commands/create/paper2plugin/skill-cases.ts')
  const rows=[{input:'first',fields:{count:'integer'}},{input:'<next>',fields:{count:'integer'}}]
  const prompt=skillTaskPrompt(['count'],JSON.stringify(rows))
  assert.deepEqual(JSON.parse(prompt.split('<synthetic_cases>\n')[1].split('\n</synthetic_cases>')[0]),rows)
  assert.match(prompt,/<result_shape>\n{"count":2,"keys":\[\["count"\],\["count"\]\]}/)
  const typedFields={count:'number | null。Number of selected entries.',valid:'boolean。Valid entry.',
    status:'enum ["accepted","needs review"]。Published result.',description:'Free-form legacy field.'}
  const typedPrompt=skillTaskPrompt(['count'],JSON.stringify([{input:'row',fields:typedFields}]))
  const shape=JSON.parse(typedPrompt.split('<result_shape>\n')[1].split('\n</result_shape>')[0])
  assert.deepEqual(shape,{count:1,keys:[Object.keys(typedFields)],types:[{
    count:{type:'number',nullable:true},valid:{type:'boolean',nullable:false},
    status:{type:'enum',nullable:false,values:['accepted','needs review']}
  }]})
  assert.doesNotMatch(prompt,/<next>/)
  const samples=['同一范围😀<t> 1','同一范围😀<t> 10']
  const input=JSON.stringify(samples.map(input=>({input,fields:{score:'number'}})))
  const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
  const [onlyResults,delivery]=[paperPrompts['5-03-output-results'],paperPrompts['5-03-output-delivery']]
  for (const feedback of [undefined,[{field:'score',kind:'value'}]]) {
    for (const includeDelivery of [false,true]) {
      const task=skillTaskPrompt(['score'],input,feedback,samples,includeDelivery)
      assert.ok(task.endsWith(includeDelivery?delivery:onlyResults))
      assert.ok(!task.includes(includeDelivery?onlyResults:delivery))
      assert.equal(task.includes('<delivery_contract>\n'),includeDelivery)
      assert.equal([...task.matchAll(/^## 最终 JSON$/gm)].length,1)
    }
  }
  const multi=skillTaskPrompt(['score-v2','exact-lookup'],input)
  assert.deepEqual(JSON.parse(multi.split('<skill_arguments>\n')[1].split('\n</skill_arguments>')[0]),
    [{name:'score-v2'},{name:'exact-lookup'}])
  const windowed=skillTaskPrompt(['score'],input,undefined,samples)
  const windows=JSON.parse(windowed.split('<input_windows>\n')[1].split('\n</input_windows>')[0])
  assert.deepEqual(windows.map(w=>w.text),['','0'])
  assert.deepEqual(windows.map(w=>w.before+w.text+w.after),samples)
  assert.doesNotMatch(windowed,/<t>/)
  for(const other of [undefined,[...samples].reverse(),['x','y']]) {
    assert.doesNotMatch(skillTaskPrompt(['score'],input,undefined,other),/<input_windows>\n/)
  }
  for (const free of ['free form',JSON.stringify([{input:'item',fields:{},expected:{x:4}}])]) {
    assert.doesNotMatch(skillTaskPrompt(['count'],free),/<result_shape>\n/)
  }
  const message=caseFindings(['results[0].total','results[1].score','results.length'],['missing','type','length'])
  assert.match(message,/第 1 条的 total 缺少字段.*第 2 条的 score 返回类型不符.*results 返回条数不符/)
  assert.doesNotMatch(caseFindings(['results[1].<malformed>'],['value']),/malformed/)
})

test('DSH repair locates rejected anchors in the current source without applying or logging them',async()=>{
  const {EditAnchorError,repairedModule}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const code='function first(value) {\n  return value;\n}\nfunction second(value) {\n  return value;\n}'
  const reject=(before,lines)=>assert.throws(()=>repairedModule(code,[{before,after:'not a real fix'}],'tests.mjs'),error=>{
    assert(error instanceof EditAnchorError)
    assert.deepEqual(error.excerpts.map(x=>x.line),lines)
    assert(error.excerpts.every(x=>code.includes(x.source)))
    assert(!error.message.includes('return value') && !error.message.includes('not a real fix'))
    return true
  })
  reject('return value;', [2,5])
  reject('function first(value) {\n return value;', [1])
  reject('missing code', [])
  assert.equal(repairedModule(code,[{before:'function second(value) {\n  return value;',after:'function second(value) {\n  return !value;'}],'tests.mjs'),code.replace(/return value;\n}$/, 'return !value;\n}'))
})

test('DSH receives bounded source-only locations for multiple rejected edits in a single proposal',async()=>{
  const {EditAnchorError,repairedModule}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const code='function left(x) { return x; }\nfunction right(x) { return x; }'
  const apply=items=>repairedModule(code,items.map(before=>({before,after:'untrusted proposal'})),'index.mjs')
  assert.throws(()=>apply(['return x;', 'untrusted fragment with function right(x) { return x; }',
    'function left(x)', 'left(x)', 'function right(x)', 'right(x)', 'other missing']),error=>{
    assert(error instanceof EditAnchorError)
    assert.match(error.message,/edit 1: before is ambiguous.*edit 2: before not found.*edit 4: overlapping edits with edit 3.*edit 6: overlapping edits with edit 5.*\+1 more/)
    assert.deepEqual(error.excerpts.map(x=>x.edit),[1,2,4,6])
    assert(error.excerpts.every(x=>code.includes(x.source) && x.source.length<=158))
    assert(!JSON.stringify([error.message,error.excerpts]).includes('untrusted'))
    assert(error.message.length<400)
    return true
  })
  assert.throws(()=>apply(['function left(x)', 'left(x)', '(x) { return x; }\n']),/edit 3: overlapping edits with edit 1/)
})

test('DSH repair only changes unambiguous non-overlapping fragments from the reviewed module', async () => {
  const {repairedModule,requirePluginChange,moduleChanged,pluginFile} = await import('../commands/create/paper2plugin/plugin-edits.ts')
  assert.equal(pluginFile(pluginFile('x()')),'// LOCKED: false\nx()')
  assert.equal(moduleChanged('let x="abc";','// LOCKED: false\nlet x = \'abc\' /* keep */'),false)
  assert.equal(moduleChanged('let x=1n','let x=2n'),true)
  assert.equal(moduleChanged('function f(){return 1}','function f(){return\n1}'),true)
  assert.equal(moduleChanged('bad(','bad()'),true)
  assert.equal(moduleChanged('let r=/a/i','let r=/b/i'),true)
  assert.equal(moduleChanged('const x = "a b"','const x = "ab"'),true)
  const apply = edits => repairedModule('let a = 1\nlet b = 2', edits, 'index.mjs')
  assert.equal(apply([{before:'b = 2',after:"b = '$&'"},{before:'a = 1',after:'a = 7'}]),"let a = 7\nlet b = '$&'")
  assert.equal(apply([]),'let a = 1\nlet b = 2')
  assert.equal(apply([{before:'let b = 2',after:''}]),'let a = 1')
  assert.throws(()=>apply([{before:'let',after:'const'}]),/ambiguous/)
  assert.equal(apply([{line:2,before:'let',after:'const'}]),'let a = 1\nconst b = 2')
  assert.throws(()=>apply([{line:2,before:'a = 1',after:'a = 3'}]),/before not found/)
  assert.throws(()=>apply([{line:1,before:'let',after:'const'},{before:'let a',after:'var a'}]),/overlap/)
  assert.throws(()=>apply([{before:'a = 1',after:'a = 2'},{before:'a = 2',after:'a = 3'}]),/not found/)
  assert.throws(()=>apply([{before:'a = 1',after:'a = 2'},{before:'1',after:'3'}]),/overlapping/)
  const original={plugin:apply([]),tests:'test()'}
  const same=apply([{before:'a',after:'a'}])
  assert.throws(()=>requirePluginChange(original,{plugin:same,tests:'// LOCKED: false\ntest()\n'}),/unchanged/)
  assert.doesNotThrow(()=>requirePluginChange(original,{plugin:same,tests:'test(1)'}))
  assert.equal(apply([{before:'a',after:'a'},{before:'b',after:'d'}]),'let a = 1\nlet d = 2')
  assert.throws(()=>apply([{before:'let',after:'let'},{before:'b',after:'d'}]),/ambiguous/)
  assert.throws(()=>apply([{before:'absent',after:'absent'},{before:'b',after:'d'}]),/not found/)
  assert.throws(()=>apply([{before:'a = 1',after:'a = 1'},{before:'1',after:'3'}]),/overlapping/)
  assert.throws(()=>apply([{before:'a',after:'b',path:'checks.mjs'}]),/unknown field/)
  assert.throws(()=>apply(Array(25).fill({})),/at most 24/)
  assert.throws(()=>apply([{before:'1',after:null}]),/invalid/)
})

test('plugin syntax drafts keep progress for one round only and reject regressions to another file',async()=>{
  const {pluginSyntaxDraft}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const plugin='const a=;\nconst b=;'
  const tests='const c=;'
  const next='const a=1;\nconst b=;'
  const clean='const c=3;'
  const draft=pluginSyntaxDraft(plugin,tests)
  await assert.rejects(draft.check(next,clean),/index\.mjs:2/)
  assert.equal(draft.current.plugin,next)
  assert.equal(draft.current.tests,clean)
  assert.equal(draft.remaining.length,1)
  await assert.rejects(draft.check('const a=1;',tests),/tests\.mjs/)
  assert.equal(draft.current.plugin,next)
  assert.equal(draft.current.tests,clean)
  const fixed='const a=1;\nconst b=2;'
  await draft.check(fixed,clean)
  const fresh=pluginSyntaxDraft(fixed,clean)
  await assert.rejects(fresh.check(next,tests),/SyntaxError/)
  assert.equal(fresh.remaining,undefined)
  assert.deepEqual(fresh.current,{plugin:fixed,tests:clean})
})

test('plugin edits are syntax checked without executing the module and both controls must pass',async()=>{
  const {checkModuleSyntax,passingControls,controlFailure}=await import('../commands/create/paper2plugin/tool-contract.ts')
  await checkModuleSyntax('index.mjs','throw Error("do not execute")')
  await assert.rejects(checkModuleSyntax('tests.mjs','let x; let x;'),/tests.mjs syntax\/load error: tests.mjs:1/)
  const positive='ok 1 - positive\r\n', negative='ok 2 - negative'
  assert(passingControls(positive+negative))
  assert.equal(controlFailure(positive+negative),undefined)
  const named=positive+negative+': missing input'
  assert(!passingControls(named))
  assert.match(controlFailure(named),/Missing: negative\. Use exactly test\('negative', \.\.\.\).*Preserve the original inputs/)
  assert.match(controlFailure('ok 1 - positive: yes\nok 2 - negative # TODO'),/Missing: positive, negative\./)
  assert.equal(controlFailure(named+'\nok 3 - negative'),undefined)
  for(const extra of [' # TODO',' # SKIP',' replacement']) assert(!passingControls(positive+negative+extra))
  assert(!passingControls(positive+'    '+negative))
})

test('repair diagnostics preserve the first assertion across long install paths and resolve only submitted module lines',async()=>{
  const {testFailureDetail,failingSourceLines}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const root='/temporary/'+'long-directory/'.repeat(38)+'target'
  const test='not ok 1 - positive\n  ---\n  duration_ms: 1.222\n  location: '+root+'/tests.mjs:2:1\n  error: value is not iterable\n  stack: |\n    parse (file://'+root+'/index.mjs:3:4)\n  ...\n# Subtest: second\nnot ok 2 - second'
  const first=testFailureDetail({stdout:test,stderr:''},root)
  assert.match(first,/value is not iterable/)
  assert.doesNotMatch(first,/second|temporary|duration_ms/)
  assert.deepEqual(failingSourceLines(first+' /unknown.mjs:3:4 tests.mjs:81:2','a\nb\nreturn [...v]','a\ntest1()'),{
    'tests.mjs:2':'test1()','index.mjs:3':'return [...v]'})
  assert.deepEqual(failingSourceLines(first+' index.mjs:1:1','b\nreturn [...v]','test1()',1),{
    'tests.mjs:1':'test1()','index.mjs:2':'return [...v]'})
})

test('TAP diagnostics keep module locations across native, escaped and URL-encoded scratch paths',async()=>{
  const {testFailureDetail}=await import('../commands/create/paper2plugin/tool-contract.ts')
  for(const root of ['/tmp/预检 #20%/med-prefreeze-abc123','C:\\预检 #20%\\med-prefreeze-abc123']){
    const windows=root.startsWith('C:')
    const separator=windows?'\\':'/'
    const url=pathToFileURL(root,{windows}).href
    const file=root+separator+'tests.mjs:2:1'
    const escaped=JSON.stringify(file).slice(1,-1)
    const stdout='not ok 1 - positive\n  location: '+file+'\n  error: '+escaped+'\n  stack: |\n    parse ('+url+'/index.mjs:3:4)\n'
      +'# Subtest: second\nnot ok 2 - second\n  error: '+url+'/tests.mjs:7 wrong length\n'
    const diagnosis=testFailureDetail({stdout,stderr:''},root)
    assert.match(diagnosis,/location: tests\.mjs:2:1\n  error: tests\.mjs:2:1/)
    assert.match(diagnosis,/parse \(index\.mjs:3:4\)/)
    assert.match(diagnosis,/second tests\.mjs:7 tests\.mjs:7 wrong length/)
    assert.doesNotMatch(diagnosis,/file:|预检|%20|med-prefreeze/)
    const load='# '+url+'/index.mjs:3:4\n# SyntaxError: unexpected token\nnot ok 1 - tests.mjs'
    assert.match(testFailureDetail({stdout:load,stderr:''},root+separator),/^index\.mjs:3:4\nSyntaxError/)
    const sibling=root+'-other'+separator+'tests.mjs:1'
    assert.equal(testFailureDetail({stderr:sibling,stdout:''},root),sibling)
  }
})

test('plugin verification retains the native stack privately and omits the installed path from feedback',async t=>{
  const {writeFile,readFile}=await import('node:fs/promises')
  const {verifyGeneratedPlugin,GeneratedPluginVerificationError}=await import('../commands/create/generated-plugin-install.ts')
  const root=await mkdtemp(join(tmpdir(),'安装 #20% '))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await writeFile(join(root,'index.mjs'),"throw new Error('registration failed')")
  await writeFile(join(root,'tests.mjs'),"import test from 'node:test'\ntest('smoke',()=>{})")
  await assert.rejects(verifyGeneratedPlugin(root,undefined,root),error=>{
    assert.ok(error instanceof GeneratedPluginVerificationError)
    assert.match(error.message,/native contract.*index\.mjs:1/s)
    assert.match(error.message,/registration failed/)
    assert.doesNotMatch(error.message,/安装 #|%20%23|%E5%AE%89/)
    return true
  })
  const raw=JSON.parse(await readFile(join(root,'verification.json'),'utf8'))
  assert.equal(raw.passed,false)
  assert.match(raw.contract.stderr,/%20%23/)
})

test('TAP feedback includes related assertions and missing controls without mixing stack locations',async()=>{
  const {testFailureDetail,firstTestFailure}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const block=(n,name,line,msg)=>`# Subtest: ${name}\nnot ok ${n} - ${name}\n  ---\n  location: '/d/tests.mjs:1:2'\n  error: |-\n    ${msg}\n  code: ERR_ASSERTION\n  stack: |-\n    TestContext.<anonymous> (file:///d/tests.mjs:${line}:3)\n  ...\n`
  const stdout=block(1,'positive',2,'wrong choice')+'# Subtest: good\nok 2 - good\n'+
    block(3,'empty input',4,'wrong length')+block(4,'extra',5,'bad sk-'+'X'.repeat(24))+
    block(5,'skip # SKIP',6,'hidden')+block(6,'last failure',7,'another')+block(7,'case four',8,'bad')+block(8,'omitted',9,'bad')
  const result=testFailureDetail({stdout,stderr:''},'/d',true)
  assert.match(result,/wrong choice/)
  assert.match(result,/Other failed tests: empty input tests\.mjs:4 wrong length/)
  assert.match(result,/Missing top-level node:test controls: negative/)
  assert.doesNotMatch(result,/good|hidden|\/d\/|omitted|XXXXXXXX/)
  const first=firstTestFailure(result,'start\nfirst\nend\nsecond',[])
  assert.equal(first.name,'positive')
  assert.equal(first.installedLine,2)
  assert.equal(first.error,'|- wrong choice')
  assert.equal(firstTestFailure(result.replace(/  stack:[\s\S]*?Other failed tests:/,'Other failed tests:'),'line\n'.repeat(15),[]).installedLine,undefined)
  assert.doesNotMatch(testFailureDetail({stdout,stderr:''},'/d'),/Missing top-level/)
})

test('expanding a method review keeps every previously selected passage',async()=>{
  const {extendRankedSpans}=await import('../commands/create/paper2plugin/evidence.ts')
  const spans=[{start:0,end:6},{start:20,end:27},{start:9,end:13},{start:31,end:34}]
  for(const [capacity,indices] of [[10,[0,2]],[13,[0,2,3]],[17,[0,2,1]],[20,[0,2,1,3]]])
    assert.deepEqual(extendRankedSpans(spans,10,capacity),indices.map(i=>spans[i]))
  assert.deepEqual(extendRankedSpans(spans,10),[spans[0],spans[2]])
  assert.throws(()=>extendRankedSpans(spans,10,9),/budgets/)
  assert.throws(()=>extendRankedSpans([{start:6,end:4}],10),/span/)
})

test('Skill evidence keeps later citations while merging overlapping windows in each source',async()=>{
  const {skillPassages}=await import('../commands/create/paper2plugin/route-skill.ts')
  const {mergeSpans}=await import('../commands/create/paper2plugin/evidence.ts')
  const spans=[{start:8,end:10},{start:0,end:5},{start:1,end:3},{start:4,end:6},{start:10,end:12}]
  assert.deepEqual(mergeSpans(spans),[{start:0,end:6},{start:8,end:12}])
  assert.deepEqual(spans[0],{start:8,end:10})
  const quotes=Array.from({length:12},(_,i)=>'Count records under condition '+i+'.')
  const source=quotes.map(q=>'📌'.repeat(1700)+q).join('')+'📌'.repeat(900)
  const proofs=quotes.map(quote=>({sourceRef:'paper:1',quote}))
  const second={sourceRef:'paper:2',quote:'Apply exclusions before the next operation.'}
  const needs=[{parts:[{evidence:proofs[0],supplementaryEvidence:proofs.slice(1)},{evidence:second}]}]
  const other='Another document. '+second.quote
  const sources=new Map([['paper:1',source],['paper:2',other],['paper:3','Uncited material']])
  const {passages}=skillPassages(needs,[proofs[0],proofs[0]],sources)
  assert.deepEqual(passages,skillPassages(needs,[proofs[0]],sources).passages)
  assert.deepEqual(passages.filter(s=>s.includes(second.quote)),[other])
  for (const q of quotes) assert.equal(passages.filter(s=>s.includes(q)).length,1)
  for (const p of passages) {
    assert(p.isWellFormed() && (source.includes(p) || other.includes(p)))
    assert(!p.includes('Uncited material'))
  }
  assert(passages.join('').length<=8192+32000)
  const large=Array.from({length:32},(_,i)=>({sourceRef:'repo:1',quote:String(i).padStart(3,'0')+'a'.repeat(1197)}))
  const input=large.map(p=>({evidence:p}))
  const output=skillPassages(input,[],new Map([['repo:1',large.map(p=>p.quote).join(' ')]]))
  assert(output.passages.join('').length<=32000)
  assert.deepEqual(output.parts,input)
})

test('long mechanism prompts carry every cited passage with its neighbours and preserve ambiguous material',async()=>{
  const {promptMaterials}=await import('../commands/create/paper2plugin/index.ts')
  const quote='Use a deterministic score before each decision.'
  const later='Stop at the third retry.'
  const text='a'.repeat(9000)+'Before. '+quote+' After.'+'b'.repeat(9300)+later
  const materials=[{sha256:'a'.repeat(64),name:'method',text}]
  const proof=q=>({sourceRef:'paper:1',quote:q})
  const [excerpt]=promptMaterials(materials,90000,[proof(later),proof(quote)])
  assert(excerpt.truncated && excerpt.text.length<5200 && excerpt.text.includes('Before. '+quote+' After.'))
  assert(excerpt.text.endsWith(later) && excerpt.sha256===materials[0].sha256)
  assert.equal(promptMaterials(materials)[0].text,text)
  assert.equal(promptMaterials(materials,90000,[proof(quote),proof('absent substring')])[0].text,text)
  assert.equal(promptMaterials(materials,90000,[proof('a'.repeat(20))])[0].text,text)
  assert.equal(promptMaterials(materials,90000,[{sourceRef:'repo:1',quote}])[0].text,text)
})

test('repair prompts resolve stack lines against installed bytes and edits against DSH source',async()=>{
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const {repairedModule,pluginSourceLines}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const plugin='function run() {\n  return service.call()\n}', tests='test("positive",run)'
  const installed={plugin:'// LOCKED: false\n\n'+plugin+'\n',tests:'// LOCKED: false\n'+tests+'\n'}
  const prompt=paperPluginPrompt('review',[],undefined,{plugin,tests,installed,
    remainingSyntax:['index.mjs unresolved references: line 2: service is not defined.','tests.mjs syntax/load error: tests.mjs:1'],
    failure:'at run (file:///tmp/dir/index.mjs:4:3) at tests.mjs:2:1'})
  const section=name=>JSON.parse(prompt.split('<'+name+'>')[1].split('</'+name+'>')[0])
  assert.deepEqual(section('repair_request').failingSourceLines,{'index.mjs:4':'return service.call()','tests.mjs:2':tests})
  assert.deepEqual(section('repair_request').currentSourceLines,{'index.mjs:2':'return service.call()'})
  const {pluginMjs,testsMjs}=section('current_artifacts')
  assert.deepEqual(pluginMjs,pluginSourceLines(plugin,'index.mjs'))
  assert.deepEqual(pluginMjs.map(([,source])=>source).join('\n'),plugin)
  assert.deepEqual(testsMjs,[[1,tests]])
  assert.equal(repairedModule(plugin,[{ref:pluginMjs[1][2],after:'  return 42'}],'index.mjs'),'function run() {\n  return 42\n}')
})

test('a partial compiler repair keeps current module diagnostics separate from prior installed lines',async()=>{
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const {pluginSourceLines}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const plugin='export const value = 2;'
  const tests='const input = {\n  value: 2\n  signal: null\n};'
  const rejections=['Static progress retained in that attempt\'s scratch: index.mjs. Prior syntax failure.']
  const prompt=paperPluginPrompt('review',[],undefined,{plugin,tests,allowTestsRepair:true,stage:'plugin-verification',
    installed:{plugin:'// LOCKED: false\nexport const value = ;',tests},
    failure:'old index.mjs:2 SyntaxError: Unexpected token ;',
    remainingSyntax:['tests.mjs syntax/load error: tests.mjs:3 SyntaxError: Unexpected identifier'],
    rejections})
  const request=JSON.parse(prompt.split('<repair_request>')[1].split('</repair_request>')[0])
  assert.deepEqual(request.syntaxModules,[
    {module:'index.mjs',status:'passed',context:[]},
    {module:'tests.mjs',status:'needs-repair',context:pluginSourceLines(tests,'tests.mjs')},
  ])
  assert.deepEqual(request.sameRoundRejections,rejections)
  assert(!Object.hasOwn(request,'failingSourceLines') && !Object.hasOwn(request,'failureDiagnostic'))
  assert.doesNotMatch(prompt,/old index\.mjs:2/)
})

test('complete-source repair proposals keep the current stage permissions and artifacts',async()=>{
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const {paperPrompts}=await import('../commands/create/paper2plugin/prompt-text.ts')
  const {readCompletePluginProposal,repairedModule}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const context={plugin:'export function apply(ctx) {}',tests:'export async function runtimeCheck() {}',failure:'failed original check'}
  const plugin=String.raw`export function apply(ctx) { ctx.emit("a", { text: "quote: \"", pattern: /\w+/ }); }`
  const block=(id,content)=>'<answer id="'+id+'">\n'+content+'\n</answer>'
  const response=[block(1,JSON.stringify({reason:'Correct the emitted value.'})),block(2,plugin)].join('\n')
  assert.equal(repairedModule(context.plugin,readCompletePluginProposal(response,false).plugin,'index.mjs'),plugin)
  assert.deepEqual(readCompletePluginProposal(response+'\n'+block(3,'[]'),true),{reason:'Correct the emitted value.',plugin,tests:[]})
  const generation=[block(1,JSON.stringify({description:'Record emitter',limitations:[]})),block(2,plugin),block(3,context.tests)].join('\n')
  assert.deepEqual(readCompletePluginProposal(generation,true,'generation'),{description:'Record emitter',limitations:[],plugin,tests:context.tests})
  assert.throws(()=>readCompletePluginProposal(response,true),/编号结果块.*3 \(tests\.mjs\)/)
  assert.throws(()=>readCompletePluginProposal(response+'\n'+block(3,'[]'),false),/编号结果块.*tests\.mjs 已冻结/)
  assert.throws(()=>readCompletePluginProposal(response+'\n'+block(2,plugin),false),/编号结果块/)
  assert.throws(()=>readCompletePluginProposal(response.replace('</answer>',''),false),/编号结果块/)
  const dispute={plugin:null,checksDefect:{line:1,input:'original call',expected:'a registered tool',actual:'absent from registry',basis:'host contract'},reason:'Review the frozen check.'}
  const framedDispute=block(1,JSON.stringify(dispute))
  assert.deepEqual(readCompletePluginProposal(framedDispute,false),dispute)
  assert.throws(()=>readCompletePluginProposal(framedDispute,true),/编号结果块/)
  assert.throws(()=>readCompletePluginProposal(framedDispute+'\n'+block(2,plugin),false),/unknown field/)
  for(const mode of ['compile','precheck','plugin-verification','independent-integration','frozen']){
    const allowTestsRepair=['compile','precheck','plugin-verification'].includes(mode)
    const allowChecksDispute=mode==='independent-integration'
    const options={...context,stage:mode,allowTestsRepair,allowChecksDispute,
      ...(mode==='compile'?{remainingSyntax:['index.mjs syntax/load error']}:{}),
      ...(mode==='precheck'?{remainingContract:'unresolved host input'}:{}),
    }
    const prompt=paperPluginPrompt('review',[],undefined,{...options,outputMode:'complete-source'})
    const request=JSON.parse(prompt.split('<repair_request>')[1].split('</repair_request>')[0])
    const artifacts=JSON.parse(prompt.split('<current_artifacts>')[1].split('</current_artifacts>')[0])
    assert.equal(request.outputMode,'complete-source')
    assert.equal(request.allowTestsRepair,allowTestsRepair)
    assert.equal(artifacts.testsMjs[0].length,allowTestsRepair?3:2)
    assert.ok(prompt.includes(paperPrompts['5-05-complete-source']))
    const ids=[...prompt.matchAll(/^<answer id="(\d+)">$/gm)].map(m=>m[1])
    assert.deepEqual(ids,allowTestsRepair?['1','2','3']:['1','2'])
    assert.ok(prompt.endsWith(paperPrompts[allowTestsRepair?'5-05-complete-test-template':'5-05-complete-template']))
    assert.equal(prompt.includes(paperPrompts['5-05-complete-dispute']),allowChecksDispute)
    const edits=paperPluginPrompt('review',[],undefined,{...options,outputMode:'edits'})
    assert.doesNotMatch(edits,/^<answer id=/m)
    const format=mode==='compile'?'compile-edits':allowTestsRepair?'tests-edits':'index-edits'
    assert.ok(edits.includes(paperPrompts['5-05-'+format]))
    for(const key of ['compile-edits','edits','tests-edits','index-edits','precheck-edits']){
      assert.ok(!prompt.includes(paperPrompts['5-05-'+key]))
    }
  }
})

test('invalid module refs diagnose the exact edit boundary without reflecting proposed or frozen text',async()=>{
  const {pluginSourceLines,checkSourceLines,resolveLineEdits}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const source='const value=privateInput\n\nrun(value)'
  const lines=pluginSourceLines(source,'index.mjs')
  const ref=lines[0][2],wrong=checkSourceLines(source)[2][2]
  const previous=pluginSourceLines('prior()\n\nrun(value)','index.mjs')[2][2]
  for(const [through,reason] of [
    [wrong,/line 3 \(different module\)/],
    [previous,/line 3 \(different revision\)/],
    [ref.replace(/^P1-/,'P2-'),/line 2 \(line has no editable ref\)/],
    [ref.replace(/^P1-/,'P99-'),/line 99 \(outside current file\)/],
    ['invalid-secret-ref',/copy an exact ref/]
  ])assert.throws(()=>resolveLineEdits(source,[{ref,after:'valid()'},{ref,through,after:'secretProposal()'}],'index.mjs'),error=>{
    assert.match(error.message,/^index\.mjs edit 2 through:/)
    assert.match(error.message,reason)
    assert.doesNotMatch(error.message,/secret|privateInput|[PTC]\d+-[a-f0-9]{10}/)
    return true
  })
  assert.throws(()=>resolveLineEdits(source,[{ref,after:'replacement'}],'checks.mjs'),/checks\.mjs edit 1 ref:.*different module/)
})

test('repair line ranges are bound to the exact current editable module and cannot overlap',async()=>{
  const {pluginSourceLines,checkSourceLines,resolveLineEdits,repairedModule}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const source='function left(x) {\n  return x;\n}\n\nfunction right(x) {\n  return x;\n}'
  const lines=pluginSourceLines(source,'index.mjs')
  const range={ref:lines[4][2],through:lines[6][2],after:'function right(x) {\n  return x+1;\n}'}
  assert.equal(repairedModule(source,[range],'index.mjs'),source.replace('function right(x) {\n  return x;','function right(x) {\n  return x+1;'))
  assert.throws(()=>repairedModule(source,[{...range,through:lines[2][2]}],'index.mjs'),/through must reference/)
  assert.throws(()=>repairedModule(source,[{...range,through:pluginSourceLines(source,'tests.mjs')[6][2]}],'index.mjs'),/stale or mismatched/)
  assert.throws(()=>repairedModule(source+'\n',[range],'index.mjs'),/stale or mismatched/)
  assert.throws(()=>repairedModule(source,[range,{ref:lines[5][2],after:'  return 99;'}],'index.mjs'),/overlapping edits/)
  const checks=checkSourceLines(source)
  assert.throws(()=>resolveLineEdits(source,[{...range,ref:checks[4][2],through:checks[6][2]}],'checks.mjs'),/unknown field: through/)
})

test('DSH task deadline includes turn notifications and never resubmits an unconfirmed input',async()=>{
  const {waitForDshTurn,DshTurnDeadline}=await import('../commands/metaharness/runtime.ts')
  const {runDshTaskWithRetries,DshTaskInterruption}=await import('../commands/create/paper2plugin/dsh-session.ts')
  let requests=0
  const hang=()=>{requests++;return new Promise(()=>{})}
  await assert.rejects(waitForDshTurn(hang,0),DshTurnDeadline)
  assert.equal(requests,0)
  await assert.rejects(runDshTaskWithRetries(25,ms=>waitForDshTurn(hang,ms)),
    e=>e instanceof DshTaskInterruption && e.retryable && e.attempts===1 && /deadline/.test(e.message))
  assert.equal(requests,1)
  assert.equal(await waitForDshTurn(async()=>23),23)
  assert.equal(await waitForDshTurn(async()=>42,1000),42)
  await assert.rejects(waitForDshTurn(async()=>{throw Error('wire')},1000),/wire/)
})

test('plugin creation and repair get only their selected host role and both module syntax diagnostics',async()=>{
  const {checkPluginSyntax}=await import('../commands/create/paper2plugin/tool-contract.ts')
  await assert.rejects(checkPluginSyntax('const fail = ;','const other = ;'),e=>
    /index\.mjs syntax/.test(e.message) && /tests\.mjs syntax/.test(e.message))
  const map=['contextMemory','evaluationFeedback','permissions','orchestration']
  for (const role of map) for (const repair of [undefined,{plugin:'plugin',tests:'tests',failure:'failure'}]) {
    const prompt=paperPluginPrompt('one role',[],{role},repair)
    assert.match(prompt,/原生 JavaScript ESM.*--check/)
    for (const [i,other] of map.entries()) assert.equal(prompt.includes('- 5.'+(i+1)+' '+other+'（'),role===other)
  }
})

test('DSH repair hints cite near field spellings and unknown builtin calls without changing a frozen module',async()=>{
  const {spellingHints}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const plugin=['/* obj.resultName', 'JSON.pars() */', 'const score = o => o.threshold', 'const show = o => JSON.stringfy(o)'].join('\n')
  const tests=['// unrelated stuff', 'score({ thershold: 2, otherField: true })', "const note='JSON.invalid()'"].join('\n')
  const hints=spellingHints(plugin,tests)
  assert.deepEqual(hints,{calls:[{file:'index.mjs',artifactLine:4,call:'JSON.stringfy',similar:['stringify']}],
    pairs:[{testField:'thershold',testLine:2,pluginField:'threshold',pluginLine:3}]})
  assert.equal(spellingHints('const JSON = box; JSON.pars(x); Number.isFinite(n); o.counters','run({ counter: 1 })'),undefined)
  assert.equal(spellingHints('obj.JSON.parsee(input); data.account','run({ amount: 5 })'),undefined)
  assert.equal(spellingHints('x.requestId; x.metadata; x.identifier','x.requstId; x.metadeta; x.identifiers').pairs.length,2)
  assert.equal(spellingHints('x.incoming; y.outgoing','x.incoming; y.outgoing'),undefined)
  const input={plugin,tests,failure:'tests: mismatch',history:[]}
  function read(allowTestsRepair){
    return JSON.parse(paperPluginPrompt('review',[],undefined,{...input,allowTestsRepair})
      .split('<repair_request>')[1].split('</repair_request>')[0]).spellingHints
  }
  assert.deepEqual(read(true),hints)
  assert.deepEqual(read(false),{calls:hints.calls,pairs:[]})
  assert.equal(spellingHints('const a=1','const b=1'),undefined)
  assert.deepEqual(spellingHints("const bad=(;\nArrac.isArray(val); JOSN.parse(text)",'').calls,[
    {file:'index.mjs',artifactLine:2,call:'Arrac.isArray',similar:['Array.isArray']},
    {file:'index.mjs',artifactLine:2,call:'JOSN.parse',similar:['JSON.parse']},
  ])
  assert.equal(spellingHints("const Arrac=helper; Arrac.isArray(x); obj.JOSN.parse(x);",''),undefined)
  assert.equal(spellingHints("const Array=mine; Arrac.isArray(x); Matx.something(x); // JOSN.parse(x)",''),undefined)
})

test('a prior plugin repair is eligible for recheck only with the same source, version, metadata and frozen checks',async()=>{
  const {matchesRepair}=await import('../commands/create/paper2plugin/repair.ts')
  const {userEntryId}=await import('../core/catalog/user-inventory.ts')
  const {snapshotDigest}=await import('../core/shared/snapshot-digest.ts')
  const {intakeHash}=await import('../core/shared/fs-lock.ts')
  const initial={id:userEntryId('dsh-plugin','draft'),version:'a'.repeat(64),
    origin:'paper',entry:{type:'dsh-plugin'},raw:{stable_id:'draft',name:'same'},capabilities:[],relations:[],
    materials:[{source:'index.mjs',content:'old()'},{source:'tests.mjs',content:'test()'},{source:'paper.json',content:'{}'}]}
  const lineage={entryId:initial.id,entryVersion:initial.version,subjectEntryId:initial.id,checksSha256:'b'.repeat(64)}
  const hash=intakeHash('fixed()\n---TESTS---\ntest()')
  const stableId='paper-plugin:repair:'+snapshotDigest({lineage,hash})
  const revised={...initial,stableId,id:userEntryId('dsh-plugin',stableId),
    raw:{...initial.raw,stable_id:stableId,paperRepair:lineage},
    materials:[{source:'index.mjs',content:'// LOCKED: false\nfixed()\n'},...initial.materials.slice(1)]}
  assert(matchesRepair(initial,revised,lineage))
  for (const field of ['entryId','entryVersion','subjectEntryId','checksSha256'])
    assert(!matchesRepair(initial,revised,{...lineage,[field]:'different'}))
  for (const change of [{origin:'file'},{id:initial.id},{stableId:'other'},{capabilities:['other']},{relations:[{}]},
      {raw:{...revised.raw,name:'other'}},...revised.materials.map(m=>({
        materials:revised.materials.map(row=>row===m?{...row,content:'changed'}:row)}))])
    assert(!matchesRepair(initial,{...revised,...change},lineage))
})

test('plugin repair pairs each change with its triggering report without counting the current failure twice',async()=>{
  const {priorFailureHistory}=await import('../commands/create/paper2plugin/repair.ts')
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const tap=name=>"tests: not ok 1 - "+name+"   ---   location: 'tests.mjs:2:1'   error: 'wrong'   code: 'ERR_ASSERTION'"
  const original=tap('original')+' Other failed tests: '+tap('new')
  const changed=tap('new')
  const stage='plugin-verification'
  const attempts=[{stage,reason:'first edit',check:{reason:changed}}]
  const data=(failure,history)=>JSON.parse(paperPluginPrompt('scope',[],undefined,
    {plugin:'export function run(){}',tests:'',failure,history,allowTestsRepair:true})
    .split('<repair_request>')[1].split('</repair_request>')[0])
  const first=priorFailureHistory(original,attempts)
  assert.deepEqual(first,[{round:1,stage,reason:'first edit',failure:original}])
  assert.equal(data(changed,first).firstTestFailure.previousMatches,0)
  assert.equal(data(original,first).firstTestFailure.previousMatches,1)
  const next=priorFailureHistory(original,[...attempts,{stage,check:{reason:'next failure'}}])
  assert.equal(data(changed,next).firstTestFailure.previousMatches,1)
  assert.equal(next[1].failure,changed)
  const long=priorFailureHistory('x'.repeat(400)+' '+changed,attempts)
  assert.equal(data(changed,long).firstTestFailure.previousMatches,1)
  assert.equal(data(changed,long).priorFailedAttempts[0].failure.length,320)
  assert.equal(data(changed,[{stage:'independent-behavior',failure:changed}]).firstTestFailure.previousMatches,0)
  const rejected=priorFailureHistory(original,[{...attempts[0],rejections:['wrong edit anchor']}])
  assert.deepEqual(data(changed,rejected).priorFailedAttempts[0].rejections,['wrong edit anchor'])
})

test('earlier feedback stays bounded without dropping the start or the latest diagnosis',async()=>{
  const {priorFeedbackSummary}=await import('../commands/create/entry-add-draft.ts')
  const first='Initial user constraint. '+'x'.repeat(20000)+' End of constraint.'
  const recent='New runtime observation. '+'y'.repeat(20000)+' End of observation.'
  const summary=priorFeedbackSummary([first,recent])
  assert.ok(summary.length<=12000)
  for(const text of ['Initial user constraint.','End of constraint.','New runtime observation.','End of observation.'])assert.ok(summary.includes(text))
  const next=priorFeedbackSummary([summary,'Unresolved import after retry'])
  assert.ok(next.includes('Initial user constraint.'))
  assert.ok(next.includes('Unresolved import after retry'))
  assert.equal(next.split('此前反馈摘要').length,2)
})

test('revision feedback follows the selected target across intervening revisions',async()=>{
  const {revisionFeedback,priorFeedbackSummary}=await import('../commands/create/entry-add-draft.ts')
  const paper={targetType:'auto',materials:[{sha256:'a'.repeat(64)}]}
  const selected={...paper,reviseTarget:'extract'}
  const root={draftId:'a',query:'derive methods',paper,feedback:['Use the original units.']}
  const first={...root,draftId:'b',parentDraftId:'a',paper:selected,
    feedback:[priorFeedbackSummary(root.feedback),'Retain source IDs.']}
  const peer={...root,draftId:'c',parentDraftId:'b',paper:{...paper,reviseTarget:'count'},
    feedback:[priorFeedbackSummary(first.feedback),'<fixed_fields>peer_total</fixed_fields>']}
  const current={...first,draftId:'d',parentDraftId:'c',
    feedback:[priorFeedbackSummary(peer.feedback),'Include units in the output.']}
  const load=async id=>[root,first,peer].find(row=>row.draftId===id)
  assert.deepEqual(await revisionFeedback(current,selected,load),
    ['Use the original units.','Retain source IDs.','Include units in the output.'])
  assert.deepEqual(await revisionFeedback(current,peer.paper,load),[...root.feedback,peer.feedback[1]])
  assert.deepEqual(await revisionFeedback(current,paper,load),root.feedback)
  assert.deepEqual(await revisionFeedback(peer,selected,async()=>undefined),[])
  assert.deepEqual(await revisionFeedback(current,{...selected,materials:[{sha256:'b'.repeat(64)}]},load),[])
  await assert.rejects(revisionFeedback(first,selected,async()=>first),/feedback history/)
  await assert.rejects(revisionFeedback(first,selected,async()=>({...root,query:'unrelated'})),/feedback history/)
  const mechanism={mode:'mechanisms',materials:paper.materials}
  const role={...mechanism,reviseRole:'contextMemory'}
  const review={...first,paper:role}
  const previous=async()=>({...root,paper:mechanism})
  assert.deepEqual(await revisionFeedback(review,role,previous),[...root.feedback,first.feedback[1]])
  assert.deepEqual(await revisionFeedback(review,{...role,reviseRole:'permissions'},previous),root.feedback)
})

test('a native assertion traces only the failing scope and matching implementation diagnostics',async()=>{
  const {firstTestFailure}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const tests=['// LOCKED: false','function other(){const out=api.accept({ignored: 1})}',
    'export function runtimeCheck(){',' const out=api.accept({','   paylad: value',' })',
    ' consume()',' consume()',' consume()',' consume()',' consume()',' consume()',
    ' assert.equal(out.ok,true,out.reason)','}'].join('\n')
  const plugin=['// LOCKED: false','function accept(event){',
    ' if (!event.payload) return {ok:false,reason:"payload absent"}',' return {ok:true}','}'].join('\n')
  const failure='native contract (exit 1): payload absent   failing check line 13: assert.equal(out.ok,true,out.reason)  at guarded'
  const previous=failure.replace('line 13','line 8')
  const history=[{round:1,stage:'plugin-verification',failure:previous},
    {round:2,stage:'independent-behavior',failure:previous},{round:3,stage:'plugin-verification',failure:previous.replace('absent','invalid')}]
  const detail=firstTestFailure(failure,tests,history,plugin)
  assert.equal(detail.name,'runtimeCheck')
  assert.equal(detail.installedLine,13)
  assert.equal(detail.previousMatches,1)
  assert.deepEqual(detail.declarations,[{name:'out',line:4,source:'const out=api.accept({'}])
  assert.deepEqual(detail.reasonLines,{3:plugin.split('\n')[2].trim()})
  assert.deepEqual(detail.inputKeys,[{sent:'paylad',testLine:5,read:'payload',pluginLine:3}])
  for(const message of [previous,failure.replace('out.ok','out.done'),failure.replace('native contract (exit 1):',''),
    failure+' failing check line 4: const out=api.accept({', 'file:///tmp/tests.mjs:13:2'])
    assert.equal(firstTestFailure(message,tests,history,plugin),undefined)
  const request=allowTestsRepair=>JSON.parse(paperPluginPrompt('validate',[],undefined,{failure,plugin,tests:tests.slice(17),
    installed:{plugin,tests},history,allowTestsRepair}).split('<repair_request>')[1].split('</repair_request>')[0])
  assert.deepEqual(request(true).firstTestFailure,detail)
  assert.equal(request(false).firstTestFailure,undefined)
})

test('DSH repair separates the first local assertion from native failures and compares applied changes',async()=>{
  const {firstTestFailure}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const {firstChange}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const {paperPluginPrompt}=await import('../commands/create/paper2plugin/index.ts')
  const tests=['// marker',"test('positive',()=>{",'  const x=run(0)','  assert.equal(x, 1)','})','// unrelated private later tests'].join('\n')
  const unit="tests: not ok 1 - positive   ---   location: 'tests.mjs:2:1'   error: '0 == 1'   code: 'ERR_ASSERTION'   stack: |-    TestContext.<anonymous> (tests.mjs:4:3)"
  const failure=unit+'; native contract (exit 1): a different error (tests.mjs:80:4)'
  const history=[{round:1,stage:'plugin-verification',failure:unit.replace('tests.mjs:4','tests.mjs:9')},
    {round:2,stage:'plugin-verification',failure:unit.replace('positive','negative')},
    {round:3,stage:'plugin-verification',failure:unit.replace('0 == 1','1 == 2')}]
  const detail=firstTestFailure(failure,tests,history)
  assert.equal(detail.previousMatches,1)
  assert.equal(detail.installedLine,4)
  assert.match(detail.beforeAssertion,/x=run\(0\)/)
  assert.doesNotMatch(detail.beforeAssertion,/unrelated/)
  assert.equal(firstTestFailure('native contract (exit 1): '+unit,tests,[])?.installedLine,undefined)
  assert.equal(firstTestFailure(unit.replace('tests.mjs:4','tests.mjs:2000000'),tests,[]).beforeAssertion,undefined)
  assert.equal(firstChange('same','same'),undefined)
  const changed=firstChange('x'.repeat(300)+'old','x'.repeat(300)+'new')
  assert.equal(changed.before,'x'.repeat(60)+'old')
  assert.equal(changed.after,'x'.repeat(60)+'new')
  const input={plugin:'export function run(){}',tests,failure,history,lastAppliedChanges:{plugin:changed}}
  const data=allowTestsRepair=>JSON.parse(paperPluginPrompt('scope',[],undefined,{...input,allowTestsRepair})
    .split('<repair_request>')[1].split('</repair_request>')[0])
  assert.deepEqual(data(true).firstTestFailure,detail)
  assert.deepEqual(data(true).lastAppliedChanges,{plugin:changed})
  assert.equal(data(false).firstTestFailure,undefined)
})

test('precheck preserves a runnable draft across broken edits and reports empty node:test runs',async()=>{
  const {precheckGeneratedPlugin,PluginPrecheckError}=await import('../commands/create/paper2plugin/index.ts')
  const {hasTestCases}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const plugin='export function apply(){}'
  const runtime='export async function runtimeCheck(){}'
  const failure=async (code,tests)=>{
    let caught
    try {await precheckGeneratedPlugin(code,tests)} catch(e){caught=e}
    assert(caught instanceof PluginPrecheckError)
    return caught
  }
  const syntax=await failure('const x = ;',runtime)
  const commented=await failure(plugin,runtime+'\n// test("absent")')
  assert.equal(commented.phase,'contract')
  assert.match(commented.message,/at least one node:test unit test/)
  // A parsed call in dead code must still fail the independent TAP check.
  const empty=await failure(plugin,runtime+'\nimport test from "node:test"\nif(false) test("absent",()=>{})')
  const failed=await failure(plugin,runtime+'\nimport test from "node:test"\ntest("positive",()=>{throw Error("bad")})')
  assert.equal(syntax.phase,'syntax')
  assert.equal(empty.phase,'contract')
  assert.match(empty.message,/without a named node:test/)
  assert.equal(failed.phase,'tests')
  assert(!syntax.canReplace(empty))
  assert(!empty.canReplace(failed))
  assert(failed.canReplace(syntax))
  assert(failed.canReplace(failed))
  assert(!new PluginPrecheckError('forbidden',true).canReplace())
  assert(!hasTestCases('# Subtest: tests.mjs\nok 1 - tests.mjs\n# tests 1'))
  assert(hasTestCases('# Subtest: real case\nok 1 - real case\n# tests 1'))
})

test('rejected markup gets source-specific feedback without copying control tags into the retry',async()=>{
  const {checkModuleSyntax}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const good='export async function runtimeCheck() { return "</final>" }\nexport async function integrationCheck() {}'
  await verifyChecksSyntax(good)
  await assert.rejects(verifyChecksSyntax(good+'</final>'),error=>
    error instanceof assert.AssertionError && /checks\.mjs:2 SyntaxError:.*完整模块/.test(error.message) &&
    !error.message.includes('</final>'))
  await assert.rejects(checkModuleSyntax('index.mjs','<response>\nexport const x=1'),/index\.mjs:1 SyntaxError:.*完整模块/)
  await assert.rejects(checkModuleSyntax('tests.mjs','const x="</final>"; const = 2'),
    error=>error.message.includes('SyntaxError') && !error.message.includes('完整模块'))
})

test('independent script revisions apply bounded exact fragments to the original bytes',async()=>{
  const {reviseCheckSource,InvalidGeneratedChecks}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source='// LOCKED: false\n\n  const nonce = Math.rnd();\n  assert.ok(nonce > 0);\n'
  const replace=edits=>reviseCheckSource(source,JSON.stringify({edits}))
  assert.equal(replace([{before:'Math.rnd',after:'Math.random'}]),source.replace('Math.rnd','Math.random'))
  const fenced=String.fromCharCode(96).repeat(3)+'json\n'+JSON.stringify({edits:[{before:'Math.rnd',after:'Math.random'}]})+'\n'+String.fromCharCode(96).repeat(3)
  assert.equal(reviseCheckSource(source,fenced),source.replace('Math.rnd','Math.random'))
  assert.throws(()=>reviseCheckSource(source,'explanation '+fenced),assert.AssertionError)
  assert.throws(()=>reviseCheckSource(source,fenced+'\n'+fenced),assert.AssertionError)
  assert.throws(()=>reviseCheckSource(source,source),assert.AssertionError)
  assert.throws(()=>reviseCheckSource(source,'{"edits":[],"edits":[]}'),assert.AssertionError)
  assert.throws(()=>replace([]),InvalidGeneratedChecks)
  assert.throws(()=>replace([{before:'nonce',after:'x'}]),/ambiguous/)
  assert.equal(replace([{line:4,before:'nonce',after:'n'}]),source.replace('nonce >','n >'))
  assert.throws(()=>replace([{line:1,before:'nonce',after:'n'}]),error=>
    /before not found.*previousChecksMjs/.test(error.message) && error.excerpts[0].line===1 && error.excerpts[0].source.includes('LOCKED'))
  assert.throws(()=>replace([{line:999,before:'nonce',after:'n'}]),/invalid line/)
  assert.throws(()=>replace([{before:'not found',after:'x'}]),/before not found/)
  assert.throws(()=>replace([{before:'Math.rnd',after:'Math.random'},{before:'rnd',after:'random'}]),/overlap/)
  assert.throws(()=>replace([{before:'Math.rnd',after:'Math.rnd'}]),/no change/)
  assert.throws(()=>replace([{before:'assert.ok(nonce > 0);',after:''}]),/replacement fragment/)
  assert.throws(()=>replace([{before:'rnd',after:'a'.repeat(1025)}]),/edit 1: replacement fragment.*1024/)
  assert.throws(()=>replace([{before:'rnd',after:'random'},{before:'x'.repeat(1025),after:'y'}]),/edit 2: previous fragment.*1024/)
})

test('only an unapproved syntax repair may remove an exact fragment before independent scenario review',async()=>{
  const {authorCheckScript,reviseCheckSource}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const invalid=[
    'export async function runtimeCheck(ctx, assert) { assert.ok(ctx) }',
    'This explanation is outside the module',
    "export async function integrationCheck(ctx, assert, {runTask}) { await runTask({prompt:'probe',responses:['ok']}) }",
  ].join('\n')
  const answer=JSON.stringify({edits:[{line:2,before:'This explanation is outside the module',after:''}]})
  assert.throws(()=>reviseCheckSource(invalid,answer),/replacement fragment/)
  assert.throws(()=>reviseCheckSource(invalid,JSON.stringify({edits:[{line:1,before:'assert.ok(ctx)',after:''}]}),
    {removalLine:2}),/empty replacement must include the diagnosed syntax line/)
  let authored=0,reviewed=0
  const result=await authorCheckScript(['IMPLEMENTATION'],['permissions'],async prompt=>{
    if(prompt.includes('<check_scenarios>')){
      reviewed++
      assert(!prompt.includes('This explanation is outside the module'))
      assert(prompt.includes('assert.ok(ctx)')&&prompt.includes('PUBLIC'))
      return '{"issues":[]}'
    }
    if(!authored++)return invalid
    const scope=JSON.parse(prompt.match(/<dispute_revision>\n(.*)\n<\/dispute_revision>/)[1])
    assert.equal(scope.allowRemoval,true)
    return answer
  },undefined,['PUBLIC'])
  assert.equal(result,invalid.replace('This explanation is outside the module','')+'\n')
  assert.deepEqual([authored,reviewed],[2,1])
})

test('independent checks pass host arguments explicitly without mutating shared globals',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=body=>'function verify(assert, value) { assert.ok(value) }\n'+
    'export async function runtimeCheck(ctx, assert) { '+body+' }\n'+
    'export async function integrationCheck(ctx, assert, {runTask}) { assert.ok(await runTask("task")) }'
  for(const body of ['globalThis.hook=assert','global["hook"]=ctx','delete globalThis.hook','globalThis.count++']) {
    await assert.rejects(verifyChecksSyntax(source(body)),/line 2: independent checks cannot write to global.*Pass ctx, assert/)
  }
  await verifyChecksSyntax(source('verify(assert, globalThis.crypto.randomUUID()); /* globalThis.hook=ctx */'))
  await verifyChecksSyntax(source('const globalThis={}; globalThis.hook=ctx; verify(assert,globalThis.hook)'))
})

test('generated ESM resolves lexical references before freezing checks and before plugin retests',async()=>{
  const {checkModuleSyntax,pluginSyntaxDraft}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const helper='async function run(ctx, args, callId) {\n  const r = await ctx.tools.execute(args); assert.ok(r)\n}'
  const handler='export async function runtimeCheck(ctx, assert) { await run({id:1}, "id") }'
  const integration='export async function integrationCheck(ctx, assert, {runTask}) { assert.ok(await runTask("task")) }'
  const broken=[helper,handler,integration].join('\n')
  await assert.rejects(verifyChecksSyntax(broken),error=>{
    assert.ok(error instanceof assert.AssertionError,'5-02 must retry a generated reference error')
    assert.match(error.message,/checks\.mjs unresolved references: line 2: assert is not defined.*line 4: run expects ctx first/)
    return true
  })
  const good=[helper.replace('args, callId','args, callId, assert'),handler.replace('run({id:1}, "id")','run(ctx, {id:1}, "id", assert)'),integration].join('\n')
  await verifyChecksSyntax(good)
  await assert.rejects(checkModuleSyntax('index.mjs','export function apply(ctx){ return ctx.tools.get(toolNme) }'),/index\.mjs.*toolNme is not defined/)
  await assert.rejects(checkModuleSyntax('tests.mjs','function testOne(){const x=1}\nexport const two=x;'),/tests\.mjs.*line 2: x is not defined/)
  const frozen=pluginSyntaxDraft('export const n=1',broken,false)
  await frozen.check('export const n=2',broken)
  await assert.rejects(frozen.check('export const n=2',good),/frozen/)
})

test('paired plugin controls reject empty callbacks and constant comparisons without running user code',async t=>{
  const {constantControls}=await import('../commands/create/paper2plugin/module-references.ts')
  const {pairedControlIssue}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const {precheckGeneratedPlugin,PluginPrecheckError}=await import('../commands/create/paper2plugin/index.ts')
  const header="import {test} from 'node:test';import assert from 'node:assert/strict';"
  const constant=header+`test('positive',()=>assert.equal(1,1));test('negative',()=>{assert.deepEqual({x:[-2]},{x:[-2]})})`
  assert.deepEqual(constantControls(constant),['positive','negative'])
  assert.match(await pairedControlIssue(constant),/positive, negative.*constant assertions/)
  assert.deepEqual(constantControls(`import t from 'node:test';import {equal as eq} from 'node:assert';
    t('positive',function(){}); t('negative',{timeout:200},()=>eq(2,2)); throw Error('never execute')`),['positive','negative'])
  assert.deepEqual(constantControls(header+`test('positive',()=>assert.equal(apply(1),1));
    test('negative',()=>assert.throws(()=>apply(null)));test('other',()=>{});`),[])
  assert.deepEqual(constantControls(header+`test('positive',assert=>assert.ok(true));test('negative',run);`),[])
  const plugin="export const name='controls',inject=[];export function apply(){}"
  await assert.rejects(precheckGeneratedPlugin(plugin,constant+';export async function runtimeCheck(){}',undefined,true),
    e=>e instanceof PluginPrecheckError && !e.fatal && /constant assertions/.test(e.message))
  const {GeneratedPluginVerificationError,verifyGeneratedPlugin}=await import('../commands/create/generated-plugin-install.ts')
  const {writeFile}=await import('node:fs/promises')
  const root=await mkdtemp(join(tmpdir(),'paper-control-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  await writeFile(join(root,'index.mjs'),plugin)
  await writeFile(join(root,'tests.mjs'),constant)
  await assert.rejects(verifyGeneratedPlugin(root,undefined,undefined,true),
    e=>e instanceof GeneratedPluginVerificationError && /constant assertions/.test(e.message))
  await writeFile(join(root,'index.mjs'),plugin+'\nexport function serialize(v){try{return JSON.string(v)}catch{return String(v)}}')
  await assert.rejects(verifyGeneratedPlugin(root,undefined,undefined,true),
    e=>e instanceof GeneratedPluginVerificationError && /index.mjs.*JSON.string is not a built-in/.test(e.message))
  await writeFile(join(root,'index.mjs'),plugin)
  await writeFile(join(root,'tests.mjs'),header+'test("positive",()=>assert.ok(Math.raand()));test("negative",()=>assert.ok(apply(0)));')
  await assert.rejects(verifyGeneratedPlugin(root,undefined,undefined,true),
    e=>e instanceof GeneratedPluginVerificationError && /tests.mjs.*Math.raand/.test(e.message))
  assert.equal(await pairedControlIssue('const parseError=;'),undefined)
})

test('DSH receives the host API error and all affected helper call sites in one check revision',async()=>{
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const source=[
    'function get(ctx){assert.ok(ctx); return Math.randow()}',
    'function step(ctx){const n=get(ctx); assert.ok(n)}',
    'export async function runtimeCheck(ctx,assert){step(ctx)}',
    'export async function integrationCheck(ctx,assert){step(ctx)}',
    'function shadow(step){step(0)}',
  ].join('\n')
  await assert.rejects(verifyChecksSyntax(source),error=>{
    assert.match(error.message,/Math\.randow.*Math\.random.*assert is not defined/)
    assert.match(error.message,/get \(line 1, calls 2\).*step \(line 2, calls 3,4\)/)
    assert.equal(error.message.match(/Math\.randow/g).length,1)
    return true
  })
})

test('generated modules check direct built-in calls before freezing, allowing probes and shadowing',async()=>{
  const {moduleReferenceIssues}=await import('../commands/create/paper2plugin/module-references.ts')
  assert.match(moduleReferenceIssues('new crypto.AbortController()').get('crypto.AbortController'),/globalThis.AbortController/)
  assert.equal(moduleReferenceIssues('function f(crypto) { return new crypto.AbortController() }').size,0)
  assert.equal(moduleReferenceIssues('new Intl.NumberFormat()').size,0)
  assert.equal(moduleReferenceIssues('crypto.randomUUID()').size,0)
  assert.match(moduleReferenceIssues('const recordList=[]; function f(){ return recodList }').get('recodList'),/local declaration recordList/)
  assert.doesNotMatch(moduleReferenceIssues('function f(){ const recordList=[] } recodList').get('recodList'),/recordList/)
  assert.doesNotMatch(moduleReferenceIssues('const recordList=[], recordLast=[]; recordLost').get('recordLost'),/local declaration/)
  const {verifyChecksSyntax}=await import('../commands/create/paper2plugin/checks-gen.ts')
  const sample='export async function runtimeCheck(ctx, assert) {\n  return Math.randomString({suffix:"rt"})\n}\n'+
    'export async function integrationCheck(){ return Math.randomString() }'
  await assert.rejects(verifyChecksSyntax(sample),/line 2: Math\.randomString is not a built-in method/)
  assert.deepEqual([...moduleReferenceIssues('JSON.encode(1); Reflect.poke(); Math.hypot(4,3)').keys()],['JSON.encode','Reflect.poke'])
  assert.equal(moduleReferenceIssues(sample).size,1)
  assert.match(moduleReferenceIssues('Math.randow()').get('Math.randow'),/whether Math\.random has the intended behavior/)
  assert.match(moduleReferenceIssues('JSON.stringfy({})').get('JSON.stringfy'),/whether JSON\.stringify has the intended behavior/)
  const assertionCalls=moduleReferenceIssues("import {test as spec} from 'node:test';\n"+
    "spec('positive',()=>{ spec.equal(1,1); spec.ok(true) });\n"+
    "spec('negative',()=>spec.deepEqual([],[]));\n"+
    "function nested(spec){ spec.equal(1,1) }")
  assert.equal(assertionCalls.size,1)
  const assertionIssue=assertionCalls.get('node:test assertions (spec)')
  assert.match(assertionIssue,/node:test registration binding \(import line 1\).*node:assert\/strict/i)
  assert.match(assertionIssue,/Confirmed locations: line 2, line 3\./)
  assert.doesNotMatch(assertionIssue,/line 4/)
  assert.match(moduleReferenceIssues("Array('a').Includes('a')").get('Array.prototype.Includes'),/Array\.prototype\.includes/)
  assert.match(moduleReferenceIssues("[1].findIndx(x=>x===1)").get('Array.prototype.findIndx'),/Array\.prototype\.findIndex/)
  assert.doesNotMatch(moduleReferenceIssues('Math.mix(2)').get('Math.mix'),/whether Math\.(?:min|max)/)
  for (const safe of [
    'export function f(Math){return Math.randomString()}',
    'import JSON from "./polyfill.mjs"; JSON.encode()',
    'if (typeof Math.next === "function") Math.next()',
    'Reflect.poke?.(); JSON?.encode?.();',
    'const name="extend"; Math[name]();',
    'Math.randomString?.();',
    'const literal="Math.next()"; /* JSON.wrap() */',
    'JSON.encode=JSON.stringify; JSON.encode(1)',
    'Math.round(Math.PI); Reflect.has(JSON,"parse"); JSON.parse("0")',
    "import test from 'node:test'; import assert from 'node:assert/strict'; test.skip('ignored',()=>assert.ok(false));",
    "import {test} from 'node:test'; function f(test) { test.equal(1,1) } test('ok',()=>{});",
    "import test from 'node:test'; if(typeof test.equal==='function')test.equal(1,1);",
    "function f(Array){ Array(1).Includes(1) }",
    "Array.prototype.Includes=Array.prototype.includes; Array('a').Includes('a')",
    "if(typeof [].Includes==='function') [1].Includes(1)",
    "Array('a').includes('a'); [1].findIndex(x=>x===1)",
  ]) {
    assert.equal(moduleReferenceIssues(safe).size,0,safe)
    assert.deepEqual(lintChecksHostApi(safe),[],safe)
    assert.doesNotThrow(()=>lintGeneratedPluginHostContract(safe))
  }
  assert.match(lintChecksHostApi('Math.round(Math.PI); Math.next(1)').join(),/Math.next/)
  assert.match(lintChecksHostApi('Math.PI()').join(),/Math.PI/)
  assert.throws(()=>lintGeneratedPluginHostContract('JSON.encode(1)'),/JSON.encode/)
  const {referenceEditPlan,repairedModule,applyModuleEdits}=await import('../commands/create/paper2plugin/plugin-edits.ts')
  const repeated="import {test} from 'node:test';\ntest('positive',()=>{\n"+
    Array.from({length:36},()=> '  test.equal(1,1);').join('\n')+'\n});'
  const group=referenceEditPlan(repeated,'tests.mjs')
  assert.equal(group.limit,59)
  assert.equal(group.refs.length,36)
  const edits=[{line:1,before:"import {test} from 'node:test';",
    after:"import {test} from 'node:test';\nimport assert from 'node:assert/strict';"},
    ...group.refs.map(({ref,source})=>({ref,after:source.replace('test.equal','assert.equal')}))]
  const fixed=repairedModule(repeated,edits,'tests.mjs')
  assert.equal((fixed.match(/assert\.equal\(1,1\)/g)??[]).length,36)
  assert.equal(moduleReferenceIssues(fixed).size,0)
  assert.equal(referenceEditPlan(fixed).limit,24)
  assert.throws(()=>applyModuleEdits(repeated,Array(25).fill({}),'checks.mjs'),/at most 24/)
})

test('scope analysis recognizes imports, closures, feature probes and resolved helper calls without executing them',async()=>{
  const {moduleReferenceIssues}=await import('../commands/create/paper2plugin/module-references.ts')
  assert.deepEqual(moduleReferenceIssues(`
    import {strict as assert} from 'node:assert'
    // names in comments and strings are not references: nonExistent()
    const line = "missingName"
    function run(ctx, payload) { return ctx.tools.execute(payload) }
    export async function runtimeCheck(ctx) {
      if(typeof optionalGlobal !== "undefined") optionalGlobal()
      const {ok: verify} = assert
      const f = () => verify(line && globalThis.crypto.randomUUID())
      { const run = args => verify(args); run({id:1}) }
      run({tools:ctx.tools})
      run({...ctx})
      await run(ctx, {id:1})
      return f
    }
    throw Error('never execute')
  `),new Map())
  assert.equal(moduleReferenceIssues('a(); b(); c(); d(); e(); f();').size,5)
})

test('DSH receives the first static diagnostics and keeps only strict progress on unresolved names',async()=>{
  const {pluginSyntaxDraft}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const draft=pluginSyntaxDraft('const x = ;','run();')
  assert.match((await draft.diagnostics()).join(' '),/SyntaxError:.*run is not defined/s)
  const first='const x = cnt + err;'
  await assert.rejects(draft.check(first,'function run(){}; run();'),/cnt is not defined.*err is not defined/)
  assert.equal(draft.current.plugin,first)
  assert.equal((await draft.diagnostics()).length,1)
  const second='const cnt=1; const x=cnt+err;'
  await assert.rejects(draft.check(second,draft.current.tests),/err is not defined/)
  assert.equal(draft.current.plugin,second)
  for(const regression of ['\n'+second,'const x = otherName;', 'const x=;']) {
    await assert.rejects(draft.check(regression,draft.current.tests))
    assert.equal(draft.current.plugin,second)
  }
  await draft.check('const cnt=1, err=0; const x=cnt+err;',draft.current.tests)
})

test('reuse keeps its approved ID and version on failed installation without becoming available',async()=>{
  const {identifyReuseTarget}=await import('../commands/create/entry-auto-admission.ts')
  const [ref]=routeFixture().context.candidates
  const target={id:'lookup',available:false}
  identifyReuseTarget(target,{...ref},ref)
  assert.deepEqual(target,{id:'lookup',entryId:ref.entryId,entryVersion:ref.version,available:false})
  const changed={id:'lookup',available:false}
  assert.throws(()=>identifyReuseTarget(changed,{...ref,version:'c'.repeat(40)},ref),/已变更/)
  assert.deepEqual(changed,{id:'lookup',available:false,requiresRevision:true})
})

test('Plugin repair feedback groups unknown host notifications and preserves real custom producers',async ()=>{
  const {hostNotificationIssues}=await import('../commands/create/paper2plugin/tool-contract.ts')
  const source=[
    "ctx.on('agent/created',onCreated)",
    "ctx.on('session/event',onEvent)",
    "ctx.on('session/destroyed',cleanup)",
    "ctx.once('session/destroyed',cleanupAgain)",
    "ctx.on('model/finished',onModel)",
    "ctx.on('agent/my-extension',onCustom)",
    "ctx.emit('agent/my-extension',data)",
    "// ctx.on('session/invalid',ignore)",
    "const note = \"ctx.on('model/other',ignore)\"",
    "ctx.on('agent/disposed',onDisposed)",
    "ctx.on('agent/pre-step', ({agent}, next) => next())",
    "ctx.on('agent/request',onRequest)",
    "ctx.on('agent/request-error',onRequestError)",
    "ctx.on('agent/status',onStatus)",
    "ctx.on('agent/inbox/inserted',onInserted)",
    "ctx.on('agent/inbox/claimed',onClaimed)",
    "ctx.on('agent/inbox/discarded',onDiscarded)",
    "ctx.on('agent/assistant-stream',onStream)",
    "ctx.on('agent/turn-stopping',onStopping)",
    "ctx.on('agent/error',onError)",
  ].join('\n')
  const issues=hostNotificationIssues(source)
  assert.equal(issues.length,2)
  assert.match(issues[0],/lines 3, 4 subscribe to session\/destroyed/)
  assert.match(issues[0],/session\/disposed/)
  assert.match(issues[1],/model\/finished/)
  assert.doesNotMatch(issues.join('\n'),/my-extension|session\/invalid|model\/other/)
})
