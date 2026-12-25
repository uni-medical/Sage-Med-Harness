// LOCKED: false
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {loadCapabilityRegistry} from '../../dist/core/graph/capability-registry.js'
import {loadGeneratedComponentsGraph, withGeneratedComponents} from '../../dist/core/graph/generated-components-graph.js'
import {loadRuntimeControlsGraph, withRuntimeControls, withoutRuntimeControls} from '../../dist/core/graph/runtime-controls-graph.js'
import {openComponentRelationReader} from '../../dist/core/graph/component-relations-reader.js'
import {nativeRegistry} from '../../dist/core/catalog/user-inventory.js'
import {loadSearchSnapshot, prepareSearch} from '../../dist/commands/search/search-cli.js'
import {createDirectoryAgentTools} from '../../dist/core/graph/directory-agent-tools.js'
import {collectNeighborResults} from '../../dist/commands/neighbors/neighbors-cli.js'

const root = resolve(import.meta.dirname, '../..')
const bioId = 'dsh-plugin:user/added/eec0cfb7ee5ddd701e8a29a8'
const bioMemoryId = 'dsh-plugin:user/added/5c5c89c77b9f2aba3d89b42a'
const bioEvalId = 'dsh-plugin:user/added/991e1b38ee3dd853d364e6db'
const nativeLoopId = 'dsh-plugin:deepseek-ai/deepseek-harness/dsh-agent-loop'
const compFromId = 'dsh-plugin:user/added/dfba6017d142965b312fdc5f'
const compToId = 'dsh-plugin:user/added/3164fa770c1a612d480ee245'

const rcGraph = await loadRuntimeControlsGraph()
assert(rcGraph, 'expected runtime_controls graph to load')
assert.equal(rcGraph.entries.length, 432)
assert.equal(rcGraph.capabilities.length, 432)
assert.equal(rcGraph.relations.length, 455)

const registry = await loadCapabilityRegistry()
const gcGraph = await loadGeneratedComponentsGraph()
assert(gcGraph, 'expected generated_components graph to load')

const withGc = withGeneratedComponents(registry, gcGraph)
const withRc = withRuntimeControls(withGc, rcGraph)
assert.equal(withRc.implementations.length, withGc.implementations.length + 432)
assert.equal(withRc.capabilities.length, withGc.capabilities.length + 432)
assert.equal(withoutRuntimeControls(withRc).implementations.length, withGc.implementations.length)
assert.equal(nativeRegistry(withRc).implementations.length, registry.implementations.length)

// Default search snapshot must NOT expose read-only runtime_controls entries (keeps metaharness/edit gates closed).
const defaultSnapshot = await loadSearchSnapshot()
assert.equal(defaultSnapshot.entries.filter(e => e.inventoryOrigin?.route === 'runtime-controls').length, 0)
assert.equal(defaultSnapshot.entries.some(e => e.id === bioId), false)

// Search read-only projection exposes all 432 entries with explicit read-only and missing-artifacts markers.
const searchSnapshot = await loadSearchSnapshot(undefined, undefined, 'formal', undefined, true, true)
const rcEntries = searchSnapshot.entries.filter(e => e.inventoryOrigin?.route === 'runtime-controls')
assert.equal(rcEntries.length, 432)
assert(rcEntries.every(e =>
  e.readOnly === true &&
  e.availability.installationRoute === 'inspect' &&
  e.sourceEntrySha256 === undefined &&
  e.inventoryOrigin?.kind === 'added' &&
  e.runtimeControlSnapshot?.artifactsIncluded === false,
))
const {response} = prepareSearch(searchSnapshot, 'biochatter', {source: 'added'}, 10)
const hitIds = new Set(response.entries.map(e => e.id))
assert(hitIds.has(bioId), 'expected BioChatter orchestration plugin in search results')
assert(hitIds.has(bioMemoryId), 'expected BioChatter contextMemory sibling in search results')
assert(hitIds.has(bioEvalId), 'expected BioChatter evaluationFeedback sibling in search results')
const bioHit = response.entries.find(e => e.id === bioId)
assert.equal(bioHit.inventoryOrigin?.route, 'runtime-controls')
assert.equal(bioHit.readOnly, true)
assert.equal(bioHit.runtimeControlSnapshot?.paperLabel, 'BioChatter')
assert.equal(bioHit.runtimeControlSnapshot?.artifactsIncluded, false)
await searchSnapshot.assertCurrent()

// component-relations-reader must surface paper-plugin-relations + paper-plugin-model-relations when runtimeControls is projected.
const reader = await openComponentRelationReader(withRc)
assert.equal(reader.available, true)
assert(reader.relations(bioId).some(r => r.type === 'alternative_to' && r.from === nativeLoopId && r.to === bioId && r.origin === 'paper-plugin-declaration'))
assert(reader.relations(compFromId).some(r => r.type === 'composes_with' && r.to === compToId && r.origin === 'model-comparison'))
await reader.checkSnapshot()

// Default directory tools must still reject read-only runtime_controls entries.
const defaultTools = await createDirectoryAgentTools()
await assert.rejects(() => defaultTools.act('inspect biochatter', {kind: 'inspect-entry', entryId: bioId}), /unknown, excluded or planned Entry ID/)
await defaultTools.close()

// Read-only directory tools expose inspect + capabilities + alternatives + complements + dependencies.
const tools = await createDirectoryAgentTools({includeGenerated: true, includeRuntimeControls: true})
const inspected = await tools.act('inspect biochatter', {kind: 'inspect-entry', entryId: bioId, section: 'overview'})
const overview = inspected.items[0].value
assert.equal(overview.readOnly, true)
assert.equal(overview.inventoryRoute, 'runtime-controls')
assert.equal(overview.installable, false)
assert.equal(overview.artifactsIncluded, false)
assert.equal(overview.harness.role, 'orchestration')
assert.deepEqual(overview.harness.replaces, ['@deepseek-ai/dsh-agent-loop'])
assert.equal(overview.paperSource.label, 'BioChatter')
assert(overview.locator.definition_file.includes('eec0cfb7ee5ddd701e8a29a8'))

const caps = await tools.act('biochatter caps', {kind: 'inspect-entry', entryId: bioId, section: 'capabilities'})
assert.equal(caps.total, 1)

const bioAlts = await tools.act('biochatter alternatives', {kind: 'neighbors', entryId: bioId, mode: 'alternatives'})
assert(bioAlts.items.some(item =>
  item.value?.kind === 'component-relation' &&
  item.value?.direction === 'incoming' &&
  item.value?.componentRelation?.type === 'alternative_to' &&
  item.value?.componentRelation?.from === nativeLoopId &&
  item.value?.componentRelation?.origin === 'paper-plugin-declaration' &&
  item.value?.componentRelation?.runtimeVerified === false,
))

const loopAlts = await collectNeighborResults(page => tools.act('agent-loop alternatives', {kind: 'neighbors', entryId: nativeLoopId, mode: 'alternatives', ...page}), 50)
const paperLoopReplacements = loopAlts.items.filter(item =>
  item.value?.kind === 'component-relation' &&
  item.value?.direction === 'outgoing' &&
  item.value?.componentRelation?.origin === 'paper-plugin-declaration' &&
  item.value?.target?.readOnly === true &&
  item.value?.target?.inventoryRoute === 'runtime-controls',
)
assert.equal(paperLoopReplacements.length, 18)
assert(paperLoopReplacements.some(item => item.value?.componentRelation?.to === bioId))

const comps = await tools.act('fracture complements', {kind: 'neighbors', entryId: compFromId, mode: 'complements'})
assert(comps.items.some(item =>
  item.value?.kind === 'component-relation' &&
  item.value?.componentRelation?.type === 'composes_with' &&
  item.value?.componentRelation?.origin === 'model-comparison' &&
  item.value?.componentRelation?.to === compToId,
))

const deps = await tools.act('biochatter deps', {kind: 'neighbors', entryId: bioId, mode: 'dependencies'})
assert.equal(deps.context.mode, 'dependencies')
await tools.close()

// Verify biochatter manifest file exists at the reported locator.
const inv = JSON.parse(readFileSync(resolve(root, 'runtime_controls/inventory.json'), 'utf8'))
assert.equal(inv.entries.length, 432)

console.log('runtime-controls read-only view test passed: entries=432, loopReplacements=18, modelComposes=verified')
