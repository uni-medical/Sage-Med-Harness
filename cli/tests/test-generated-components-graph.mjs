// LOCKED: false
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {loadCapabilityRegistry} from '../../dist/core/graph/capability-registry.js'
import {parseGeneratedComponentsGraph, withGeneratedComponents, withoutGeneratedComponents} from '../../dist/core/graph/generated-components-graph.js'
import {openComponentRelationReader} from '../../dist/core/graph/component-relations-reader.js'
import {nativeRegistry} from '../../dist/core/catalog/user-inventory.js'
import {loadSearchSnapshot, prepareSearch} from '../../dist/commands/search/search-cli.js'
import {createDirectoryAgentTools} from '../../dist/core/graph/directory-agent-tools.js'
import {decodeAtlas} from '../../integrations/shusheng-qingnang/lib/atlas.js'

const root = resolve(import.meta.dirname, '../..')
const raw = JSON.parse(readFileSync(resolve(root, 'generated_components/relations.json'), 'utf8'))
const graph = parseGeneratedComponentsGraph(raw)

assert.equal(graph.entries.length, 1453)
assert.equal(graph.capabilities.length, 1753)
assert.equal(graph.relations.length, 1956)
assert.equal(graph.counts.provides, 1753)
assert.equal(graph.counts.requires, 129)
assert.equal(graph.counts.composesWith, 73)
assert.equal(graph.counts.alternativeTo, 1)
assert.equal(graph.counts.officialTargetEdges, 99)
assert.equal(graph.counts.generatedTargetEdges, 103)

assert.throws(() => parseGeneratedComponentsGraph({...raw, digest: '0'.repeat(64)}), /digest mismatch/)

const registry = await loadCapabilityRegistry()
const reader = await openComponentRelationReader(registry)
assert.equal(reader.available, true)

const officialTargetEdge = graph.relations.find(r => r.generatedEvidence.targetScope === 'official-catalog')
assert(officialTargetEdge, 'expected at least one edge targeting an official catalog entry')
const officialViews = reader.relations(officialTargetEdge.to)
assert(officialViews.some(r => r.id === officialTargetEdge.id && r.evidenceNamespace === 'generated-components' && r.evidenceStatus === 'generated-source-declaration'))

const generatedTargetEdge = graph.relations.find(r => r.generatedEvidence.targetScope === 'generated-components')
assert(generatedTargetEdge, 'expected at least one edge targeting a generated component')
assert(reader.relations(generatedTargetEdge.from).some(r => r.id === generatedTargetEdge.id && r.evidenceNamespace === 'generated-components'))

const replacementEdge = graph.relations.find(r => r.type === 'alternative_to')
assert(replacementEdge, 'expected native replacement edge')
assert(reader.relations(replacementEdge.from).some(r => r.id === replacementEdge.id && r.evidenceNamespace === 'generated-components'))

await reader.checkSnapshot()

const atlasRaw = JSON.parse(readFileSync(resolve(root, 'graph/atlas/atlas.json'), 'utf8'))
const atlas = decodeAtlas(atlasRaw)
assert.equal(atlas.meta.counts.catalogEntries, 9909)
assert.equal(atlas.meta.counts.generatedEntries, 1453)
assert.equal(atlas.meta.counts.totalEntries, 11363)
assert.equal(atlas.meta.counts.capabilities, 13233)
assert.equal(atlas.nodes.length, 24596)
assert.equal(atlas.edges.length, 2675)
assert.deepEqual(atlas.meta.counts.relationsByType, {requires: 656, composes_with: 1551, alternative_to: 468})

const searchIndex = JSON.parse(readFileSync(resolve(root, 'dist/indexes/search-index.json'), 'utf8'))
assert.equal(searchIndex.entries.length, 11369)
assert.equal(searchIndex.entries.filter(e => e.metadata?.generatedComponent === 'true').length, 1453)

const projected = withGeneratedComponents(registry, graph)
assert.equal(projected.implementations.length, registry.implementations.length + 1453)
assert.equal(projected.capabilities.length, registry.capabilities.length + 1753)
assert.equal(withoutGeneratedComponents(projected).implementations.length, registry.implementations.length)
assert.equal(nativeRegistry(projected).implementations.length, registry.implementations.length)

const defaultSnapshot = await loadSearchSnapshot()
assert.equal(defaultSnapshot.entries.filter(e => e.inventoryOrigin?.route === 'generated-components').length, 0)

const searchSnapshot = await loadSearchSnapshot(undefined, undefined, 'formal', undefined, true)
const generatedEntries = searchSnapshot.entries.filter(e => e.inventoryOrigin?.route === 'generated-components')
assert.equal(generatedEntries.length, 1453)
assert(generatedEntries.every(e => e.readOnly === true && e.availability.installationRoute === 'inspect' && e.sourceEntrySha256 === undefined && e.inventoryOrigin?.kind === 'added'))
const {response} = prepareSearch(searchSnapshot, 'process-adherence-score', {source: 'added'}, 10)
assert(response.entries.some(e => e.id === 'skill:user/added/058b27a7b17f8df40dd5545a' && e.inventoryOrigin?.route === 'generated-components' && e.readOnly === true))
await searchSnapshot.assertCurrent()

const defaultTools = await createDirectoryAgentTools()
await assert.rejects(() => defaultTools.act('inspect generated', {kind: 'inspect-entry', entryId: 'skill:user/added/058b27a7b17f8df40dd5545a'}), /unknown, excluded or planned Entry ID/)
await defaultTools.close()

const generatedTools = await createDirectoryAgentTools({includeGenerated: true})
const inspected = await generatedTools.act('inspect generated', {kind: 'inspect-entry', entryId: 'skill:user/added/058b27a7b17f8df40dd5545a', section: 'overview'})
assert.equal(inspected.items[0].value.readOnly, true)
assert.equal(inspected.items[0].value.inventoryRoute, 'generated-components')
const deps = await generatedTools.act('generated deps', {kind: 'neighbors', entryId: 'skill:user/added/75cce52cbc7f27770e8aa62c', mode: 'dependencies'})
assert(deps.items.some(item => item.value?.componentRelation?.evidenceNamespace === 'generated-components' && item.value?.target?.readOnly === true))
await generatedTools.close()

console.log('generated-components graph + atlas + search-index + search-cli + neighbors/inspect test passed:', graph.counts)
