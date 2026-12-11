import assert from 'node:assert/strict'
import {test} from 'node:test'
import {fileURLToPath} from 'node:url'
import {Catalog} from '../integrations/shusheng-qingnang/lib/catalog.js'
import {createMarket} from '../integrations/shusheng-qingnang/lib/market.js'
import {loadMarketInstallEntries} from '../integrations/shusheng-qingnang/lib/market-reference.js'
import {matchesMarketPlan} from '../integrations/shusheng-qingnang/lib/creator/component-preflight.js'

test('market.detail returns clean English audit cards for lang=en including the 4 audit-summary entries', () => {
  const catalog = new Catalog(fileURLToPath(new URL('../integrations/shusheng-qingnang/data', import.meta.url)))
  const market = createMarket(catalog)

  // Verify displayMetadata is 100% matched against physically deduplicated market-reference
  assert.equal(market.status.displayMetadata.state, 'current')
  assert.equal(market.status.displayMetadata.matched, 10060)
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
  const catalog = new Catalog(fileURLToPath(new URL('../integrations/shusheng-qingnang/data', import.meta.url)))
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

test('default browse ranking mixes component types and spreads repositories on page 1', async () => {
  const catalog = new Catalog(fileURLToPath(new URL('../integrations/shusheng-qingnang/data', import.meta.url)))
  const root = fileURLToPath(new URL('..', import.meta.url))
  const installEntries = await loadMarketInstallEntries({catalogDir: root, ecosystemDir: root})
  for (const market of [createMarket(catalog), createMarket(catalog, installEntries)]) {
    const page0 = market.list(new URLSearchParams({page: '0'}))
    assert.equal(page0.entries.length, 24)
    const types = new Set(page0.entries.map(e => e.type))
    assert(types.size >= 2, `Expected multiple component types on page 1, got ${[...types].join(', ')}`)
    assert(!page0.entries.every(e => e.type === 'cli'), 'Page 1 must not be CLI-only')
    const repos = new Set(page0.entries.map(e => (e.repo || e.id).toLowerCase()))
    assert(repos.size >= 16, `Expected diverse repos on page 1, got only ${repos.size}`)
    for (const entry of page0.entries) {
      assert.equal(entry.integrable, 'ready', `Expected page 1 entry ${entry.id} to be directly integrable, got ${entry.integrable}`)
    }
  }
})

test('market folds only verified true clones (>=10,000 visible) and disambiguates same-title different-content components', () => {
  const catalog = new Catalog(fileURLToPath(new URL('../integrations/shusheng-qingnang/data', import.meta.url)))
  const market = createMarket(catalog)
  const cjk = /[\u4e00-\u9fff\u3400-\u4dbf]/

  // 1. Underlying snapshot is physically deduplicated (10,859 -> 10,060, -799 true clones)
  assert.equal(market.status.catalogEntries, 10060)
  assert.equal(market.status.visibleEntries, 10060)
  assert(market.status.collapsedSameRepoMirrors >= 150, `Expected >=150 same-repo mirror skills collapsed, got ${market.status.collapsedSameRepoMirrors}`)
  assert(market.status.collapsedTrueClones >= 500, `Expected >=500 verified cross-repo clones folded, got ${market.status.collapsedTrueClones}`)
  const allList = market.list(new URLSearchParams({page: '0'}))
  assert(allList.total >= 10000, `Expected >=10,000 visible components under Option B, got ${allList.total}`)
  assert.equal(allList.total, market.status.visibleEntries)

  // Backward-compatible detail(id) works for both dropped same-repo mirrors and folded cross-repo clones
  const droppedMirrorDetail = market.detail('skill:mims-harvard/tooluniverse/mims-harvard-tooluniverse-plugin-skills-tooluniverse-d627580a', 'zh')
  assert(droppedMirrorDetail, 'Dropped same-repo mirror ID must remain accessible via detail(id)')
  const foldedCloneDetail = market.detail('skill:lifangda/claude-plugins/lifangda-claude-plugins-cli-tool-skills-library-scientific-computing-other-packages-tooluniverse', 'zh')
  assert(foldedCloneDetail, 'Folded cross-repo clone ID must remain accessible via detail(id)')

  // 2. The 7 raw "ToolUniverse" skills collapse true clones (3 mims-harvard paths -> 1; kosmos + lifangda -> 1)
  // while keeping all 4 genuinely different implementations separate AND giving each a distinct title
  const tuSkillsList = []
  for (let p = 0; p < 4; p++) {
    const res = market.list(new URLSearchParams({q: 'tooluniverse', type: 'skill', page: String(p)}))
    tuSkillsList.push(...res.entries)
    if (p + 1 >= res.pages) break
  }
  const tuExactSkills = tuSkillsList.filter(e => e.name.toLowerCase() === 'tooluniverse')
  assert.equal(tuExactSkills.length, 4, `Expected 4 distinct ToolUniverse skill implementations, got ${tuExactSkills.length}`)
  assert.equal(tuExactSkills[0].repo.toLowerCase(), 'mims-harvard/tooluniverse', 'Official upstream repo must rank first among ToolUniverse skills')

  const kosmosCard = tuExactSkills.find(e => e.repo.toLowerCase() === 'jimmc414/kosmos')
  assert(kosmosCard, 'Expected jimmc414/kosmos ToolUniverse card')
  assert.equal(kosmosCard.variantCount, 1, 'Expected kosmos card to fold lifangda/claude-plugins as +1 mirror')
  const kosmosDetail = market.detail(kosmosCard.id, 'zh')
  assert(kosmosDetail.sourceVariants.some(v => v.repo.toLowerCase() === 'lifangda/claude-plugins'), 'Detail must list lifangda/claude-plugins as mirror variant')

  // Capability Atlas presentation() also exposes disambiguated_zh / disambiguated_en for same-title different-content components
  const kosmosAtlasRow = catalog.row(kosmosCard.id)
  const kosmosPres = market.presentation(kosmosAtlasRow)
  assert.equal(kosmosPres.disambiguated_zh, kosmosCard.disambiguated_zh)
  assert.equal(kosmosPres.disambiguated_en, kosmosCard.disambiguated_en)

  const distinctZh = new Set(tuExactSkills.map(e => e.disambiguated_zh))
  const distinctEn = new Set(tuExactSkills.map(e => e.disambiguated_en))
  assert.equal(distinctZh.size, 4, `Expected 4 distinct ZH disambiguated titles, got ${JSON.stringify([...distinctZh])}`)
  assert.equal(distinctEn.size, 4, `Expected 4 distinct EN disambiguated titles, got ${JSON.stringify([...distinctEn])}`)
  for (const titleEn of distinctEn) assert.doesNotMatch(titleEn, cjk, `CJK leaked in EN disambiguated title: ${titleEn}`)

  // 3. Search spacing prevents generic "ToolUniverse" clones from monopolizing the top 6 slots
  const tuAllPage = market.list(new URLSearchParams({q: 'tooluniverse', page: '0'}))
  const top6GenericSkills = tuAllPage.entries.slice(0, 6).filter(e => e.type === 'skill' && e.name.toLowerCase() === 'tooluniverse')
  assert(top6GenericSkills.length <= 2, `Expected <=2 generic ToolUniverse skills in top 6 slots, got ${top6GenericSkills.length}`)

  // 4. Same-repo distinct MCP sub-servers are NOT merged and expose both subcomponent and distinct titles
  const rwaPage = market.list(new URLSearchParams({q: 'run search script research-workflow-assistant', type: 'mcp', page: '0'}))
  const rwaTools = rwaPage.entries.filter(e => e.name.toLowerCase() === 'run search script')
  assert(rwaTools.length >= 5, `Expected all 5 distinct MCP sub-server tools preserved, got ${rwaTools.length}`)
  assert(rwaTools.every(e => Boolean(e.subcomponent)), `Expected every sub-server tool to expose subcomponent`)
  assert.equal(new Set(rwaTools.map(e => e.disambiguated_zh)).size, rwaTools.length)
  assert.equal(new Set(rwaTools.map(e => e.disambiguated_en)).size, rwaTools.length)
  for (const e of rwaTools) assert.doesNotMatch(e.disambiguated_en, cjk)
})

test('market-ui and task-ui display pure original component names without appending Chinese disambiguation suffixes', async () => {
  const { readFileSync } = await import('node:fs')
  const marketUi = readFileSync(fileURLToPath(new URL('../integrations/shusheng-qingnang/market-ui.js', import.meta.url)), 'utf8')
  const taskUi = readFileSync(fileURLToPath(new URL('../integrations/shusheng-qingnang/task-ui.js', import.meta.url)), 'utf8')
  assert.doesNotMatch(marketUi, /localized\(n,'disambiguated'\)/, 'market-ui display() should render pure original component names')
  assert.doesNotMatch(taskUi, /disambiguated_'\+lang/, 'task-ui shortName() should render pure original component names')
})
