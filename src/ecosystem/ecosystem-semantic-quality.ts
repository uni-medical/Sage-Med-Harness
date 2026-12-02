import type { EcosystemEntry } from './ecosystem-entry.js'

interface SourceFact { kind?: string; supports: string[]; content: string }

/** Match explicit implementation status, never incidental planned analyses or TODO examples. */
export function explicitPlannedScope(facts: SourceFact[]): 'workflow' | 'search-method' | undefined {
  let searchMethod = false
  for (const fact of facts) {
    if (fact.kind !== 'documentation' || !fact.supports.includes('description')) continue
    const content = fact.content.replaceAll('\r\n', '\n').replace(/```[^\n]*\n[\s\S]*?```|~~~[^\n]*\n[\s\S]*?~~~/g, '')
    const frontmatter = content.match(/^---\n([\s\S]*?)\n---(?:\n|$)/)?.[1]
    if (frontmatter !== undefined && /^status:\s*["']?(?:planned|not yet implemented)["']?\s*$/im.test(frontmatter)) return 'workflow'
    if (/^#{1,3}\s+(?:implementation\s+)?status\s*\n+\s*(?:\*\*)?(?:planned|not yet implemented)(?:\*\*)?(?=\s|$)/im.test(content)) return 'workflow'
    if (/^#{1,3}\s+how to search\s*\(planned\)\s*$/im.test(content)) searchMethod = true
  }
  return searchMethod ? 'search-method' : undefined
}

export function assertPlannedDescription(entry: EcosystemEntry, facts: SourceFact[]): void {
  if (explicitPlannedScope(facts) !== undefined && !/\bplanned\b|\bnot yet implemented\b/i.test(entry.description)) {
    throw new Error('LLM candidate description must preserve the explicit planned implementation or search-method status from source; do not imply implemented or runtime-verified behavior')
  }
}

// This is a bounded synonym map, not a closed vocabulary of allowed capabilities or formats.
const FORMAT_ALIASES: Record<string, string> = {
  md: 'markdown', txt: 'text', 'plain-text': 'text', plaintext: 'text',
  'comma-separated-values': 'csv', 'tab-separated-values': 'tsv',
  'tab-delimited-text': 'tsv', fa: 'fasta', fna: 'fasta', faa: 'fasta', fq: 'fastq',
  'mm-cif': 'mmcif', 'ann-data': 'anndata',
}
const NON_FORMAT_LABELS = new Set([
  'unspecified', 'unknown', 'computed', 'structured-data', 'structured', 'data', 'any', 'not-specified', 'n/a',
  'report', 'structured-report', 'analysis-report', 'document', 'metadata', 'records', 'structured-records',
  'structured-record', 'table', 'tabular', 'tabular-data', 'vector', 'matrix', 'numeric', 'integer', 'string',
  'boolean', 'list', 'array', 'object', 'plot', 'plots', 'image', 'analysis-results', 'structured-results',
  'query-parameters', 'identifier', 'ranked-table', 'literature-records', 'bibliography', 'metrics',
])
export interface SemanticFormatChange { field: string; before: string; after: string | null; reason: string }

/** Keep semantic types intact; remove only known category labels from optional format. */
export function curateSemanticFormats(input: EcosystemEntry): { entry: EcosystemEntry; changes: SemanticFormatChange[] } {
  const entry = structuredClone(input)
  const changes: SemanticFormatChange[] = []
  for (const [i, capability] of entry.capabilities.entries()) for (const direction of ['inputs', 'outputs'] as const) {
    for (const [j, value] of capability[direction].entries()) {
      const before = value.format
      if (before === undefined) continue
      const alias = Object.hasOwn(FORMAT_ALIASES, before) ? FORMAT_ALIASES[before] : undefined
      if (alias !== undefined) {
        value.format = alias
        changes.push({ field: `capabilities.${i}.${direction}.${j}.format`, before, after: alias, reason: 'unambiguous-format-synonym' })
      } else if (NON_FORMAT_LABELS.has(before)) {
        delete value.format
        changes.push({ field: `capabilities.${i}.${direction}.${j}.format`, before, after: null, reason: 'category-label-is-not-concrete-format' })
      }
    }
  }
  return { entry, changes }
}
