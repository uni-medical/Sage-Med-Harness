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
    next: 'Inspect create history ID and reconcile the service receipt before resuming, building or revising this draft.',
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
  const model = entry.searchModel || paper && !admission && !entry.accept && (!submitted || entry.feedback) &&
    (entry.feedback || !!draft?.feedback?.length || !imported);
  request.entryEffect = admission ? 'admit' : model ? 'generate' : entry.accept && draft?.status === 'awaiting-confirmation' ? 'produce' : 'draft';
  if (admission) {
    const reused = draft.receipt?.reuseEntryIds ?? [];
    const entries = draft.receipt?.entries ?? [];
    const executable = entries.some(row => ['mcp', 'cli', 'dsh-plugin'].includes((row.entry ?? row).type));
    const checks = draft.localInventory?.installationChecks ?? [];
    const alreadyChecked = draft.localInventory?.status === 'added' &&
      checks.every(row => row.check.status === 'passed') && (checks.length > 0 || draft.localInventory.reusedEntryIds?.length > 0);
    if (entry.repair) {
      request.modelGeneration = true;
      request.approvalReason = 'Admit the reviewed Entries, execute their independent checks and use the configured model to repair failing paper Plugins within the requested round limit.';
    } else if (entry.independentChecks || executable && !reused.length && !alreadyChecked) {
      request.approvalReason = 'Admit the reviewed Entries and run their isolated DSH installation and verification, which can execute their code and tests.';
    }
    request.research = false;
  } else if (model) {
    request.modelGeneration = true;
    request.research = false;
    request.approvalReason = (entry.externalPapers ? 'Fetch open literature or public HTTPS sources and generate' : 'Generate or revise') + ' paper-derived Entries with the configured DSH-Med model service. This can incur cost.';
  } else if (request.entryEffect === 'produce') {
    request.research = true;
    request.approvalReason = 'Submit exactly the reviewed frozen Entry production materials to the configured research/production service. This may incur cost. The returned Entries require a new component review before admission; it does not save an Agent.';
  } else if (!paper && draft?.apiUrl && (entry.feedback || draft.status === 'research-needed')) {
    // Native resume prefers saved.apiUrl, and feedback inherits parent.apiUrl.
    // An empty API config/environment cannot make those operations offline.
    request.entryEffect = 'research';
    request.research = true;
    request.approvalReason = 'Continue research using the service frozen in the draft. Resume or feedback can use its configured credential reference and incur cost. Use create history ID for a read-only view.';
  } else if (paper) {
    // Supplying reviewed code/tests captures bytes locally; it is not a paid build.
    request.research = false;
    if (entry.externalPapers) request.approvalReason = 'Fetch the specified open literature or public HTTPS sources to pair with supplied local implementation files.';
  }
}
