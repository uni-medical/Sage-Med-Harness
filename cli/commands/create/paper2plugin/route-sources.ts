// LOCKED: false
import assert from 'node:assert/strict'
import {missingResources, readRequiredResources, resourceFields, withServiceRefs, type RequiredResource} from '../../../core/catalog/required-resources.js'
import {loadUserInventoryContents} from '../../../core/catalog/user-inventory.js'
import {loadCatalog} from '../../../core/catalog/catalog.js'
import {catalogLocatorKey, reviewedMcpAlias} from '../../../core/catalog/catalog-locator.js'
import {loadCliEntryIndex} from '../../../core/catalog/cli-inventory.js'
import {snapshotDigest} from '../../../core/shared/snapshot-digest.js'
import {loadSearchSnapshot, prepareSnapshotSearch} from '../../search/search-cli.js'
import {publicMcpName} from '../../metaharness/participation.js'
import {extractCandidateGitHubRepos, type PaperInput} from '../entry-add-paper.js'
import {manifestPaths} from './repo-manifests.js'
import {probeCommands} from './python-entries.js'
import {defaultPythonSnapshotBytes} from './python-discovery.js'
import {probeGitHubRepoReadOnly} from './literature.js'
import {mechanismMaterials} from './case-source.js'
import type {Candidate, Need, Bin} from './routing.js'

export async function freezeLinked(input: PaperInput,query='',objectives='') {
  if (input.linkedProbes || input.offline || process.env.DSH_MED_OFFLINE === '1') return
  input.linkedProbes = []
  const known = new Set(input.materials.map(m => m.repoProbe?.repository.toLowerCase()))
  const links=extractCandidateGitHubRepos(input.materials).slice(0,6).filter(link=>!known.has(link.url.toLowerCase()))
  for (const [i,link] of links.entries()) {
    const available=Math.max(0,12*1024*1024-Buffer.byteLength(JSON.stringify(input)))
    const snapshotBytes=Math.min(defaultPythonSnapshotBytes,Math.floor(available/(links.length-i)))
    input.linkedProbes.push(await probeGitHubRepoReadOnly(link.owner,link.repo,undefined,undefined,{query,objectives,auto:true,snapshotBytes}))
  }
}
export function routeSources(input: PaperInput, candidates: Candidate[] = []) {
  const sources = new Map<string, string>(), bins: Bin[] = []
  const materials=input.targetType==='auto'?mechanismMaterials(input.materials,input.ruleSupplement):input.materials
  materials.forEach((m, i) => {if (!m.referenceOnly) sources.set('paper:' + (i + 1), m.text)})
  const probes = [...new Map([...input.materials.flatMap(m => m.repoProbe && !m.referenceOnly ? [m.repoProbe] : []), ...input.linkedProbes ?? []]
    .map(p => [[p.repository.toLowerCase(),p.revision,p.subdirectory].join('#'), p])).values()]
  let binIndex = 0
  probes.forEach((p, probeIndex) => {
    const sourceRef = 'repo:' + (probeIndex + 1)
    const complete = manifestPaths.every(path => p.reads[path] && !['too-large', 'unavailable'].includes(p.reads[path]!))
    sources.set(sourceRef, [p.repository, p.revision, p.subdirectory, p.readme, ...Object.entries({...p.manifests,...p.samples}).flat(),
      ...(p.pythonScanIssue ? [p.pythonScanIssue] : []), ...(!complete ? ['Incomplete manifest scan'] : [])].join('\n'))
    const inputs=new Map(p.pythonIndex?.entries.filter(e=>e.frozen && e.inputCalls).map(e=>[e.command,e.inputCalls]))
    if (p.revision && complete) for (const command of probeCommands(p)) {
      const ref = 'bin:' + (++binIndex)
      const inputCalls=command.python && inputs.get(command.bin)
      if (command.paths.some(path => p.samples[path]?.trim())) bins.push({ref, sourceRef, probeIndex, command,
        ...(inputCalls?{inputCalls}:{})})
    }
  })
  for (const c of candidates) sources.set(c.ref, [c.name, c.description, JSON.stringify(c.tasks), c.entryId, c.bin, c.tool].join('\n'))
  return {probes, sources, bins}
}

// Grouped operations can exceed an individual field's length. Bound only the
// search projection. The original requirements and citations stay unchanged.
export function searchText(text:string) {
  const clean=text.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g,' ').trim()
  const result=clean.slice(0,1200).trimEnd()
  return /[\uD800-\uDBFF]$/.test(result) ? result.slice(0,-1).trimEnd() : result
}

/** Capture only identity, capability and interface facts. No installation or provider invocation. */
export async function routeCatalog() {
  const [snapshot, providers] = await Promise.all([loadSearchSnapshot(), loadCatalog()])
  const mapped = new Map(providers.filter(p => p.type === 'mcp' && p.verification.runtimeToolAliases)
    .flatMap(p => [p.id, p.install.specifier].map(s => [catalogLocatorKey(s), p] as const)))
  const entries = new Map(snapshot.entries.filter(e => e.searchable && e.trust === 'formal' && !e.planned).map(e => [e.id, e]))
  const index = new Map((await loadCliEntryIndex()).entries.map(e => [e.id, e]))
  const implementations = new Map(snapshot.registry?.implementations.map(i => [i.id, i]))
  const userResources = new Map<string, RequiredResource[]>()
  if (snapshot.registry?.implementations.some(i => i.userEntry)) {
    for (const row of (await loadUserInventoryContents()).entries) {
      if (row.version === implementations.get(row.id)?.userEntry?.version && row.raw.requiredResources)
        userResources.set(row.id, readRequiredResources(row.raw.requiredResources))
    }
  }
  function read(entryId: string, ref: string, matches: string[]): Candidate | undefined {
    const e = entries.get(entryId), impl = implementations.get(entryId), catalog = index.get(entryId)
    if (!e || !impl || !catalog || e.availability.serviceAvailable === false || impl.source.revision !== catalog.source.revision ||
        impl.componentId !== catalog.componentId || e.type !== catalog.type || catalog.trust !== 'formal') return
    // A built-in bundle is already part of the running host. It has no
    // standalone install route and cannot satisfy an Entry installation check.
    if (catalog.install?.source?.startsWith('dsh-native:')) return
    const server = catalog.install?.serverName, name = catalog.sourceName
    const provider = e.type === 'mcp' && catalog.install && mapped.get(catalogLocatorKey(catalog.install.source))
    if (provider && (provider.source.revision !== catalog.source.revision || provider.install.serverName !== server ||
        catalogLocatorKey(provider.source.repository) !== catalogLocatorKey(catalog.source.repository))) return
    const alias = provider && name ? reviewedMcpAlias(provider, name) : undefined
    const verified = catalog.install?.verifiedArtifact?.toolName
    if (alias && verified && alias !== verified) return
    const tool = e.type === 'mcp' && server && name ? publicMcpName(server, alias ?? verified ?? name) : undefined
    const bin = e.type === 'cli' && impl.selection && /^[\w][\w.-]{0,127}$/.test(impl.selection) ? impl.selection : undefined
    const version = impl.userEntry?.version ?? impl.source.revision
    return {entryId, ref, type: e.type, name: e.name, description: e.description.slice(0, 1600), componentId: impl.componentId,
      repository: impl.source.repository, version, role: e.harness?.role ?? null, ...(tool ? {tool} : {}), ...(bin ? {bin} : {}),
      digest: snapshotDigest({entry: e, version, componentId: impl.componentId, install: catalog.install ?? null, selection: impl.selection, name: name ?? null}),
      ...resourceFields(userResources.get(entryId)), envRefs: e.requiredEnvRefs ?? [], tasks: e.capabilities.slice(0, 4).map(({task, inputs, outputs}) => ({task, inputs, outputs})), matches}
  }
  function search(query: string, needs: Need[], input: PaperInput) {
    const searchSnapshot = prepareSnapshotSearch(snapshot)
    const matches = new Map<string, Set<string>>()
    const append = (id: string, need: string) => {
      if (!entries.has(id)) return
      if (!matches.has(id)) matches.set(id, new Set())
      matches.get(id)!.add(need)
    }
    const {probes} = routeSources(input)
    for (const n of needs) {
      const literal = [query, n.operation, ...n.constraints].join(' ')
      for (const [id, entry] of entries) {
        const impl = implementations.get(id)
        if (literal.includes(id) || entry.name === n.operation || impl && probes.some(p =>
          p.repository.toLowerCase() === impl.source.repository.toLowerCase() && impl.source.revision === p.revision &&
          entry.type === 'cli' && impl.selection && p.bins.includes(impl.selection))) append(id, n.id)
      }
      const text = searchText([n.operation,n.input,n.output,...n.constraints].join(' '))
      if (text.length < 2) continue
      const results = searchSnapshot(text).record.candidates
      for (const row of results.slice(0, 6)) append(row.entryId, n.id)
      const operation = searchText(n.operation)
      if (results.length > 6 && operation !== text && operation.length >= 2) {
        for (const row of searchSnapshot(operation).record.candidates.slice(0, 4)) append(row.entryId, n.id)
      }
    }
    const candidates: Candidate[] = []
    for (const [id, ids] of matches) {
      const candidate = read(id, 'catalog:' + (candidates.length + 1), [...ids])
      if (candidate) candidates.push(candidate)
    }
    return candidates
  }
  return {read, search, snapshotId: snapshot.snapshotId, assertCurrent: snapshot.assertCurrent}
}
export function catalogResources(candidate: Candidate) {
  return withServiceRefs(candidate.requiredResources, candidate.envRefs)
}

export function checkReuseIdentity(current: Candidate | undefined, expected: Candidate) {
  assert(current && current.entryId === expected.entryId && current.version === expected.version && current.digest === expected.digest &&
    current.type === expected.type && current.tool === expected.tool && current.bin === expected.bin, '复用条目已变更或不再可用 ' + expected.entryId)
  const resources = catalogResources(current)
  assert.deepEqual(resources, catalogResources(expected), '复用所需配置已变更 ' + expected.entryId)
  return resources
}

// A targeted revision can update the host-facing tool name of its
// selected MCP. Existing drafts and every other catalog choice stay frozen.
export function revisionCandidates(candidates: Candidate[], selectedRef: string | null | undefined,
  read: (entryId: string, ref: string, matches: string[]) => Candidate | undefined) {
  return candidates.map(candidate => {
    if (candidate.ref !== selectedRef || candidate.type !== 'mcp') return candidate
    const current = read(candidate.entryId, candidate.ref, candidate.matches)
    if (!current?.tool || current.tool === candidate.tool) return candidate
    const revised = {...candidate, tool: current.tool}
    checkReuseIdentity(current, revised)
    return revised
  })
}

export function checkReuse(current: Candidate | undefined, expected: Candidate) {
  const missing = missingResources(checkReuseIdentity(current, expected))
  assert(!missing.length, '缺少配置 ' + missing.join(', '))
}
