import assert from 'node:assert/strict';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {cliDistFile} from '../cli-dist.js';

/** Load only native parsers/readers, never the independent Meta Harness loop. */
export async function loadEntryProtocol(source) {
  const drafts = await import(pathToFileURL(cliDistFile(source, 'entry-add-draft.js')).href);
  const settings = await import(pathToFileURL(join(source, 'dist', 'metaharness', 'settings.js')).href);
  return {...drafts, parseSettings: settings.parseSettings};
}

/** Classify effects from the validated native draft, including implicit resume effects.
 * Digests and state transitions remain owned by DSH-Med, not duplicated here.
 */
export async function entryEffects(request, {inventory, native}) {
  if (!request.entry) return;
  const entry = request.entry;
  const draft = entry.id ? await native.loadEntryAddDraft(entry.id, join(inventory, 'drafts')) : null;
  if (draft && ['submitting', 'submission-unknown'].includes(draft.status)) return {
    status: 'recovery-required', operationPerformed: false, draftId: entry.id,
    next: 'Production outcome is unknown. Inspect metaharness edit add history ID and reconcile the service receipt before resuming, accepting or revising. No automatic replay was performed.',
    executable: false, runtimeVerified: false,
  };
  if (entry.accept) {
    const digest = draft.status === 'produced' ? native.entryAddAcceptanceDigest(draft) : native.entryAddReviewDigest(draft);
    assert(entry.accept === digest, 'Stale --accept digest; review the current native Entry materials and use its current review.digest');
  }
  const submitted = draft && ['produced', 'production-incomplete'].includes(draft.status);
  const admission = draft?.status === 'produced' && !entry.feedback && (entry.accept || draft.additionApprovedDigest && draft.localInventory?.status === 'added');
  const paper = entry.paper || !!draft?.paper;
  // A feedback revision always calls the configured model, even when the parent
  // originally imported module/tests. A plain submitted resume does not generate.
  const imported = entry.paper ? entry.suppliedImplementation : typeof draft?.paper?.module === 'string';
  const model = paper && !admission && !entry.accept && (!submitted || entry.feedback) &&
    (entry.feedback || !!draft?.feedback?.length || !imported);
  request.entryEffect = admission ? 'admit' : model ? 'generate' : entry.accept && draft?.status === 'awaiting-confirmation' ? 'produce' : 'draft';
  if (admission) {
    const reused = draft.receipt?.reuseEntryIds ?? [];
    const entries = draft.receipt?.entries ?? [];
    const executable = entries.some(row => ['mcp', 'cli', 'dsh-plugin'].includes((row.entry ?? row).type));
    const checks = draft.localInventory?.installationChecks ?? [];
    const alreadyChecked = draft.localInventory?.status === 'added' &&
      checks.every(row => row.check.status === 'passed') && (checks.length > 0 || draft.localInventory.reusedEntryIds?.length > 0);
    if (executable && !reused.length && !alreadyChecked) request.approvalReason = 'Admit the reviewed DSH-Med Entries and run their isolated installation/startup checks, which may download dependencies and execute the imported plugin or its tests. This is component admission, not saving an Agent or validating a medical task. Read the native installationChecks for the actual result.';
    request.research = false;
  } else if (model) {
    request.modelGeneration = true;
    request.research = false;
    request.approvalReason = 'Generate or revise one paper-derived Entry with the separately configured DSH-Med model service. This uses model credentials and may incur cost. No model settings are copied from the current session; component admission and saving an Agent are separate actions.';
  } else if (request.entryEffect === 'produce') {
    request.research = true;
    request.approvalReason = 'Submit exactly the reviewed frozen Entry production materials to the configured research/production service. This may incur cost. The returned Entries require a new component review before admission; it does not save an Agent.';
  } else if (!paper && draft?.apiUrl && (entry.feedback || draft.status === 'research-needed')) {
    // Native resume prefers saved.apiUrl, and feedback inherits parent.apiUrl.
    // An empty API config/environment cannot make those operations offline.
    request.entryEffect = 'research';
    request.research = true;
    request.approvalReason = 'Continue DSH-Med Entry research using the service URL already frozen in this draft. Resume or feedback can issue research/model requests and use its configured credential reference even without research:true. This may incur cost. Use add history ID for a read-only view; no Entry is admitted or Agent saved by this research step.';
  } else if (paper) {
    // Supplying reviewed code/tests captures bytes locally; it is not a paid build.
    request.research = false;
  }
}
