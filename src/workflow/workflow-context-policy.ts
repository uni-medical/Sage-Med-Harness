import type { DelegationRequest } from './workflow-delegation.js'
import type { WorkflowAssessmentSummary } from './workflow-assessment.js'

/** Explicit model-facing representation policy; never changes the task or acceptance rules. */
export interface WorkflowActorContextPolicy {
  schemaVersion: 1
  kind: 'dsh-workflow-actor-context-policy'
  submissionSchema: 'compact-fields-v1'
  feedbackNavigation?: 'workset-v1'
  reader?: 'sectioned-v1'
}

/** New CLI calls opt into this stable representation; omitted SDK policy remains legacy. */
export const defaultWorkflowActorContextPolicy: Readonly<WorkflowActorContextPolicy> = Object.freeze({ schemaVersion: 1, kind: 'dsh-workflow-actor-context-policy', submissionSchema: 'compact-fields-v1', feedbackNavigation: 'workset-v1', reader: 'sectioned-v1' })

export function validateWorkflowActorContextPolicy(value: unknown): WorkflowActorContextPolicy | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['schemaVersion', 'kind', 'submissionSchema', 'feedbackNavigation', 'reader'].includes(key))) throw Error('invalid workflow actor context policy')
  const policy = value as Record<string, unknown>
  if (policy.schemaVersion !== 1 || policy.kind !== 'dsh-workflow-actor-context-policy' || policy.submissionSchema !== 'compact-fields-v1' || policy.feedbackNavigation !== undefined && policy.feedbackNavigation !== 'workset-v1' || policy.reader !== undefined && policy.reader !== 'sectioned-v1') throw Error('unsupported workflow actor context policy')
  return { schemaVersion: 1, kind: 'dsh-workflow-actor-context-policy', submissionSchema: 'compact-fields-v1', ...(policy.feedbackNavigation === 'workset-v1' ? { feedbackNavigation: 'workset-v1' } : {}), ...(policy.reader === 'sectioned-v1' ? { reader: 'sectioned-v1' } : {}) }
}

/** Only repeated field-name lists are omitted. Scientific diagnoses and future keys survive. */
export function workflowAssessmentNavigation(feedback: WorkflowAssessmentSummary, reader?: 'sectioned-v1'): Omit<WorkflowAssessmentSummary, 'assessedFields' | 'preservableFields'> & { assessedFieldCount: number; preservableFieldCount: number; completeFeedbackVia: string } {
  const { assessedFields, preservableFields, ...diagnostics } = feedback
  return { ...diagnostics, assessedFieldCount: assessedFields.length, preservableFieldCount: preservableFields.length, completeFeedbackVia: reader === 'sectioned-v1' ? 'workflow_read_context section=assessment returns the complete assessmentFeedback or explicit byte-bounded collection pages, including exact assessedFields and preservableFields. Prior verdicts are bound assessor claims, not source facts.' : 'workflow_read_context returns the complete assessmentFeedback, including exact assessedFields and preservableFields. Prior verdicts are bound assessor claims, not source facts.' }
}

/** Never hide feedback lists when the effective scope cannot retrieve their complete form. */
export function workflowFeedbackNavigationAvailable(request: Pick<DelegationRequest, 'actorContextPolicy' | 'context' | 'submission' | 'continuation' | 'executionToolNames'>): boolean {
  return request.actorContextPolicy?.feedbackNavigation === 'workset-v1' && request.submission === 'structured' && !!request.context && (request.continuation?.mode === 'output-only' || !request.executionToolNames || request.executionToolNames.includes('workflow_read_context'))
}

/** Navigation only: keep the full request arrays sealed and read them through context tools. */
export function workflowContinuationNavigation(continuation: NonNullable<DelegationRequest['continuation']>) {
  const retainedIds = new Set(continuation.retainedClaims.flatMap(claim => Object.values(claim.fields).flatMap(field => field.evidenceIds)))
  // New/unreferenced material first, not an assertion of relevance or scientific support.
  const artifacts = [...continuation.artifacts.filter(artifact => !retainedIds.has(artifact.id)).reverse(), ...continuation.artifacts.filter(artifact => retainedIds.has(artifact.id))]
  return {
    mode: continuation.mode,
    remainingRounds: continuation.remainingRounds,
    missingFields: continuation.missingFields,
    missingFieldCount: continuation.missingFields.length,
    retainedFieldCount: continuation.retainedClaims.reduce((total, claim) => total + Object.keys(claim.fields).length, 0),
    retainedCapabilityCount: continuation.retainedClaims.length,
    artifactCount: artifacts.length,
    artifactPreview: artifacts.slice(0, 12).map(({ id, source, toolName }) => ({ id, source, toolName })),
    artifactPreviewOmitted: Math.max(0, artifacts.length - 12),
    previewOrdering: 'Observations not referenced by retained claims first, newest registry entries first; navigation only, not a relevance judgment.',
    completeIndexVia: 'workflow_read_context pages all recorded fields/artifacts and gives prior field values. Retained fields are automatically merged unchanged; use reviseFields and read their evidence if a diagnosis/dependency calls for a correction.',
  }
}
