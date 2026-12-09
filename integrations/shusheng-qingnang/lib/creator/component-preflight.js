import {matchesLocalAactMarketPlan} from './aact-local.js'
import {matchesFirecrawlMarketPlan} from './firecrawl.js'
import {matchesScholarlyMarketPlan} from './scholarly-mcp.js'
import {matchesDeepResearchMarketPlan} from './deep-research-mcp.js'
import {isOmicverseRegistryPlan} from './omicverse-mcp.js'
import {isReviewedFhirDslPlan,matchesFhirDslMarketPlan} from './fhir-dsl.js'
import {reviewedLongevityMetadataQuery} from './longevity-mcp-queries.js'
import {matchesPathwayCommonsMarketPlan} from './tooluniverse-pathway-commons.js'
import {matchesToolUniverseDataMarketPlan} from './tooluniverse-local-data.js'

/** Validate the selected Entry on the receipt from the native CLI. */
export function matchesComponentEntry(data, entryId) {
  const {entry, plan} = data ?? {}
  return entry?.id === entryId && plan?.type === entryId.split(':', 1)[0] &&
    (entry.installSource === undefined || entry.installSource === plan.requestedSource) &&
    (entry.catalogMcpTool === undefined || matchesMcpTool(plan, entry.catalogMcpTool)) &&
    (plan.type !== 'skill' || matchesSkillPath(plan.requestedSource, plan))
}

const repository = value => String(value ?? '').replace(/^https?:\/\/github\.com\/|^github:/i, '')
  .replace(/\/$|\.git$/gi, '').toLowerCase()

function matchesSkillPath(target, plan) {
  const path = /^github:.+?[?&]path=([^&#]+)/i.exec(target)?.[1]
  if (path === undefined) return true
  try {return plan.details?.subpath === decodeURIComponent(path)} catch {return false}
}

function matchesMcpTool(plan, tool) {
  const details = plan.details
  if (details?.catalogMcpTool !== tool || (details.selectedTool ?? tool) !== tool) return false
  const expected = details.expectedTool ?? tool
  if (expected === tool) return true
  if (plan.verification !== 'catalog-reviewed' || plan.requiresAllowUnreviewed || typeof expected !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(expected)) return false
  const alias = details.catalogMcpToolAlias
  return (alias?.sourceName === tool && alias.protocolName === expected) ||
    (details.selectionAdapter === 'tooluniverse-structured-config-v1' && details.selectedTool === tool)
}

function matchesGitTarget(target, plan) {
  const pinned = /^github:([^?#]+)(?:\?([^#]+))?#([a-f0-9]{40})$/i
  const expected = pinned.exec(target), resolved = pinned.exec(plan.resolvedSource ?? '')
  if (!expected || !resolved || repository(expected[1]) !== repository(resolved[1]) ||
      expected[3].toLowerCase() !== resolved[3].toLowerCase() || expected[3].toLowerCase() !== plan.revision?.toLowerCase()) return false
  const selection = new URLSearchParams(expected[2])
  const actual = new URLSearchParams(resolved[2])
  // Native Git plans may carry selectors in details instead of resolvedSource.
  const details = plan.details ?? {}
  return [...selection].every(([key,value]) => {
    const effective = key === 'path' ? details.subpath ?? actual.get(key) : key === 'bin' ? details.bin ?? actual.get(key) : actual.get(key)
    return effective === value && (!actual.has(key) || actual.get(key) === value)
  })
}

export function matchesMarketPlan(data, entry) {
  if (!matchesComponentEntry(data, entry.id)) return false
  const {entry: selected, plan} = data
  const {source} = selected
  if (source && (entry.repo && repository(entry.repo) !== repository(source.repository) ||
    entry.revision && String(entry.revision).toLowerCase() !== String(source.revision).toLowerCase())) return false

  const target = entry.install?.specifier
  if (typeof target !== 'string') return false
  const metadataQuery = reviewedLongevityMetadataQuery(plan)
  const matchesMetadata = metadataQuery !== undefined && metadataQuery.id === entry.id
    && metadataQuery.target === target && metadataQuery.tool === entry.name
  const matchesTarget = /^github:.*#[a-f0-9]{40}$/i.test(target) ? matchesGitTarget(target, plan) : target === plan.resolvedSource
  if (!matchesTarget && !matchesMetadata && !matchesLocalAactMarketPlan(plan, selected.installSource, target)
    && !matchesFirecrawlMarketPlan(plan, selected.installSource, target)
    && !matchesPathwayCommonsMarketPlan(plan, selected.installSource, target, entry.name)
    && !matchesToolUniverseDataMarketPlan(plan, selected.installSource, target, entry.name)
    && !matchesFhirDslMarketPlan(plan, selected.installSource, target, entry.name)
    && !matchesDeepResearchMarketPlan(plan, selected.installSource, target)
    && !matchesScholarlyMarketPlan(plan, selected.installSource, target)) return false
  if (entry.type === 'mcp' && (/^[A-Za-z0-9_-]{1,80}$/.test(entry.name ?? '') || isOmicverseRegistryPlan(plan) || isReviewedFhirDslPlan(plan))) {
    if (!matchesMcpTool(plan, entry.name)) return false
  }
  return entry.type !== 'skill' || matchesSkillPath(target, plan)
}
