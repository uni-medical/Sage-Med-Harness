import assert from 'node:assert/strict'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {Catalog} from '../integrations/shusheng-qingnang/lib/catalog.js'
import {createMarket} from '../integrations/shusheng-qingnang/lib/market.js'

test('market.detail returns clean English audit cards for lang=en including the 4 audit-summary entries', () => {
  const catalog = new Catalog(fileURLToPath(new URL('../integrations/shusheng-qingnang/data', import.meta.url)))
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

test('default browse ranking mixes component types and spreads repositories on page 1', () => {
  const catalog = new Catalog(fileURLToPath(new URL('../integrations/shusheng-qingnang/data', import.meta.url)))
  const market = createMarket(catalog)
  const page0 = market.list(new URLSearchParams({page: '0'}))
  assert.equal(page0.entries.length, 24)
  const types = new Set(page0.entries.map(e => e.type))
  assert(types.size >= 2, `Expected multiple component types on page 1, got ${[...types].join(', ')}`)
  assert(!page0.entries.every(e => e.type === 'cli'), 'Page 1 must not be CLI-only')
  const repos = new Set(page0.entries.map(e => (e.repo || e.id).toLowerCase()))
  assert(repos.size >= 16, `Expected diverse repos on page 1, got only ${repos.size}`)
})
