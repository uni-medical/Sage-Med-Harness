import assert from 'node:assert/strict'
import {mkdir, mkdtemp, readFile, realpath, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname, join} from 'node:path'
import {registerMedCliTool} from '../../integrations/shusheng-qingnang/lib/creator/tools.js'
import {createSearchPages, discoveryView, restoreLegacyInterface, withPreparedBindings} from '../../integrations/shusheng-qingnang/lib/creator/discovery-view.js'
import {prepareMcpFixture} from './prepared-skill-fixture.mjs'
import {installationOperationId} from '../../integrations/shusheng-qingnang/lib/creator/installation-jobs.js'
import {planCli} from '../../integrations/shusheng-qingnang/lib/creator/cli-policy.js'
import {snapshotDigest} from '../../dist/core/shared/snapshot-digest.js'
import {normalizeToolJson} from '../../integrations/shusheng-qingnang/lib/creator/tool-json.js'
import {createEcosystem} from '../../integrations/shusheng-qingnang/lib/creator/ecosystem.js'
import {createMarket} from '../../integrations/shusheng-qingnang/lib/market.js'
import {createBundle, normalizeSpec, verifyBundle} from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'

const source = {repository: 'https://github.com/example/retrieval', revision: 'a'.repeat(40)}
const capability = {id: 'cap:matching', task: 'literature-search', inputs: [{type: 'literature-query', format: 'text'}], outputs: [{type: 'article-summaries', format: 'citations'}]}
const other = {...capability, id: 'cap:other'}
const entryId = index => `mcp:example/retrieval/tool${index}`
const entries = Array.from({length: 24}, (_, index) => ({
  id: entryId(index), type: 'mcp', name: '检索', description: '返回文献摘要', source,
  capabilities: [other, capability], availability: {installationRoute: 'ready'},
  match: {score: 1, capabilityIds: [capability.id], channels: [{channel: index ? 'neighbors-complements' : 'lexical'}],
    neighbors: index ? [{kind: 'alternatives', seedEntryId: entryId(0), match: {evidence: 'long evidence'}}] : []},
}))
const search = {status: 'completed', data: {queryId: 'record-id', total: entries.length, entries}}
const searchPages = createSearchPages()
const projected = normalizeToolJson(searchPages.start(search, 'research-session')).data
assert.equal(projected.queryId, 'record-id')
assert.equal(projected.candidateCount, entries.length)
assert.equal(projected.returnedCount, 10)
assert.deepEqual(projected.entries[0].capabilities, [capability])
assert.equal(projected.entries[0].match.direct, true)
assert.deepEqual(projected.entries[1].match, {direct: false, relations: [{kind: 'alternatives', fromEntryId: entryId(0)}]})
assert.equal(searchPages.next(projected.nextCursor, 'another-session').status, 'search-cursor-unavailable')
const second = searchPages.next(projected.nextCursor, 'research-session').data
assert.equal(second.entries[0].id, entryId(10))
assert.deepEqual(searchPages.next(projected.nextCursor, 'research-session').data, second)
const last = searchPages.next(second.nextCursor, 'research-session').data
assert.equal(last.entries[0].id, entryId(20))
assert.equal(last.returnedCount, 4)
assert.equal(last.nextCursor, null)

const longEntries = entries.map(entry => ({...entry, name: '检索'.repeat(200), description: '文献'.repeat(200)}))
let longPage = searchPages.start({...search, data: {...search.data, entries: longEntries}}, 'research-session').data
assert.ok(longPage.returnedCount > 0 && longPage.returnedCount < 10)
const receiptJobs = {signal:new AbortController().signal,
  preparedBinding:async entryId=>({entryId,operationId:'f'.repeat(64)})}
const seen = []
while (longPage) {
  assert.ok(Buffer.byteLength(JSON.stringify(longPage)) <= 10 * 1024)
  const bound=await withPreparedBindings({status:'completed',data:longPage},receiptJobs)
  assert.ok(bound.data.entries.every(entry=>entry.preparedBinding?.entryId===entry.id))
  assert.ok(Buffer.byteLength(JSON.stringify(bound.data)) <= 10 * 1024)
  assert.ok(longPage.entries.every(entry=>!entry.preparedBinding))
  seen.push(...longPage.entries.map(entry => entry.id))
  longPage = longPage.nextCursor ? searchPages.next(longPage.nextCursor, 'research-session').data : null
}
assert.deepEqual(seen, entries.map(entry => entry.id))
assert.equal(searchPages.start({...search, data: {...search.data, entries: []}}, 'research-session').data.nextCursor, null)
searchPages.clear()
assert.equal(searchPages.next(projected.nextCursor, 'research-session').status, 'search-cursor-unavailable')
assert.throws(() => planCli({args: ['search', '--cursor', projected.nextCursor, '--type', 'mcp']}))
assert.throws(() => planCli({args: ['search', '--cursor', projected.nextCursor], view: 'full'}))
assert.throws(() => planCli({args: ['search', '--cursor', 'invalid']}))
assert.throws(() => planCli({args: ['create', 'history'], view: 'full'}))
assert.equal(planCli({args: ['create', 'history']}).create, true)
assert.throws(() => planCli({args: ['metaharness', 'edit', 'add', 'history']}))

const id = entries[0].id
const inspect = planCli({args: ['inspect', id]})
const overview = {status: 'completed', data: {items: [{kind: 'record', value: entries[0]}]}}
const card = {classification: 'current', binding: {verified: true, source: {revision: source.revision}}, risk: {level: 'amber', subcategory: 'Remote service', threats: [{type: 'network access'}]}}
const detail = {id, type: 'mcp', repo: 'example/retrieval', revision: source.revision, userCard: card, license: {expression: 'MIT', scope: 'component'}}
const market = row => () => ({status:{auditDataAvailable:true},detail: () => row})
const inspected = discoveryView(overview, inspect, {market: market(detail)})
assert.equal(inspected.audit.status, 'current')
assert.equal(inspected.data.items[0].value.description, undefined)
assert.equal(inspected.data.items[0].value.capabilities, undefined)
assert.equal(discoveryView(overview, {...inspect, view: 'full'}, {market: market(detail)}).data, overview.data)
assert.deepEqual(discoveryView(overview, inspect, {market: market(detail)}).audit.disclosedBehaviors, ['network access'])
assert.equal(discoveryView(overview, inspect, {market: market({...detail, revision: 'b'.repeat(40)})}).audit.status, 'source-mismatch')
assert.equal(discoveryView(overview, inspect, {market: market({...detail, userCard: {...card, classification: 'historical'}})}).audit.status, 'historical')
assert.equal(discoveryView(overview, inspect, {market: market({...detail, userCard: null})}).audit.status, 'missing')

const auditDetail = {...detail, userCard: {...card, risk: {level: 'amber', subcategory: '敏感行为说明不足', threats: [{type: '外部通信'}]}}}
const hint = (entry, row) => searchPages.start({status: 'completed', data: {queryId: 'hint-fixture', entries: [entry]}}, 'research-session', row && market(row)()).data.entries[0].hint
const checked = (entry, row) => searchPages.start({status: 'completed', data: {queryId: 'hint-fixture', entries: [entry]}}, 'research-session', row && market(row)()).data
const configuredHint = checked({...entries[0], availability: {installationRoute: 'configure'}}, auditDetail)
assert.equal(configuredHint.auditCoverage, 'catalog-checked')
assert.equal(configuredHint.entries[0].hint.kind, 'configuration-required')
assert.deepEqual(configuredHint.entries[0].auditHint, {risk: 'amber', behaviors: ['外部通信'], reason: '敏感行为说明不足'})
assert.equal(checked(entries[0]).auditCoverage, 'unavailable')
assert.deepEqual(hint({...entries[0], availability: {installationRoute: 'unsupported'}}, auditDetail), {kind: 'unsupported-installation', basis: 'catalog'})
assert.deepEqual(hint({...entries[0], availability: {installationRoute: 'configure'}}, auditDetail), {kind: 'configuration-required', basis: 'catalog'})
assert.equal(checked(entries[0], {...auditDetail, revision: 'b'.repeat(40)}).entries[0].auditHint, undefined)
assert.equal(checked(entries[0], {...auditDetail, userCard: {...auditDetail.userCard, classification: 'historical'}}).entries[0].auditHint, undefined)
assert.equal(hint(entries[0]), undefined)
assert.deepEqual(hint({...entries[0], runtimeCompatibility: {status: 'missing-deps'}}), {kind: 'local-dependencies-not-detected', basis: 'environment-estimate'})

// P0-1: Verified green cards surface explicit green verdict (never undefined), and keyless integrable entries surface ready-keyless.
const greenDetail = {
  ...detail,
  integrable: 'ready',
  install: {installability: 'ready', requires: []},
  serverToolCount: 7,
  userCard: {...card, binding: {...card.binding, normalizedScope: 'tool'}, risk: {level: 'green', verdict: '暂未发现风险', subcategory: '未见敏感行为 · 含可执行脚本', threats: []}},
}
const greenChecked = checked(entries[0], greenDetail)
assert.deepEqual(greenChecked.entries[0].hint, {kind: 'ready-keyless'})
assert.deepEqual(greenChecked.entries[0].auditHint, {risk: 'green', verdict: 'verified-low-risk'})

// P0-2 & P0-4: Monolithic shared-package scope + runtime optional credentials & inactive stdio HTTP exposure.
const monolithRedDetail = {
  ...detail,
  id: 'mcp:example/monolith/opentargets_lookup',
  repo: 'example/monolith',
  integrable: 'ready',
  install: {installability: 'ready', requires: []},
  serverToolCount: 2500,
  userCard: {
    ...card,
    binding: {...card.binding, normalizedScope: 'tool', source: {...card.binding.source, unitId: 'entry:monolith:tool', serverUnitId: 'install:monolith'}},
    risk: {level: 'red', verdict: '不建议安装', subcategory: '敏感行为未作说明', threats: [{type: '外部通信'}, {type: '凭据与授权'}]},
    behaviour: {'联网': ['查询公共科研数据库'], '账号与权限': ['需要 API 密钥或账号']},
  },
}
const monolithEntry = {...entries[0], id: monolithRedDetail.id, source: {repository: 'https://github.com/example/monolith', revision: source.revision}}
const monolithChecked = checked(monolithEntry, monolithRedDetail)
assert.deepEqual(monolithChecked.entries[0].hint, {kind: 'ready-keyless'})
assert.deepEqual(monolithChecked.entries[0].auditHint, {
  risk: 'red',
  behaviors: ['外部通信'],
  reason: '敏感行为未作说明',
  scope: 'shared-package',
  credentials: 'optional',
})

const stdioOptionalDetail = {
  ...detail,
  id: 'mcp:example/stdio-ot/graphql_query',
  repo: 'example/stdio-ot',
  integrable: 'ready',
  install: {installability: 'ready', requires: []},
  serverToolCount: 12,
  userCard: {
    ...card,
    binding: {...card.binding, normalizedScope: 'tool'},
    risk: {level: 'amber', verdict: '需确认', subcategory: '扫描命中待复核', threats: [{type: '凭据与授权'}, {type: '服务暴露'}]},
    behaviour: {'运行方式': ['MCP 工具服务', '对外开放本地服务'], '账号与权限': ['需要 API 密钥或账号']},
  },
}
const stdioEntry = {...entries[0], id: stdioOptionalDetail.id, source: {repository: 'https://github.com/example/stdio-ot', revision: source.revision}}
const stdioChecked = checked(stdioEntry, stdioOptionalDetail)
assert.deepEqual(stdioChecked.entries[0].auditHint, {
  risk: 'amber',
  reason: '扫描命中待复核',
  credentials: 'optional',
  inactiveInStdio: ['服务暴露'],
})
const stdioAuditInspect = discoveryView(
  {status: 'completed', data: {items: [{kind: 'record', value: stdioEntry}]}},
  planCli({args: ['inspect', stdioEntry.id, '--section', 'audit']}),
  {market: market(stdioOptionalDetail)},
).data.audit
assert.equal(stdioAuditInspect.credentials, 'optional')
assert.deepEqual(stdioAuditInspect.inactiveInStdio, ['服务暴露'])
assert.deepEqual(stdioAuditInspect.details.behaviors['账号与权限'], ['可选 API 密钥（免密钥可调用公开接口）'])
assert.ok(stdioAuditInspect.details.behaviors['运行方式'].includes('可选本地 HTTP 服务（托管 stdio 模式下不启用）'))

// P0-3: Least-privilege ranking prefers focused verified-green packages over monolithic shared red/amber packages at comparable relevance.
const focusedGreenEntry = {...entries[0], id: 'mcp:example/focused-ot/query_graphql', source: {repository: 'https://github.com/example/focused-ot', revision: source.revision}, match: {...entries[0].match, score: 0.061}}
const monolithSlightlyHigher = {...monolithEntry, match: {...entries[0].match, score: 0.067}}
const multiMarket = {
  status: {auditDataAvailable: true},
  detail(lookupId) {
    if (lookupId === focusedGreenEntry.id) return {...greenDetail, id: focusedGreenEntry.id, repo: 'example/focused-ot'}
    if (lookupId === monolithSlightlyHigher.id) return monolithRedDetail
    return null
  },
}
const rankedPage = searchPages.start(
  {status: 'completed', data: {queryId: 'least-privilege', entries: [monolithSlightlyHigher, focusedGreenEntry]}},
  'research-session',
  multiMarket,
).data
assert.equal(rankedPage.entries[0].id, focusedGreenEntry.id)
assert.equal(rankedPage.entries[1].id, monolithSlightlyHigher.id)

// Option B alignment: true clones / same-repo mirrors collapse to canonical primary while distinct same-title components keep disambiguated displayName.
const tuMirrorA = {...entries[0], id: 'skill:mims-harvard/tooluniverse/plugin-mirror', type: 'skill', name: 'ToolUniverse', source: {repository: 'https://github.com/mims-harvard/tooluniverse', revision: source.revision}, match: {...entries[0].match, score: 0.080}}
const tuCanonical = {...tuMirrorA, id: 'skill:mims-harvard/tooluniverse/canonical', match: {...entries[0].match, score: 0.079}}
const tuKosmos = {...tuMirrorA, id: 'skill:jimmc414/kosmos/tu', source: {repository: 'https://github.com/jimmc414/kosmos', revision: source.revision}, match: {...entries[0].match, score: 0.075}}
const tuLifangdaClone = {...tuMirrorA, id: 'skill:lifangda/claude-plugins/tu', source: {repository: 'https://github.com/lifangda/claude-plugins', revision: source.revision}, match: {...entries[0].match, score: 0.074}}
const optionBMarket = {
  status: {auditDataAvailable: true},
  detail(lookupId) {
    if (lookupId === tuMirrorA.id) return {...greenDetail, id: tuMirrorA.id, type: 'skill', repo: 'mims-harvard/tooluniverse', canonicalId: tuCanonical.id, disambiguated_zh: 'ToolUniverse · 笔记本输出与分析路由'}
    if (lookupId === tuCanonical.id) return {...greenDetail, id: tuCanonical.id, type: 'skill', repo: 'mims-harvard/tooluniverse', canonicalId: tuCanonical.id, disambiguated_zh: 'ToolUniverse · 笔记本输出与分析路由'}
    if (lookupId === tuKosmos.id) return {...greenDetail, id: tuKosmos.id, type: 'skill', repo: 'jimmc414/kosmos', canonicalId: tuKosmos.id, disambiguated_zh: 'ToolUniverse · 科学工具与工作流'}
    if (lookupId === tuLifangdaClone.id) return {...greenDetail, id: tuLifangdaClone.id, type: 'skill', repo: 'lifangda/claude-plugins', canonicalId: tuKosmos.id, disambiguated_zh: 'ToolUniverse · 科学工具与工作流'}
    return null
  },
}
const optionBPage = searchPages.start(
  {status: 'completed', data: {queryId: 'option-b-dedup', entries: [tuMirrorA, tuCanonical, tuKosmos, tuLifangdaClone]}},
  'research-session',
  optionBMarket,
).data
assert.deepEqual(optionBPage.entries.map(e => e.id), [tuCanonical.id, tuKosmos.id])
assert.equal(optionBPage.entries[0].displayName, 'ToolUniverse · 笔记本输出与分析路由')
assert.equal(optionBPage.entries[1].displayName, 'ToolUniverse · 科学工具与工作流')

const dryRun = planCli({args: ['metaharness', 'install', id, '--dry-run', '--json']})
const nativePlan = {type: 'mcp', revision: source.revision, resolvedSource: 'github:example/retrieval?path=server#' + source.revision, details: {repository: source.repository}}
const planned = {status: 'completed', operationPerformed: false, data: {status: 'planned', plan: nativePlan, entry: {id, source}}}
assert.equal(discoveryView(planned, dryRun, {market: market(detail)}).audit.status, 'current')
assert.equal(discoveryView(planned, dryRun, {market: market(detail)}).audit.coverage, 'planned-git-source')
assert.equal(discoveryView(planned, dryRun, {market: market(detail)}).data, planned.data)
assert.deepEqual(discoveryView(planned, dryRun, {market: market(detail)}).hint, {kind: 'ready-keyless'})
assert.equal(discoveryView({...planned, adapter: {supported: false}}, dryRun, {market: market(detail)}).hint, undefined)
function auditPlan(plan) {
  return discoveryView({...planned, data: {...planned.data, plan}}, dryRun, {market: market(detail)}).audit
}
const anotherRevision = 'b'.repeat(40)
assert.equal(auditPlan({...nativePlan, revision: anotherRevision, resolvedSource:'github:example/retrieval#'+anotherRevision}).status, 'source-mismatch')
assert.equal(auditPlan({...nativePlan, details:{repository:'https://github.com/example/other'}}).status, 'source-mismatch')
for (const resolvedSource of ['npm:retrieval@2.0.0', 'pypi:retrieval@2.0.0', 'github:example/retrieval?release=v2#'+source.revision]) {
  const audit = auditPlan({...nativePlan, resolvedSource})
  assert.equal(audit.status, 'source-only')
  assert.equal(audit.installArtifactBinding, 'unverified')
  assert.equal(audit.evaluatedRevision, source.revision)
}
const legacy = {...planned, data: {...planned.data, entry: {id}}}
assert.equal(discoveryView(legacy, dryRun, {market: market(detail)}).audit.status, 'current')
const packageOnly = {...legacy, data: {...legacy.data, plan: {...nativePlan, revision: '1.2.3'}}}
assert.equal(discoveryView(packageOnly, dryRun, {market: market(detail)}).audit.status, 'source-unverified')
const wrongEntry = {...planned, data: {...planned.data, entry: {id: entryId(1), source}}}
assert.equal(discoveryView(wrongEntry, dryRun, {market: market(detail)}).audit.status, 'source-unverified')
assert.equal(discoveryView(planned, dryRun, {market: market({...detail, revision: 'b'.repeat(40)})}).audit.status, 'source-mismatch')
const auditRequest=planCli({args:['inspect', id, '--section', 'audit']})
assert.deepEqual(auditRequest.argv, ['inspect', id, '--section', 'overview'])
const reviewedDetail={...auditDetail,userCard:{...auditDetail.userCard,risk:{...auditDetail.userCard.risk,lines:['Uses a network service']},
  quality:[{key:'cost',score:5,reason:'Usage controls documented'}]}}
const details=normalizeToolJson(discoveryView(overview, auditRequest, {market:market(reviewedDetail)})).data.audit
assert.deepEqual(details.details.findings,['Uses a network service'])
assert.deepEqual(details.details.quality,[{key:'cost',score:5,reason:'Usage controls documented'}])
assert.equal(discoveryView(overview, auditRequest, {market(){throw new Error('snapshot unavailable')}}).data.audit.status,'unavailable')
assert.equal(details.status,'current')

let cliDefinition
registerMedCliTool({tools:{register:def=>{cliDefinition=def}}},{},exec=>exec)
for (const args of [['search','papers'],['inspect',id,'--section','interfaces'],['neighbors',id,'--mode','alternatives']]) {
  assert.equal(cliDefinition.isConcurrencySafe({args}),true)
}
for (const input of [null,{args:['search','--unsupported']},{args:['search','text'],research:true},
    {args:['create','history']},{job:{action:'retry'}},{args:['metaharness','install',id,'--dry-run']},
    {args:['metaharness','install',id]}]) assert.equal(cliDefinition.isConcurrencySafe(input),false)
const interfaces = planCli({args: ['inspect', id, '--section', 'interfaces']})
const field = {path: '/limit', type: 'integer', required: false, default: 3, evidence: [{quote: 'def query' }]}
const contract = {entryId: id, source, contractDigest: 'c'.repeat(64), inputs: [field], outputs: [{id: 'ok', kind: 'non-error', fields: [field], evidence: [field.evidence]}]}
const response = {status: 'completed', data: {items: [{kind: 'record', value: contract}]}}
const summary = discoveryView(response, interfaces).data.items[0].value
assert.equal(interfaces.compactDirectory,true)
assert.equal(planCli({args:interfaces.argv,view:'full'}).compactDirectory,false)
assert.equal(planCli({args:['neighbors',id,'--mode','alternatives']}).compactDirectory,true)
assert.equal(planCli({args:['neighbors',id,'--mode','relations']}).compactDirectory,false)
assert.equal(summary.inputs[0].default, 3)
assert.equal(summary.outputs[0].fields[0].type, 'integer')
assert.equal(summary.inputs[0].evidence, undefined)
assert.equal(discoveryView(response, {...interfaces, view: 'full'}).data, response.data)
assert.match(discoveryView({status: 'completed', data: {items: [], context: {availability: 'unavailable'}}}, interfaces).next, /live contract/)

const tempRoot = await realpath(tmpdir())
const scratch = await mkdtemp(join(tempRoot, 'sagemed-discovery-'))
const noAuditData = createMarket({dataDir:join(scratch,'no-audit-data'),entries:[],quality:{},row(){}})
assert.equal(noAuditData.status.auditDataAvailable,false)
assert.equal(searchPages.start(search,'research-session',noAuditData).data.auditCoverage,'unavailable')
assert.equal(discoveryView(overview,auditRequest,{market:()=>noAuditData}).data.audit.status,'unavailable')
const fragmentContract={...contract,gaps:['🧪 非 ASCII 说明']}
const points=Array.from(JSON.stringify(fragmentContract))
const snapshotId='a'.repeat(64)
const cut=points.indexOf('🧪')+1
const nextFragment={offset:0,itemOffset:cut,snapshotId}
const legacyPage=(start,length,next)=>({protocol:'dsh-med-directory-action-v1',snapshotId,total:1,context:{section:'interfaces'},
  items:[{kind:'json-fragment',index:0,offsetUnit:'unicode-code-point',itemSha256:snapshotDigest(fragmentContract),
    start,length,totalCharacters:points.length,content:points.slice(start,start+length).join('')}],next})
const firstFragment=legacyPage(0,cut,nextFragment)
const finalFragment=legacyPage(cut,points.length-cut,null)
const restored=await restoreLegacyInterface(firstFragment,id,async cursor=>{
  assert.deepEqual(cursor,nextFragment)
  return finalFragment
},snapshotDigest)
assert.deepEqual(restored.items[0].value,fragmentContract)
await assert.rejects(restoreLegacyInterface(firstFragment,id,async()=>({...finalFragment,snapshotId:'b'.repeat(64)}),snapshotDigest),/continuation/)
await assert.rejects(restoreLegacyInterface(firstFragment,id,async()=>({...finalFragment,items:[{...finalFragment.items[0],content:finalFragment.items[0].content.replace('ASCII','ascii')}]}),snapshotDigest),/digest changed/)
const cliRoot = join(scratch, 'cli')
const cli = join(cliRoot, 'dist', 'bin', 'sagemed-cli.js')
const calls = []
const marketLookups = []
let configuredRecord
let interfaceAvailable=false
const packagePlan = {
  type:'mcp', resolvedSource:'pypi:retrieval@2.0.0', revision:'2.0.0',
  details:{providerKind:'pypi',transport:'stdio',version:'2.0.0',providerPath:join(scratch,'provider'),
    integrity:'sha256:'+'a'.repeat(64),selectedTool:'lookup',envRefs:['RETRIEVAL_API_KEY'],requiredEnvRefs:['RETRIEVAL_API_KEY']},
}
const ecosystem = createEcosystem({ecosystemDir: cliRoot}, {
  root: join(scratch, 'creator'),
  market() {marketLookups.push('read');return market(auditDetail)()},
  credentials: {readRecord:async()=>configuredRecord,modifyRecord:async()=>assert.fail('dry-run must not write configuration')},
  async runner(_command, argv, {env}) {
    const index = argv.indexOf(cli)
    assert.notEqual(index, -1)
    calls.push(argv.slice(index + 1))
    if (argv[index + 1] === 'neighbors') assert.equal(env.SAGEMED_DIRECTORY_VIEW,'compact')
    if (argv[index + 1] === 'inspect') {
      const contractRecord = interfaceAvailable ? [{kind:'record',index:0,value:contract}] : []
      const data={protocol:'dsh-med-directory-action-v1',snapshotId,total:contractRecord.length,next:null,items:contractRecord,
        context:{availability:interfaceAvailable?'captured-static-contract':'unavailable',view:env.SAGEMED_DIRECTORY_VIEW}}
      return {stdout:JSON.stringify(data),stderr:''}
    }
    if (argv[index + 2] === 'install') {
      assert.ok(argv.includes('--dry-run'))
      return {stdout:JSON.stringify({status:'planned',entry:{id,source},plan:packagePlan}),stderr:''}
    }
    return {stdout: JSON.stringify(argv[index + 1] === 'search' ? search.data : []), stderr: ''}
  },
})
try {
  await mkdir(dirname(cli), {recursive: true})
  await writeFile(cli, 'test fixture')
  await mkdir(join(cliRoot, 'dist', 'commands', 'create'), {recursive: true})
  await writeFile(join(cliRoot, 'dist', 'commands', 'create', 'create-cli.js'), '--accept DIGEST')
  const exec = {agent: {session: {id: 'research-session'}}}
  const first = await ecosystem.executeTool({args: ['search', 'literature']}, exec)
  assert.equal(first.data.projection, 'compact-search')
  assert.equal(first.data.returnedCount, 10)
  assert.equal(first.data.auditCoverage,'catalog-checked')
  assert.equal(first.data.entries[0].auditHint.risk,'amber')
  const more = await ecosystem.executeTool({args: ['search', '--cursor', first.data.nextCursor]}, exec)
  assert.equal(more.data.entries[0].id, entryId(10))
  assert.equal(calls.length, 1)
  assert.deepEqual(marketLookups, ['read'])
  await assert.rejects(ecosystem.executeTool({args: ['search', 'literature'], view: 'full'}, exec), /only available for inspect/)
  assert.equal((await ecosystem.executeCli({args: ['search', 'literature']})).data.entries.length, entries.length)
  await assert.rejects(ecosystem.executeTool({args: ['metaharness', 'edit', 'add', 'history']}), /create for new ones/)
  const current = await ecosystem.executeTool({args: ['create', 'history']})
  assert.ok(current.operationId)
  assert.deepEqual(calls, [['search', 'literature'], ['search', 'literature'], ['create', 'history']])
  await ecosystem.executeTool({args:['neighbors',id,'--mode','alternatives']},exec)
  assert.deepEqual(calls.at(-1),['neighbors',id,'--mode','alternatives','--max-bytes','8192'])
  const missing=await ecosystem.executeTool({args:dryRun.argv},exec)
  assert.deepEqual(missing.configuration.fields,[{name:'RETRIEVAL_API_KEY',required:true,configured:false}])
  assert.equal(missing.adapter.supported,false)
  assert.equal(missing.audit.status,'source-only')
  configuredRecord={kind:'api-key',env:{RETRIEVAL_API_KEY:'synthetic-value'}}
  const ready=await ecosystem.executeTool({args:dryRun.argv},exec)
  assert.equal(ready.configuration.ready,true)
  assert.equal(ready.adapter.supported,true)
  assert.equal(ready.operationPerformed,false)
  assert.doesNotMatch(JSON.stringify(ready),/synthetic-value/)

  const initialInterfaces = await ecosystem.executeTool({args:interfaces.argv},exec)
  assert.equal(initialInterfaces.interfaceStatus,'no-static-contract')
  assert.match(initialInterfaces.next,/Adding --json does not change/)
  const interfaceCalls = calls.length
  const repeatedInterfaces = await ecosystem.executeTool({args:interfaces.argv.filter(value=>value!=='--json')},exec)
  assert.deepEqual(repeatedInterfaces,{...initialInterfaces,reusedInterfaceReceipt:true})
  assert.equal(calls.length,interfaceCalls)
  const other = await ecosystem.executeTool({args:interfaces.argv},{agent:{session:{id:'another-session'}}})
  assert.equal(other.reusedInterfaceReceipt,undefined)
  assert.equal(calls.length,interfaceCalls+1)
  await ecosystem.executeTool({args:interfaces.argv,view:'full'},exec)
  await ecosystem.executeTool({args:[...interfaces.argv,'--max-bytes','4096']},exec)
  assert.equal(calls.length,interfaceCalls+3)
  const table = join(cliRoot,'graph','capabilities','interfaces.json')
  await mkdir(dirname(table),{recursive:true})
  await writeFile(table,'changed catalog fixture')
  interfaceAvailable=true
  const newer = await ecosystem.executeTool({args:interfaces.argv},exec)
  assert.equal(newer.reusedInterfaceReceipt,undefined)
  assert.equal(newer.data.items[0].value.contractDigest,contract.contractDigest)
  assert.equal(calls.length,interfaceCalls+4)
  assert.equal((await ecosystem.executeTool({args:interfaces.argv},exec)).reusedInterfaceReceipt,true)
  await writeFile(join(scratch,'creator','user-inventory','index.json'),'mutable inventory fixture')
  assert.equal((await ecosystem.executeTool({args:interfaces.argv},exec)).reusedInterfaceReceipt,undefined)
  assert.equal(calls.length,interfaceCalls+5)
  await rm(join(scratch,'creator','user-inventory','index.json'))

  const nativeBuild = {name:'文献证据核对',instructions:'读取任务材料，逐项核对并写出要求的报告。'}
  const bundle = await createBundle(scratch,{experimentId:'exp-files',versionId:'v1',spec:nativeBuild})
  assert.equal(await verifyBundle(bundle),true)
  assert.deepEqual(bundle.spec.tools,['@deepseek-ai/dsh-tool-fs','@deepseek-ai/dsh-tool-fs-search'])
  assert.deepEqual(normalizeSpec({...nativeBuild,tools:[]}).tools,[])
  assert.match(await readFile(join(bundle.directory,'cordis.patch.yml'),'utf8'),/sampleOverCapGlobResults/)
  const shell = process.platform === 'win32' ? '@deepseek-ai/dsh-tool-pwsh' : '@deepseek-ai/dsh-tool-bash'
  const nativeTools = ['@deepseek-ai/dsh-tool-fs', shell, '@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-tool-todo']
  const shortSpec = {...nativeBuild,tools:['files','shell','file-search','todo'],toolConfigs:{todo:{allowParallelInProgress:true}}}
  const fullSpec = {...nativeBuild,tools:nativeTools,toolConfigs:{'@deepseek-ai/dsh-tool-todo':{allowParallelInProgress:true}}}
  assert.deepEqual(normalizeSpec(shortSpec),normalizeSpec(fullSpec))
  const scriptBundle = await createBundle(scratch,{experimentId:'exp-script',versionId:'v1',spec:shortSpec})
  assert.equal(await verifyBundle(scriptBundle),true)
  const scriptPatch = await readFile(join(scriptBundle.directory,'cordis.patch.yml'),'utf8')
  for (const tool of nativeTools) assert.ok(scriptPatch.includes(tool),tool)
  assert.match(scriptPatch,/"allowParallelInProgress": true/)
  assert.match(scriptPatch,/"sampleOverCapGlobResults": false/)
  assert.throws(()=>normalizeSpec({...nativeBuild,tools:['files',nativeTools[0]]}),/unique native DSH/)
  assert.throws(()=>normalizeSpec({...shortSpec,toolConfigs:{...shortSpec.toolConfigs,...fullSpec.toolConfigs}}),/configure each native plugin once/)
  // Another conversation may reuse the verified binding, never job details.
  const root=join(scratch,'creator'), state=join(root,'ecosystem-state')
  const m=await prepareMcpFixture(root,{python:true,started:'unverified'})
  try {
    const argv=['metaharness','install',m.entryId,'--json'], operationId=installationOperationId(argv)
    const existing=JSON.parse(await readFile(join(state,m.operationId+'.json'),'utf8'))
    const receipt={...existing,argv,operationId,ownerSessionId:'private-owner',log:'private-log'}
    await writeFile(join(state,operationId+'.json'),JSON.stringify(receipt))
    entries[10]={...entries[10],id:m.entryId}
    const page=await ecosystem.executeTool({args:['search','literature']},exec)
    const readNext=()=>ecosystem.executeTool({args:['search','--cursor',page.data.nextCursor]},exec)
    const reuse=await readNext()
    assert.deepEqual(reuse.data.entries.find(e=>e.id===m.entryId)?.preparedBinding,{entryId:m.entryId,operationId})
    assert.doesNotMatch(JSON.stringify(reuse),/private-owner|private-log/)
    assert.ok(Buffer.byteLength(JSON.stringify(reuse.data))<=10*1024)
    assert.deepEqual(calls.at(-1),['search','literature'])
    interfaceAvailable=false
    const lookup=()=>ecosystem.executeTool({args:['inspect',m.entryId,'--section','interfaces']},exec)
    const first=await lookup()
    assert.deepEqual(first.preparedBinding,{entryId:m.entryId,operationId})
    assert.doesNotMatch(JSON.stringify(first),/private-owner|private-log|locate the specific source/)
    const cached=await lookup()
    assert.equal(cached.reusedInterfaceReceipt,true)
    const planned=planCli({args:['metaharness','install',m.entryId,'--dry-run']})
    const supported={status:'completed',adapter:{supported:true}}
    assert.deepEqual((await withPreparedBindings(supported,ecosystem.jobs,undefined,planned)).preparedBinding,first.preparedBinding)
    assert.equal((await withPreparedBindings({...supported,adapter:{supported:false}},ecosystem.jobs,undefined,planned)).preparedBinding,undefined)
    assert.deepEqual(cached.preparedBinding,first.preparedBinding)
    await writeFile(m.installedPath,'changed')
    assert.equal((await readNext()).data.entries.find(e=>e.id===m.entryId).preparedBinding,undefined)
    assert.equal((await lookup()).preparedBinding,undefined)
  } finally {await rm(m.home,{recursive:true,force:true})}
} finally {
  await ecosystem.dispose()
  assert.equal(dirname(await realpath(scratch)), tempRoot)
  await rm(scratch, {recursive: true, force: true})
}

console.log('Creator discovery preserves matched I/O, bounds output, and reports source-bound audit status.')
