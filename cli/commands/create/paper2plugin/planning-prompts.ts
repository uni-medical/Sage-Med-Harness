// LOCKED: false
import {paperPrompts} from './prompt-text.js'
import {executionScope} from './paper-scope.js'
import {sourceReviewRule} from './plan-review.js'
import {availableRefs, types} from './assess-types.js'
import type {RoutingContext} from './routing.js'
import {section} from './prompt-section.js'

export {section}

export const extractionRules = paperPrompts['1-02']
export const requestedExtractionRules = paperPrompts['1-02-requested']
export const groupingRules = paperPrompts['1-03']
// Reuse and type selection share a single request and one output schema.
export const assessmentRules = [paperPrompts['2-01'], executionScope, paperPrompts['3-01']].join('\n\n')
export const proposalRules = [sourceReviewRule, executionScope, paperPrompts['3-02']].join('\n\n')

export function assessmentPrompt({needs, candidates, bins}: RoutingContext, materials: unknown = [], request: unknown = {}) {
  const references = Object.fromEntries(types.map(type => [type, availableRefs(type,candidates)]))
  // A grouped part is evidence here, never a second row to assess.
  const functions = needs.map(({parts, ...need}) => ({
    ...need, supplementaryEvidence:[...(need.supplementaryEvidence ?? []),
      ...(parts ?? []).slice(1).flatMap(part=>[part.evidence,...(part.supplementaryEvidence ?? [])])]
  }))
  const functionIds = functions.map(n=>n.id)
  const visible = candidates.map(c=>({...c,matches:c.matches.filter(id=>functionIds.includes(id))}))
  return [section('request',request), section('materials',{materials}), section('needs',{functionIds,needs:functions}),
    section('catalog_candidates',{candidates:visible, availableCatalogRefs:references}),
    section('repo_bins',{bins, availableBinRefs:bins.map(b=>b.ref)}), assessmentRules,
    '只为以下 ' + functionIds.length + ' 个功能各填一行，按顺序原样复制 functionId ' + JSON.stringify(functionIds)].join('\n\n')
}
