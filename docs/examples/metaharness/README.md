<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Meta Harness Reproducible Examples

This directory provides a synthetic EHR cohort-audit task, a context-mechanism example, and scripts for batch component generation from papers and component repair. All data are synthetic and do not correspond to real patients. The task emphasizes time windows, duplicate records, missing values, and denominator definitions so results can be verified independently.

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

[Batch flow](../../../tests/paper2component/logic/diagrams/04-batch/paper-batch.svg) · [Installation and admission tests](../../../tests/install/README.md)

Use a new output directory for this version of the batch runner. Its checkpoints include automatic routing, individual checks and approvals.

Configure the local DSH runtime, named Profile, model and credential environment variable with `metaharness setup`. Install `pdfinfo` and `pdftotext`. Use approved public materials and synthetic inputs. Generation uses model calls and runs eligible Skill cases in a temporary DSH Profile.

Supply a JSON manifest with an `items` array. Each item uses a unique nonnegative integer `number`, a descriptive `name` and an `artifact` with `format: "pdf"`, `path`, lowercase SHA-256 in `sha256` and positive `pages`. Relative PDF paths start at the manifest directory. Duplicate numbers fail before dispatch. Each PDF is verified independently.

```bash
pnpm run build
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage generate --jobs 3
node docs/examples/metaharness/paper-batch-report.mjs --out runs/paper-batch
```

1. The generator uses `create draft --from PDF --type auto`. It prepares separate checks for each new Skill and plugin. For unbound Skills, `--paper-cases` derives assertions from the paper requirements and two synthetic probes. The local DSH runs the Skill and local code compares the results. Repairs use the same cases. A revised draft requires its own approval.
2. Review `summary.json`, the per-item `generate.output.json` and `generate.json`, and scripts and cases under `checks/`. Copy only reviewed objects from `reviewQueue` into a JSON array in `approved.json`. Preserve `number`, `draftId`, `digest` and `checksSha256`. Changed drafts, scripts or cases invalidate approval.
3. Validate with one writer. The existing `create build` runs with verified checks and `--defer-unchecked --repair --repair-rounds 10`. A missing check defers its target while independent targets continue.

```bash
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out runs/paper-batch --stage validate \
  --approved runs/paper-batch/approved.json --jobs 1
```

Resume with the same manifest, settings, inventory and directory. Add `--retry-failed yes` to retry eligible errors in the selected stage. Repeat generation for missing checks and validation for recovered resources. Reapprove changed results. Generation uses 1–4 jobs, default 3. Workers in the batch share a cooldown and lower concurrency after 429 responses. `--token-budget N` pauses dispatch on cumulative reported input and output tokens. Increase the budget to resume or set it to 0 to remove the limit. In-flight requests can overshoot, and unreported usage and external costs are excluded.

The batch updates `summary.json` automatically. An item error or budget stop yields exit code 2. `endpoints` counts E01 no components, E02 all candidates after admission stopped, E03 partial delivery and E04 complete delivery. Awaiting review has `endpoint=null`. `componentCounts` records candidate and formal occurrences, `byType` separates generated and reused entries, and `uniqueGenerated` and `uniqueFormalGenerated` count distinct new IDs. `coverage.formalPrimary` counts requirements with an accepted primary component. `tasks` separately counts eligible, executed and passed Skill cases. Engineering checks do not establish scientific or clinical validity.

Each prepared [graph snapshot](../../schemas/paper-graph.schema.json) is saved as `graph-<digest>.json` in its paper directory. The CLI validates the graph schema and content digest before returning each snapshot. The report repeats both checks and verifies the draft ID and approval digest. For a Python source entry, `nodes[].pythonProject` records paths, file hashes and missing modules. `summary.json` counts snapshots under `graphs.prepared`, `graphs.readyForReview` and `graphs.errors`. Keep these review files local as they may include source code.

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
