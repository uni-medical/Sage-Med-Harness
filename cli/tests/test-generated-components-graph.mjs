// LOCKED: false
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {loadCapabilityRegistry} from '../../dist/core/graph/capability-registry.js'
import {parseGeneratedComponentsGraph} from '../../dist/core/graph/generated-components-graph.js'
import {openComponentRelationReader} from '../../dist/core/graph/component-relations-reader.js'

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
console.log('generated-components graph test passed:', graph.counts)
