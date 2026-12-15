<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Meta Harness Reproducible Examples

This directory provides a synthetic EHR cohort-audit task, a context-mechanism example, and scripts for batch paper plugin generation and component repair. All data are synthetic and do not correspond to real patients. The task emphasizes time windows, duplicate records, missing values, and denominator definitions so results can be verified independently.

For installation from scratch and the complete workflow, see the [step-by-step Meta Harness guide](../../metaharness.md).

| File | Purpose |
| --- | --- |
| `cohort/data.json` | Synthetic input; both arms consume the exact same bytes |
| `cohort/task.md` | Shared computation rules and output contract for both arms |
| `cohort/plugin-spec.md` | Implementation spec filling a capability gap from a paper method (no answers) |
| `cohort/conformance.test.mjs` | Independently written dirty-value, deduplication, missing-value, and time-boundary checks |
| `cohort/independent.mjs` | Host-behavior and full agent-turn tool check reusing admission checks |
| `cohort/reference.mjs` | Independent nine-field scorer that never calls the generated plugin |
| `context/` | Method note, independent admission checks, Harness review patch, and synthetic task for a context mechanism |
| `import-ecosystem.mjs` | Imports the pinned context and cohort examples and runs three-layer admission without calling a generation model |
| `mechanism.patch.json` | Example patch modifying orchestration and context prompts |
| `benchmark.mjs` | Paired native vs. enhanced DSH comparison with identical model, data, budget, and independent scoring |
| `paper-batch.mjs`, `paper-batch-report.mjs` | Batch paper PDF component generation and verification summary |
| `paper2plugin-repair-demo.mjs` | Live-model demo repairing two admission failures and checking Formal search and named-Profile installation |
| `repair-plugin.mjs` | Uses a real DSH agent with `med_cli` to repair components that failed checks |
| `major-medical/` | Batch execution and scoring scripts for public medical tasks; see its [README](major-medical/README.md) |

```mermaid
flowchart LR
  D["Synthetic data and task"] --> N["Native DSH"]
  D --> E["CLI-assembled DSH"]
  P["Paper and capability spec"] --> G["Generate and test Plugin"]
  G --> E
  N --> V["Independent result check"]
  E --> V
```

## Native vs. Enhanced DSH Comparison

After finishing model setup, plugin generation, and independent verification from the guide, run from the repository root. The output directory and Harness ID must not already exist.

```bash
cd "$MED_REPO"
export DSH_PERMISSION_MODE=danger-full-access
node docs/examples/metaharness/benchmark.mjs \
  --out runs/my-cohort-pair \
  --id my-cohort-pair \
  --entry "$MED_ENTRY_ID"
```

This command launches two live model sessions and consumes tokens. Both arms use the exact same model, data, user prompt, output budget, and permissions, saving answers, per-field scores, and usage. The enhanced arm adds dedicated tools and analysis prompts, so the comparison evaluates the complete Harness. If a tool fails yet the final answer is right, feedback records a partial outcome; do not judge a plugin solely by final answer accuracy.

`context/` demonstrates generating a mechanism from a method note, verifying and admitting it in a real DSH Profile, and executing a task: [full walkthrough](../../../README.md#create-new-components).

## Batch PDF Generation & Verification

`paper-batch.mjs` calls `create draft` and `create build` per paper. The input is a download manifest containing `items[].number/name/artifact`, where `artifact` must specify the PDF path, SHA-256, and page count. Model and API-key environment variables reuse the `metaharness setup` configuration.

```bash
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage generate --jobs 3
node docs/examples/metaharness/paper-batch-report.mjs --out runs/paper-batch

# After reviewing summary.json, write accepted drafts to approved.json:
# [{"number":1,"draftId":"a-...","digest":"current review.digest"}]
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage validate \
  --approved runs/paper-batch/approved.json --jobs 1
node docs/examples/metaharness/paper-batch-report.mjs --out runs/paper-batch
```

Finished records are skipped by default; pass `--retry-failed yes` after fixing the root cause. The validation stage writes serially to the shared inventory. Only plugins that pass real DSH loading and tests become Formal; failures remain Candidate, and reports never equate "registered" with "usable".

After adoption, run `sagemed-cli metaharness check --scope entry --id ID --checks FILE` to attach independent checks. The check module must export `runtimeCheck(ctx, assert, {entryId, role})` and `integrationCheck(ctx, assert, {entryId, role, runTask})` to verify both real host behavior and the component's effect inside a full agent turn.

## create Auto-Repair Demo

Build the repository, configure DSH and the model via `metaharness setup`, export the configured secret environment variable, and run. You can also supply an alternate MetaHarness settings file with `--settings FILE` (containing only secret env var names).

```bash
node docs/examples/metaharness/paper2plugin-repair-demo.mjs --out runs/paper2plugin-repair-demo
```

The demo intentionally triggers a plugin self-test failure and an independent integration failure. Both cases choose `accept-with-repair` from `create review`, attach the independent check path, and invoke `create build`. It checks the default limit of ten rechecks, check-file digest, real agent-turn replay, returned Formal ID after repair, and receipt for installing into a named DSH Profile. Repair uses the configured model API, while independent integration runs a real DSH turn with deterministic model responses.

Each run uses an isolated inventory and Profile. `run-*/summary.json` under the output directory summarizes the failure stage, repair rounds, model usage, and Formal Entry ID, while per-step JSON files preserve raw receipts. Exits `0` when both cases pass and `2` on failure.

## Component Repair

`repair-plugin.mjs` launches a real DSH host agent with persistent `med_cli` to read pinned source code and failure evidence, fix the implementation in a working copy, import it via `create draft`, and verify it with `create build --checks`. The runner only prepares context, executes the session, and verifies receipts.

Locate pinned source with `sagemed-cli inspect ID --section configuration` and capture the failure report with `sagemed-cli metaharness check --scope entry --id ID`, then prepare a job file:

```json
{
  "entryId": "dsh-plugin:user/added/ACTUAL_ID",
  "workspace": "/your-cli-repo/data/user-inventory/workspaces/this-repair",
  "paper": "/your-paper-dir/source.pdf",
  "failure": "/your-cli-repo/data/user-inventory/checks/identity/check-id/result.json"
}
```

```bash
node docs/examples/metaharness/repair-plugin.mjs --job repair-job.json --out runs/repair-attempt-1
node docs/examples/metaharness/repair-plugin.mjs --jobs jobs.json --out runs/repair-batch-1 --concurrency 2
```

An optional `checks` field points to an existing independent host check; if omitted, a separate DSH session authors the check first and freezes it for the repair session. Each output directory runs once — retries require a new directory and workspace. Completion status is taken strictly from the current inventory and independent check receipts, never from model self-reports. Never manually delete shared locks or transaction logs; after an interruption, re-run admission via the original `check` command.
