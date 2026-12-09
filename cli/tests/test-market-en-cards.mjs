import assert from 'node:assert/strict'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {Catalog} from '../../integrations/shusheng-qingnang/lib/catalog.js'
import {createMarket} from '../../integrations/shusheng-qingnang/lib/market.js'
import {matchesMarketPlan} from '../../integrations/shusheng-qingnang/lib/creator/component-preflight.js'

test('market.detail returns clean English audit cards for lang=en including the 4 audit-summary entries', () => {
  const catalog = new Catalog(fileURLToPath(new URL('../../integrations/shusheng-qingnang/data', import.meta.url)))
  const market = createMarket(catalog)

  // Verify displayMetadata is 100% matched against market-reference
  assert.equal(market.status.displayMetadata.state, 'current')
  assert.equal(market.status.displayMetadata.matched, 10859)
  assert.equal(market.status.displayMetadata.rejected, 0)

  const cjk = /[\u4e00-\u9fff\u3400-\u4dbf]/

  // 1. Regular entry: ZH vs EN
  const sampleId = 'cli:0xmariowu/autosearch/autosearch-fa04d3c6'
  const zh = market.detail(sampleId, 'zh')
  const en = market.detail(sampleId, 'en')
  assert(zh?.userCard && en?.userCard)
  assert.match(zh.userCard.risk.verdict, cjk)
  assert.doesNotMatch(en.userCard.risk.verdict, cjk)
  assert.doesNotMatch(JSON.stringify(en.userCard.risk), cjk)
  assert.doesNotMatch(JSON.stringify(en.userCard.function), cjk)
  assert.doesNotMatch(JSON.stringify(en.userCard.behaviour), cjk)
  assert.doesNotMatch(JSON.stringify(en.userCard.medical), cjk)
  // Judge rationale preserved from base card
  assert(en.userCard.quality.every(q => typeof q.label === 'string' && !cjk.test(q.label)))

  // 2. All 4 previously-redacted entries have complete English cards
  const redactedIds = [
    'mcp:mims-harvard/tooluniverse/conoserver_get_conopeptide',
    'skill:freedomintelligence/openclaw-medical-skills/freedomintelligence-openclaw-medical-skills-skills-aav-vector-design-agent',
    'skill:pharmolix/openbiomed/pharmolix-openbiomed-skills-mutation-design-aav',
    'dsh-plugin:user/added/53bf3729e6bc862074f5a1f8',
  ]
  for (const id of redactedIds) {
    const det = market.detail(id, 'en')
    assert(det?.userCard, `missing EN card for ${id}`)
    assert.doesNotMatch(det.userCard.risk.verdict, cjk, `CJK leaked in risk.verdict for ${id}`)
    assert.doesNotMatch(JSON.stringify(det.userCard.function), cjk, `CJK leaked in function for ${id}`)
    assert.doesNotMatch(JSON.stringify(det.userCard.medical), cjk, `CJK leaked in medical for ${id}`)
  }
})

test('market opens a reviewed local metadata tool before it has an archived card', () => {
  const catalog = new Catalog(fileURLToPath(new URL('../../integrations/shusheng-qingnang/data', import.meta.url)))
  const name = 'get_gene_metadata'
  const id = `mcp:longevity-genie/biothings-mcp/${name}`
  const source = {
    repository: 'https://github.com/longevity-genie/biothings-mcp',
    revision: 'bbfb870f55ee18482200db8492915e59d70f5fe6',
  }
  const install = {
    source: 'github:longevity-genie/biothings-mcp?mcp=mcp-metadata',
    installability: 'ready',
    verification: 'runtime-tested',
    requiresAllowUnreviewed: false,
    serverName: 'biothings-metadata',
  }
  const entry = {id, name, description: 'Public database metadata', sourceName: name, type: 'mcp', trust: 'formal', source, install}
  const installEntries = new Map([[id, entry]])
  const market = createMarket(catalog, installEntries)
  const detail = market.detail(id)
  assert.equal(detail.nativeEntryId, id)
  assert.equal(detail.catalogOnly, true)
  assert.equal(detail.userCard, null)
  assert.equal(detail.install.specifier, install.source)
  assert.equal(detail.install.verification, 'runtime-tested')

  const plan = {
    type: 'mcp',
    requestedSource: install.source,
    resolvedSource: 'pypi:biothings-mcp@0.1.6?entrypoint=stdio',
    revision: source.revision,
    verification: 'catalog-reviewed',
    requiresAllowUnreviewed: false,
    details: {
      args: [],
      providerKind: 'pypi',
      transport: 'stdio',
      entrypoint: 'stdio',
      serverName: install.serverName,
      packageName: 'biothings-mcp',
      version: '0.1.6',
      integrity: 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807',
      catalogMcpTool: name,
    },
  }
  const selected = {id, source, installSource: install.source, catalogMcpTool: name}
  assert.equal(matchesMarketPlan({entry: selected, plan}, detail), true)
  const otherWheel = {...plan, details: {...plan.details, integrity: 'sha256:' + 'f'.repeat(64)}}
  assert.equal(matchesMarketPlan({entry: selected, plan: otherWheel}, detail), false)

  installEntries.set(id, {...entry, trust: 'candidate'})
  assert.equal(market.detail(id), null)
})

test('default browse ranking mixes component types and spreads repositories on page 1', () => {
  const catalog = new Catalog(fileURLToPath(new URL('../../integrations/shusheng-qingnang/data', import.meta.url)))
  const market = createMarket(catalog)
  const page0 = market.list(new URLSearchParams({page: '0'}))
  assert.equal(page0.entries.length, 24)
  const types = new Set(page0.entries.map(e => e.type))
  assert(types.size >= 2, `Expected multiple component types on page 1, got ${[...types].join(', ')}`)
  assert(!page0.entries.every(e => e.type === 'cli'), 'Page 1 must not be CLI-only')
  const repos = new Set(page0.entries.map(e => (e.repo || e.id).toLowerCase()))
  assert(repos.size >= 16, `Expected diverse repos on page 1, got only ${repos.size}`)
})
