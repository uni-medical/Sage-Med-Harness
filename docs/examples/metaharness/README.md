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
| `paper-batch.mjs`, `paper-batch-report.mjs` | Batch paper component generation and verification summary |
| `paper-recheck.mjs`, `paper-components.mjs` | Recheck offline Python installations and export the [paper component ledger](../../../tests/paper2component/domain_resources/README.md) |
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

Batch manifests, checkpoints and installation records use strict JSON. Duplicate member names within an object are rejected, including names written with Unicode escapes. Different records can use the same names. Keep numeric values finite. YAML installation specs are checked separately.

Supply a JSON manifest with an `items` array. Each item uses a unique nonnegative integer `number`, a descriptive `name` and an `artifact` with `format: "pdf"`, `path`, lowercase SHA-256 in `sha256` and positive `pages`. For repeatable runs with frozen article text, use `{"format":"text","path":"papers/methods.txt","sha256":"<64 lowercase hex digits>"}`. The runner verifies the original bytes and passes the text to the same CLI. Only PDFs require `pages`, `pdfinfo` and `pdftotext`. Relative paths start at the manifest directory. Duplicate numbers fail before dispatch. Each PDF is verified independently.

Each item accepts `route` and a Boolean `offline`. The default `"auto"` uses `create draft --from FILE --type auto` to extract functions and plan reuse or generation. `"mechanisms"` uses `create draft --from FILE` to assess orchestration, context and memory, permissions, and evaluation feedback. Only roles with verified source evidence and observable host behavior become plugin targets. Both routes use the same checks, approval, installation and QA. `offline: true` skips linked repository discovery. The configured DSH Profile still makes model calls. Choose a new output directory after changing the manifest, source or configuration. The `byRoute` section of `summary.json` reports documents, generated and reused components and their separate pass counts. Use `uniqueGenerated` and `uniqueFormalGenerated` for distinct generated IDs.

For each of the four roles the source assessment returns one primary decision. Up to two additional actions in a supported role may qualify if they have separate quotations, different effects and independent on/off controls. Use the resulting `targetId` for checks and installation. For any supported action, `create revise --draft ID --target ID --feedback TEXT` rechecks the frozen quotes and plan, then asks DSH to regenerate just that implementation. Use `--role ROLE` to reassess the role against the source. Review and validate the child draft separately.

The batch checks every generated action against its planned ID, role and artifact. Each action gets its own independent check, even when another action in the same role failed generation. A missing target, conflicting artifact ID or check for a different action stops verification.

For a local draft, reused components default to catalog evidence (`verification.source = catalog`). After reviewing the digest, add `--verify-reuse` to `--stage validate` to run the real installer and QA for those entries. This keeps the source material and the approved plan unchanged. The flag is rejected when `DSH_MED_OFFLINE=1`. Check `admissions[].verification` for each outcome.

For independent batches sharing a provider, pass the same `--rpm 19 --pace-dir "$PRIVATE/pace"` to each command. Adjust the example rate to your allowance. With `DSH_MED_BATCH_PROVIDER_CONCURRENCY` set to the same maximum for all sharing batches, they also share an adaptive in-flight limit. After a rate limit, the effective start rate falls in proportion to that limit. Consecutive successful responses restore both toward their configured maxima. Independent model subtasks re-read available concurrency as requests settle, so a long batch can also expand or contract while running. Each batch retains its inventory, budget, review and queue. Without `--pace-dir` the rate applies to this output directory only. Without `--rpm`, the existing concurrency and retry controls apply.

The batch uses the selected DSH runtime for host probes. On Linux with `/usr/bin/bwrap`, Python startup and fixed-case probes default to a read-only adapter and system runtime in a temporary, network-isolated workspace. Use `DSH_MED_PYTHON` to select the interpreter. For a private Linux CPython installation outside `/usr`, the probe mounts the selected interpreter’s matching standard library read-only, including its shared runtime library if present. It masks base `site-packages` and `dist-packages`. A copied virtual environment still gets its own reviewed wheels. An unsupported layout fails the probe. Explicit `DSH_MED_PYTHON_PROBE_SANDBOX=bwrap` fails if isolation is unavailable. Review execution conditions on other systems. `off` selects ordinary execution. This setting only covers Python probes. Code review remains required.

Keep batch outputs, installation reports and inventories under one private root. Set `INSTALL_ROOT` to an absolute directory such as `$HOME/.sage-install`. Use a new folder name without path separators for `BATCH_ID`. Keep both values unchanged when resuming.

```bash
umask 077
ROOT="${INSTALL_ROOT:?set an absolute installation root}/paper-components"
PRIVATE="$ROOT/${BATCH_ID:?provide a batch name}"
mkdir -p "$PRIVATE" "$ROOT/wheel-store"
export DSH_MED_USER_INVENTORY="$PRIVATE/inventory"
export DSH_MED_FORMAL_INVENTORY="$PRIVATE/formal"
export DSH_MED_PYTHON_WHEEL_STORE="$ROOT/wheel-store"
pnpm run build
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out "$PRIVATE/output" --stage generate --jobs 3
node docs/examples/metaharness/paper-batch-report.mjs --out "$PRIVATE/output"
```

Add `--python-cases` when starting a new `--stage generate` batch to require [reviewed Python cases](../../cli.md) for generated functions and methods. The batch retains this setting on resume. Generation binds the input design, two independent derivations, exact file hash and policy digest. Validation defers targets without accepted tests and proceeds with independent targets. The `pythonCases` counts distinguish requested, prepared, executed and passed checks. `pythonVerification` separately counts startup-only and case-tested formal entries.

If graph or installation export fails after verification, the batch exits nonzero. Correct the export environment and run `--stage validate --retry-failed errors` with the same approvals. For export-only failures the batch checks the draft, checksums and local evidence, then regenerates only the projections. It preserves the original verification time and repair budget. A changed draft or mismatched inventory stops recovery.

`--stage validate --retry-failed yes` prioritizes approved drafts whose required providers can unblock more callers. A successful provider still requires rechecking each caller in dependency order.

To retry specific papers, add `--retry-failed yes --retry-only 38,942` to the original command. Use `errors` in place of `yes` to limit recovery to retryable errors. Supply the complete manifest and original approval file. The batch checks the entire selection before scheduling work. It rejects unknown or duplicate numbers, missing attempts for the selected stage, and changed or missing validation approvals. The report still covers the full batch.

1. The generator uses the route of each manifest item. It prepares separate checks for each new Skill and plugin. For unbound Skills, `--paper-cases` defines observable fields from the requirements and source passages before a separate request computes both expected rows from the reviewed inputs. With repair on, independent derivations must agree before cases are frozen. DSH runs the Skill and the CLI compares the results locally. A pass after a field hint requires a fresh run without hints. Repairs use the same cases. A revised draft requires its own approval.
   A named DSH Profile supplies each proposal in a fresh session. The CLI validates the proposal and runs the checks. Before the first freeze, DSH may redesign indistinguishable inputs once for a well-defined task. Batch retries keep existing case files. [Request a separate version](../../cli.md) to correct a disputed expectation and review the new evidence before admission.
2. Review `summary.json`, the per-item `generate.output.json` and `generate.json`, and scripts and cases under `checks/`. Copy only reviewed objects from `reviewQueue` into a JSON array in `approved.json`. Preserve `number`, `draftId`, `digest` and `checksSha256`. Changed drafts, scripts or cases invalidate approval.
3. Validate with one writer. The existing `create build` runs with verified checks and `--defer-unchecked --repair --repair-rounds 10`. A missing check defers its target while independent targets continue.

Even if some locks match, DSH sees `uncoveredModules` across all compatible sets inspected in this attempt. Each choice lists its own `unconfirmedImports`. A choice still requires isolated installation and the original checks.

A candidate may include `lockSearch` for the last unsuccessful search on this exact version, report and attempted lock. `by` records a local stop, a declined or rejected choice, or model unavailability. Only currently missing imports appear in `uncoveredModules`. `versionConflicts` lists versions excluded by declarations in the pinned project. These observations confer no QA eligibility.

If no reviewed environment matches, inspect the last `repairHistory` record. `excluded.versions` counts each excluded environment once. `versionConflicts` groups mismatches by declared requirement, keeping the first mismatch from each environment before listing others. It reports up to eight declarations and six observed versions per declaration. Check `uncoveredModules` separately for imports that were absent from all inspected environments.

After a failed import, use `create revise --draft ID --target TARGET --feedback TEXT --refresh-source` to check the pinned package offline. A package may export a function and then load a sibling whose dependency is missing. For a single independent function, the CLI can propose loading its module from its own directory. The exact failure, re-export and sibling import must agree. Relative imports, reliance on package state or a shadowed dependency disqualify the change. Review the new digest, keep the same files, requirements, wheel lock and tests, then reinstall and verify. A startup-only check covers loading the entry point.

The Python wheel store accepts reviewed `<name>/wheel-digests` groups or [exported locks](../../../tests/paper2component/domain_resources/install/pinned_deps/). Supply the wheels or explicitly allow retrieval by file name and digest. The installer replays an installed or explicitly supplied lock directly. During repair, the CLI lists verified matches for the same project first. DSH selects a number based on import errors, package conflicts and trial history, even when only one set is eligible. DSH may decline by returning `{"choice":null}`. Offline mode (`DSH_MED_OFFLINE=1`) or an unavailable DSH session keeps the previous configuration in that case. Inspect `installationChecks[].repairHistory` and `actualRechecks` for decisions and real attempts. The installer selects an existing Python for wheels with an exact CPython ABI. The [retry rules](../../cli.md) allow an alternate reviewed pin after a verified import failure. Inspect `config.pythonPinChanges` and the successful lock in the export.

```bash
node docs/examples/metaharness/paper-batch.mjs \
  --manifest "$PDF_MANIFEST" --out "$PRIVATE/output" --stage validate \
  --approved "$PRIVATE/output/approved.json" --jobs 1
```

For a reviewed task, `repairs/case-proofs/` stores the original independent preparation, bound to the target, frozen inputs, source requirements, dependencies, named profile and model. Exact fixed-case agreement and supported source rules can be reused after a procedure-only revision. If the earlier fixed cases lack current result coverage, the CLI reviews the public requirements and frozen inputs for coverage alone. The original calculations and the new coverage receipt are retained. Missing coverage stops before task execution. A maintenance batch can explicitly prepare replacement cases after a verified independent review identifies missing required results or inadequacy of the frozen inputs. Verify the previous case digest, original artifact, independent audit and actual execution history first. Keep the original artifact and requirements, and start with the reviewed original inputs. A scoped input revision additionally requires two independent source decisions identifying the same input defect, the actual parent draft, matching original input hashes and unchanged requirements. Retain the earlier case and execution receipts, and charge their actual executions against the same remaining repair budget. Completed coverage is reused on the next invocation; a later substantive independent dispute invalidates the cached preparation. Actual deliveries and installation checks continue under their existing policies.

If a budget pause occurs inside a draft revision, `create checks` keeps the last testable `draftId`. Inspect the unfinished child via `repair.interruptedDraftId`. Resume with the same `--cases` and the remaining `repair.resumeRepairRounds`. The rule reviewer and reviser automatically recover their saved diagnostic summary from the inventory's `repairs/skill-feedback/` for the matching draft, target and frozen cases.

For archived execution reports that predate feedback journals, the recovery batch rebuilds the same redacted summary from the verified actual history and retains its provenance. On resuming an approved installation, successful targets with unchanged entry versions, independent check digests and dependency installation receipts use the installer's existing valid receipts. Configuration-sensitive checks and affected targets still receive the required runtime verification.

In a scoped batch, a check file may use the target name or a unique execution suffix. Both are subject to the same target-specific author receipt and exact file digest. A valid prepared check can continue to independent review and installation without regenerating its code.

An archived interruption after case preparation can retain the original independent author receipt. Verify the reviewed draft lineage, unchanged case digest, requirement coverage and consumed rechecks before continuing. Keep preparation, interrupted execution and later blind confirmation as separate observations.

When two previously observed blind executions of the same reviewed Skill and frozen cases both match the expected results, a continuation can repeat only the independent source audit if the second execution stopped with unavailable source evidence. Preserve the actual executions and earlier audit, require new independent calculations and coverage, and run ordinary installation admission upon success.

For an audit across batches, [`matchingExecutionSummary`](./paper-task-confirmation.mjs) reconciles both reviewed case histories with the inventory of actual execution sessions. An isolated two-row run consumes one task slot. Missing or extra sessions, duplicate authors, session reuse and budget changes prevent reuse. The summary records the counts, execution digest and prior case digest. Earlier cases consume the shared allowance. Only the current case can receive the new audit.

For source-rule tasks, the two independent inputs run in separate DSH sessions by default and their raw deliverables are recorded in input order. Both sessions form one execution or recheck. `repairs/rule-deliveries/` retains each completed actual delivery before requesting independent verdicts. A pending review can reuse the verified delivery and previously valid review records on the same reviewed task, inputs and named Profile. An interrupted verdict exposes `pendingRuleReview`. The unresolved review receives the previous validation diagnostic. A fully evaluated delivery uses the normal repair and admission rules, and a subsequently requested execution uses a new session.
If the initial blind task and its delivery measurements pass but a retryable interruption stops the source audit, keep the same artifact, named Profile, model, reasoning settings and `--cases` path. Run `--repair` again. The CLI checks the execution request, each delivery and all independent verdicts before resuming the audit. `repair.resumedSourceAuditSha256` must match the earlier `repair.pendingSourceAuditSha256`. The batch preserves the original sessions, timestamp and recheck count. A disputed source audit leaves the component in `candidate`.


For failed plugins, `pluginRepair` links the selected repair report and its approved checks by digest. `actualRechecks` and `maxRounds` describe the cumulative budget at that report. `proposalAttempts` counts proposals on this report, and `pendingProposals` counts proposals already spent in the unfinished round. Inspect `reason` separately from the last failed installation stage. A later recheck may already have used some of the recorded budget.

`observations/candidates.json` may include `modelLoad` when a startup report points to a recognized loader in a verified Python file. Its `literal` is a source observation. `repositoryRevision` pins the program and `revision`, when present, pins a model. Check `reviewCode` and the source before providing assets. This observation never grants access, fetches weights or enables remote code.

A literal imported from a unique, verified settings module carries `modelLoad.importedSource` with the source path, digest and line number. Ambiguous imports and dynamic expressions leave the model name unresolved.

For missing Python modules, `importSites` locates literal absolute imports in hash-verified source files from the same revision. It uses the first 32 names in `attempt.missingImports`, matching the failed installation and its report. Each matched name has one file, line, source digest and exact import. `direct` means a top-level statement. These observations cannot identify a distribution, establish the runtime call path or authorize installation. Recheck with a complete reviewed lock.

For an absolute `from … import …` statement, `importSites.sites[].members` lists up to 16 distinct names in source order, before local aliases. The scanner omits this field for wildcards, longer lists or names that cannot be reported. Check whether the pinned project or its declared dependency supplies these names. Keep values local and verify environment requirements separately.

An optional `importSites.sites[].pretrainedLine` locates a `from_pretrained` call through the selected top-level import in the same pinned file. The scanner omits ambiguous bindings and all call arguments. Check the execution path and asset version before proposing a change to `requiredResources`. The location alone cannot establish that a resource is missing or authorize a download.

For a missing JSON configuration file, `configRead` links the failed `open` to literal field accesses in hash-verified Python. `origin` distinguishes the working directory from the module directory. `fields` lists dotted names, source lines and file digests. Check the actual execution path before requesting access. A reference supplies no value or permission and cannot promote a candidate.

For a project-local `ImportError`, `importBinding` ties `attempt.failedImport` to the importing line and one pinned provider. Both file digests must match. Check loading order for `declared`, conditional or dynamic exports for `indirect`, and the interfaces on both sides for `unseen`. Static inspection neither executes code nor authorizes a package installation.

For a Python startup failure with `attempt.startupCondition: "unset-path"`, check `pathSetting.configRef` if present. `line` identifies the setting read and `location` identifies the failing call. The observation carries the pinned revision and file digests. It never supplies a value, changes the declared resources or authorizes passing an environment variable.

For `attempt.startupCondition` equal to `dependency-attribute`, check the single import at `location` and the pinned package version in the report. Reproduce the import in the original interpreter before trying a reviewed lock that meets the original constraints. Preserve the failed report, the previous lock and the cumulative attempt count. The observation alone cannot establish a version conflict.

For `inputBinding.reader` equal to `relative-python`, `argumentLines` starts at the pinned `FileNotFoundError` frame. Later lines identify consecutive calls with a relative Python script argument. Check the launch directory, files and imports at that revision before retrying. Only the first call is linked to the failure. No path value, execution proof or permission is supplied.

For native commands, `paper-components.mjs --source-cache DIR` can read a complete pinned GitHub tree at `trees/<commit>.json` and verified public blobs at `repositories/<git-blob-id>`. The exporter matches a digest of the installed module name to one source path. Ambiguous bindings and missing evidence produce no name. It never opens a path from the exception, imports repository code or fetches a missing file.

On `--resume --repair`, the CLI checks the previous report digest, entry, version and frozen test. Re-running the unchanged plugin counts as one recheck. Prior rechecks and proposals still count toward the same limits.

To look up a missing definition, call [`locatePreparationRules`](./paper-batch-checks.mjs) with `draft`, `document`, `rangeMap`, `reportFile`, `reportSha256`, `target` and a `reference` from the failed check. The reader verifies the target, requirements, draft and source digests. It returns UTF-16 offsets, hashes and match information for unread passages. Review them locally before adding ranges with `--from` and `--rule-ranges`. Existing cases and execution charges remain in force.

For a completed execution, `reference` can also be a field disputed in its final independent audit. This path verifies the original cases, review digest, loaded target, session and differences. The search uses only public field definitions and verified quotations. `anchorSource` distinguishes a case field, an audit field lookup and a target citation. A `split` citation bridges omitted text. An `adjacent` citation borders it. `wholeGap` marks a passage covering the entire gap. Each hit is a reading suggestion. Check the original page, especially equation symbols, before approving any additional evidence.

When an unresolved fixed pair has only a field-level receipt or no coverage receipt, `skillRecheckPlan` can add `review-coverage`. Check overall and per-object results against the two original inputs. An older receipt alone cannot establish a defect. Reuse an existing scope review tied to the same pair.

To continue a retryable case preparation in a fresh private inventory, call `retainInterruptedPreparation`. It retains verified author replies and leaves the original failure report intact. The CLI uses the old path only for hashing. It checks each local reply against the prompt, settings and occurrence, and refuses to merge unrelated attempts or extra replies. For a revision that retains batched sessions, `retainCaseAuthorReceipts` verifies and copies the corresponding outer replies. Execution and installation still require separate evidence.

When combining journals, the newest observation for each ID takes precedence. Retryable interruptions remain in the report and checkpoints so a provider outage cannot displace a diagnostic from the bounded case history.

A provider error with code `QUOTA` pauses new model calls in this batch. Check `providerPaused` in the report. After restoring service, explicitly restart the original batch with the existing approvals. Review interrupted calls that produced output or performed tool operations before retrying them. A provider refusal before work starts consumes no repair proposal.

When the local request or token budget runs out during a retry, `prior attempts` lists the preceding transport codes in order. A `SERVER` entry describes an empty response. It does not establish a provider quota problem. After increasing the local budget, `--retry-failed errors` can resume preparation of unfinished checks. A completed check, a frozen task with no retryable interruption, and a failed assertion keep their original results.

For batches using one funded account, use a dedicated pacing directory with a shared concurrency limit and set `DSH_MED_BATCH_SHARED_ACCOUNT=1`. An explicit `QUOTA` response then pauses new requests across the group. Active requests finish and cancelled reservations incur no charge. After replenishment, drain the group and call `initBatchQuota(join(paceDir, "provider-quota"), maximum, 0)` with the current concurrency ceiling before resuming local batches. Leave the variable unset for separate accounts sharing a rate limit.

If the named Profile lacks a model credential or the provider rejects it, the affected batch records `authenticationRequired` and pauses. Check its endpoint, `keyEnv` and key status. A structured quota error calls for checking the key's own cap and the account balance. A plain HTTP 429 still triggers rate backoff. Resume with the original approval and accumulated recheck count. Component configuration belongs to its own installation record.

A deadline removes a waiting request from the queue. Once dispatched, a request keeps its slot through SDK cleanup so a slow response still counts toward the batch budget. Exited workers release their slots. A DSH rate limit pauses new requests across the batch for the same interval as the individual retry. Any usage already reported for that attempt counts toward the budget.

A successful sibling check can be carried to a reviewed child draft when the original and current target, source requirements, artifact, dependencies and concrete bindings match exactly. `reusedCheck` binds the original draft and approval, the original check receipt, and the complete checked scope. The batch checks this ancestry before validation and during export. It preserves the original check file, actual sessions and consumed rechecks; affected targets receive new checks.

Revising a different target leaves missing or disputed case evidence unresolved. Replays after a sibling revision use supported cases and cannot start a second repair loop. `checks[].interruption` records whether the task started and whether resuming is allowed. Restarting the batch preserves completed rechecks. If the initial run finished, the first resumed execution uses a recheck. The final remaining recheck requires independent support for the frozen pair. When an independent review cannot resolve an expectation, `checks[].error` records the reason and `differences` lists mismatched field paths. The corresponding `mismatchKinds` distinguish missing keys, types, lengths and values. `loadRetries` counts Skills that the host loaded in full after one failed attempt. Free request slots go to the oldest waiting calls first. Waiting workers read atomic queue snapshots and acquire the write lock when capacity or an expired predecessor permits. Lock contention retries within the undispatched request deadline. A completed request keeps its slot and settles its usage when the accounting lock becomes available. Waiting counts toward the timeout. Expired calls and exited processes release their places. Resume with the same manifest, settings, inventory and directory. Use `--retry-failed errors` for retryable top-level errors. For E01 with a planning error or a failed implementation, generation retries the draft or revises only the failed target. Missing source files, unsupported roles and deliberate skips keep their previous disposition. Before a case file is frozen, generation resumes check preparation after a quota wait, a host turn deadline or a rate limit. A model interruption while preparing a scoped input revision leaves the enclosing author checkpoint resumable. Independent source readers may establish an input defect before fixed calculations start. A proposed replacement input with a source-grounded defect remains in the same proposal loop. Its public requirement IDs, issue codes and original cited passages guide the next proposal. Two independent reviews must establish usable inputs before preparation continues. A mixed fixed/open decision is checked through independent fixed-field derivation. Replaying a revised pair verifies the original task, the input review, the revised implementation stages and the actual independent calculations. After freezing, only an explicit resumable pause can trigger that retry. Unrelated checks keep their results for the same digest. Use `--retry-failed yes` for other retryable results. Generating again leaves drafts with validation records intact. Each Skill gets one repair loop per preparation pass. If a sibling changes the review digest, the batch verifies the same frozen cases again without granting another repair budget. Repeat generation for missing checks and validation for recovered resources. Reapprove changed results. Generation uses 1–4 jobs, default 3. Workers in the batch share a cooldown and lower concurrency after 429 responses. `--token-budget N` pauses dispatch on cumulative reported input and output tokens. Increase the budget to resume or set it to 0 to remove the limit. In-flight requests can overshoot, and unreported usage and external costs are excluded.

`--max-requests N` limits cumulative model dispatches from one batch directory. Omit it for an initially uncapped batch. A restart keeps both the count and the previous cap until you change it. Set it to zero to stop new dispatches while running approved local validation. Increase it to a new total and use `--retry-failed yes` to continue. Workers reserve slots under a shared file lock before dispatch. Each harness retry needs a slot. An SDK session may make several network requests internally. The summary reports `usage.requests`, `usage.maxRequests` and the reached `budgetLimit` (request or token).

The batch updates `summary.json` automatically. An item error or budget stop yields exit code 2. `endpoints` counts E01 no components, E02 all candidates after admission stopped, E03 partial delivery and E04 complete delivery. Awaiting review has `endpoint=null`. `componentCounts` records candidate and formal occurrences, `byType` separates generated and reused entries, and `uniqueGenerated` and `uniqueFormalGenerated` count distinct new IDs. `coverage.formalPrimary` counts requirements with an accepted primary component. `tasks` separately counts eligible, executed and passed Skill cases. Engineering checks do not establish scientific or clinical validity.

Each prepared [graph snapshot](../../schemas/paper-graph.schema.json) is saved as `graph-<digest>.json` in its paper directory. The CLI validates the graph schema and content digest before returning each snapshot. The report repeats both checks and verifies the draft ID and approval digest. For a Python source entry, `nodes[].pythonProject` records paths, file hashes and missing modules. `summary.json` counts snapshots under `graphs.prepared`, `graphs.readyForReview` and `graphs.errors`. Keep these review files local as they may include source code.

For each validated paper, `installation.file` in `validate.output.json` points to the [installation snapshot](../../schemas/paper-install.schema.json) under `$PRIVATE/formal/paper/<draft ID>/<graph digest>.json`. The checkpoint records `installationDigest`. The snapshot covers newly generated components that passed this build. It includes each entry’s dependency references, configuration names and report and receipt digests.

An actual import failure can trigger selection of a reviewed `$ROOT/wheel-store/<name>/wheel-digests` file. The CLI checks module paths, declared versions, platform, and file digests. It retries the original checks up to ten times per entry. Select `DSH_MED_PYTHON_WHEEL_FETCH=pypi` for a pinned PyPI lookup during repair or `DSH_MED_PYTHON_WHEEL_FETCH=recorded` to use a reviewed source manifest.

For an independent fixed-case confirmation in a fresh process, apply `confirmationEnvironment(task, target, casesSha256, settings, requested)` from `paper-task-confirmation.mjs` to that child only. Use the verified passing task from the same draft and a fresh DSH session. The helper checks the target, case digest, Profile and model and carries only the recorded reasoning setting. An explicit conflict stops the run before the next execution. A model change requires a new run. Source-rule acceptance retains its own recorded execution recipe.

### Reviewing an independent check revision

For a split Skill trial, keep the original ordered `rowSessions` for each blind run and confirmation. Use `taskReplaySummary(task, action)` when resuming a verified execution. The installer compares the session identities, approved draft and frozen cases before reusing proof. A single parent session cannot stand in for missing row records.

Integration diagnostics take a snapshot before the check's `after` hook. The optional `dispatchErrorCodes` counts classify host failures in tool lookup, input validation, output validation and activation. Compare them with the expected negative cases. A check that consumes the return value of a notification needs a review of the receiving action. Rerunning a modified copy for diagnosis does not authorize a change to the independent check.

Preparation feedback retains the original script digests and diagnostics. The author receives `currentScript` for diagnostics that belong to the current source. Earlier anchors are omitted from its editable context. Before approval, an unusable edit can be followed by complete script regeneration within the same proposal budget. The revised script must pass the static checks and the independent scenario review.

1. For a previously tested candidate plugin, run the generation command with `--retry-failed errors`. The broader `yes` mode covers these errors too. When an approved checklist records a failed preparation with no script, DSH may create the first check for that same candidate. Both completed checkpoints must agree on the draft, target, entry and failed preparation. The proposal records `revision.previous = null`. An existing script requires a reproducible static defect and a matching DSH author record. An assertion failure alone cannot trigger a rewrite. User-supplied checks stay frozen.
2. Review the proposed file and compare it with any original file referenced by `<number>/checks/proposal-<previous checks digest>.json`. Review the inputs, triggers, assertions and expectations. Targets listed in `unresolved` retain their original checks. The existing approval continues to refer to the original scripts.
3. To accept a proposal, put its `approval` object in a new JSON array and run `--stage validate --approved FILE`. Omit `--retry-only` when switching approvals. The new file selects the drafts for this run. The batch verifies the original draft, DSH authorship, hashes and scope, archives the old checklist and runs installation and QA again. Keep the new approval for subsequent retries.

For a previously accepted plugin repair, an approved rebuild checks the source version, metadata, bindings and independent checks before testing that version with the current installer. If verification fails, DSH receives the failing version and the current diagnostic.

### Recheck Python dependencies and export paper components

Check `sourceRestriction` in `observations/candidates.json` before resuming an older Python entry. For a uniquely matched, pinned project, the exporter checks the digest of each selected file and reuses the installer's source guard. A suspected embedded credential changes `nextAction` to `review-source`. The original `reasonCode` and installation report remain available. Only the revision and affected file digests accompany the warning. Do not use the suspected value or send the file for review. Review a clean pinned revision separately. A full draft containing a withheld file cannot be printed, even if other targets have clean dependency trees.

Choose generated CLI entries with recorded `missingPythonModules` from an admitted batch. Review the pinned source, declared distributions and import names. Provide a complete set of reviewed, platform-compatible wheels. Each line of the lock contains a lowercase SHA-256, two spaces and `wheels/<filename>.whl`. Never resolve arbitrary imports as package names.

On Linux, use `bwrap` and the system Python 3 with `venv`. Use the same private folder and inventories as the original batch. Wait until all writers have finished. `REVIEWED_LOCK` is an absolute path. Take `DRAFT` and `ENTRY` from `validate.output.json`. Repeat `--entry` for several entries of one draft. Use a new subdirectory under your private `PRIVATE` folder for each recheck.

```bash
DSH_MED_PYTHON_WHEEL_LOCK="$REVIEWED_LOCK" node docs/examples/metaharness/paper-recheck.mjs \
  --draft "$DRAFT" --entry "$ENTRY" --out "$PRIVATE/recheck-1"
node docs/examples/metaharness/paper-components.mjs \
  --batch "$PRIVATE/output" --recheck "$PRIVATE/recheck-1" --out "$PRIVATE/report" --jobs 100
```

`paper-components.mjs --jobs N` sets the maximum number of simultaneous local reads of candidate evidence. It defaults to 8 and accepts integers from 1 to 100. The reader reduces concurrency under CPU, memory or file descriptor pressure and raises it gradually as resources recover. Results retain input order. A failed validation prevents export. Sandbox installations, model requests and inventory writes keep their separate scheduling limits.

For independent `user/added/*` entries, use `sagemed-cli install verify "$ENTRY_A" --id "$ENTRY_B" --jobs 100 --json`. This schedules local checks in isolated directories and serializes inventory writes. The default is one job. Within a batch, Python installations whose locked archives reach 256 MiB in total or have unknown local sizes run one at a time. Queued installations leave slots free for lighter checks. Model quotas and draft dependency order stay unchanged. See the [verification rules](../../cli.md).

For GitHub sources, both fresh downloads and cache hits are checked for credential-like literals. The same check runs before Python installation and input restoration. A match withholds the original file and the affected entry needs a reviewed, credential-free upstream revision. Supply runtime secrets through the declared environment references. A historical receipt proves the check performed on its recorded version only.

1. `paper-recheck.mjs` runs the existing `install verify` and `create build --draft ID --resume` commands against disposable copies. With explicit `DSH_MED_PYTHON_WHEEL_FETCH=recorded`, it can first retrieve missing files from `wheel-sources.json` beside the lock. It then disables networking, clears inherited variables, uses an empty home directory and prepares a single isolated environment. Subsequent checks verify the interpreter and file digests on a read-only mount. Newly admitted downstream Python entries get a separate verification pass. The command prints counts under `checked`, `formal` and `candidate`. Its `candidates` list includes remaining module gaps and recognized startup errors. The command fails if isolation is unavailable or the two reports contradict a promotion. Keep raw recheck directories private. They contain source files, local paths and reports.
2. Repeat `--batch` for disjoint groups from the same run. Omit `--recheck` for the initial observation, or supply one `--recheck` per trial with no overlapping entries. The exporter checks the source, draft, review, version, graph and both installation reports. Successful installations with dependencies must also match every package checksum in the lock.
   For a configuration change, retry the approved batch with `--stage validate --retry-failed yes`. The offline wheel helper clears its environment. When archiving a separate `install verify` and `create build --resume` pair, both runs must agree on the granted names and approved case digest. A new version from a rescan must retain the original files and dependency declarations. Its `originalEntryId` and `revisionOf` identify the parent.
   Duplicate paper numbers are rejected by default. When reviewing two excerpts of the same material, `--superseded FILE` accepts an array `[{"number":1,"from":"previous manifest SHA-256","to":"retained manifest SHA-256"}]`. Both manifests must agree on `materialSha256` and route, and the excerpt hashes must differ. The earlier draft must never have entered validation. Both batches and their review records remain intact.
3. `paper-components.json` counts generated components only. Each row preserves the first observation under `initial` and the latest `status`. `downstream` is a subset of `rechecked`. `installation` holds the accepted configuration and verification digests for each Formal entry. `wheelLocks` records filenames and checksums. The exporter verifies the selected lock for each entry, including drafts with multiple isolated Python environments. For failed attempts it describes the requested package set. Unselected entries keep their initial observations. Separate rechecks cannot establish joint readiness. The four endpoints still describe the original batch.

Each admitted entry uses the catalog YAML format in `install/specs/`. The ledger stores its installation configuration and [handoff fields](../../schemas/paper-install.schema.json#/$defs/handoff). The catalog QA rules apply to every recorded installation, including failed and configuration-only observations. Keep raw reports and receipts private. When present, `paper-reuse.mjs` returns `checks` relative to the received inputs and `wheelLock` relative to the batch resource root. Use those files for local `install verify` after reviewing the transfer. The ledger links a version to pinned source files, the original locks and pip requirements. See [the transfer example](../../../tests/paper2component/domain_resources/README.md#交给另一台机器). Before fetching files, `paper-reuse.mjs` lists missing or changed targets for all recorded relations. Register the referenced identities first. A `uses` edge only needs a known target for registration. `requires` denotes a mandatory dependency. The script previews the restored version and uses the existing inventory writer with `--apply`. New entries need verification on the recipient machine.

After reviewing the output, use `--out tests/paper2component/domain_resources --update-readme` to refresh the [test records](../../../tests/paper2component/domain_resources/README.md) and the marked tables. Use `--runtime-evidence DIR` to include separate interpreter measurements from matching reports and receipts in `DIR/reports/` and `DIR/receipts/`. Run `sha256sum -c SHA256SUMS` in the output directory to verify the generated files. The exporter refuses to write to the official catalog. A runtime evidence directory can also contain `replay/replay.json`, its reports and receipts, and reviewed system package metadata for fresh-inventory checks.

**Reproducing installations from metadata**

Pass `--wheel-sources FILE` once per reviewed source manifest when the checks used more than one store. The exporter validates each manifest and combines identical records. Conflicting hashes, URLs, file sizes or import declarations for a filename stop the export. A bundled extension must be present beside a manifest declaring that exact wheel. Only packages referenced by a verified lock are copied to the resulting index. Failed installation evidence stays under `observations/`.

Use `DSH_MED_PYTHON_WHEEL_LOCK` for the exact installation lock. If a file is absent, `DSH_MED_PYTHON_WHEEL_STORE` can supply it offline through a byte-identical `<lock SHA-256>.txt`. Mismatched local files fail verification. For independent Skill and plugin checks, both user and catalog entries use the configured DSH runtime or a matching local CLI and SDK via `DSH_FORGE_DSH_ENTRY` or global DSH. The isolated `probe` Profile runs runtime assertions and a complete deterministic integration turn without a model API key. Creation and revision still require a named Profile.

- Pass `--wheel-sources FILE` to supply a version 1 document with a `wheels` array. Each record contains `filename`, `sha256`, `bytes` and a direct public HTTPS `url`. Optional `imports` lists sorted, unique top-level imports from the verified archive. For an unresolved import, the repair feedback can list distributions recorded for that root if their filenames and SHA-256 hashes match the reviewed locks. Several distributions may provide the same namespace. These hints cannot grant a package, confirm a submodule or replace an isolated install.
- A reviewed GitHub release wheel also requires a 40-character `releaseCommit` and an exact `assetPath`. Keep the public, versioned download URL and its SHA-256. Only this pinned asset may use one temporary redirect to the GitHub release asset service. Size and digest checks still apply. Registry wheels require direct URLs. See the [source schema](../../schemas/paper-wheel-sources.schema.json).
  The release tag may use the public version when the wheel includes a normalized local build such as `2.1.0+cpu`. Keep the full build in the filename, URL and recorded version. The release commit, asset path and SHA-256 still identify that single build.
- A missing package-backed model enters the same lock selection only when the final diagnostic and the reviewed loader line agree. A missing startup input is reported separately. No local file or empty placeholder is supplied.
- `--candidate-evidence FILE` supplies [observations](../../schemas/paper-candidate-observations.schema.json) for selected pending entries. Use `schemaVersion: 1`, `scope: "local-verification"` and an `entries` array. Include the entry ID, version, review digest, `basisReportSha256` (null if absent) and available `attempt`, `rescan` or `cases` fields. Original mismatches come from the batch. The source revision and frozen case digest must match. Initial verification and rechecks expose only recognized Python startup error classes. Check the import root for `ModuleResolutionError`. A separately verified replacement from the same commit gives the action `review-rescan`. The original reason and eligibility stay unchanged.
- A supplemental `attempt` requires a `status` of `failed` or `configure` and a matching sibling `reports/<reportSha256>.json` file. The exporter checks the entry, version, status, lock and structured diagnostics.
- Use `rescan.failedCheck` to bind the failed trial of a revised source snapshot to its own identity, version and report. `attempt` refers to the original version. Check `pendingRootDependencies` first, then retest the consumers using the reviewed bindings.
- For multiple Python revisions, pass verified trials to `pythonRevisionHistory` in `paper-candidates.mjs`. It matches the original entry ID, paper and target and sorts records by completion time. Show tied observations together with their own versions and report digests. A resume command for the original applies only to that version.
- Use `skillRecheckPlan(candidate, history, reviews)` to retain a frozen Skill case pair when a later coverage or rule review still needs work. Verify the parent, trial, case file, checks, and independent review before passing a receipt. `pendingReviews` keeps the child identity, hashes, missing requirement IDs and recheck count separate from failed executions. Only a verified continuation of the same pair can retire an earlier hint. Review different pairs separately. No receipt in this report grants approval or another attempt.
- When more than one pair exists, read `byPair` by `casesSha256`. Each pair keeps its own active reports, actions and interruption flag. Check the top-level prerequisite and compare the pairs before continuing.

For interrupted checks, `interruption.lastCompleted` describes the most recent measured comparison. Check its `draftId` and `casesSha256`. The `earlierDraft` flag identifies a result observed before a revision. A matching comparison can still require an independent confirmation.

For tasks measured against source rules, `reviewSignals` associates public requirement IDs with disagreements over stopping, disagreements over delivery, an unconfirmed branch, or a failure observed by all reviewers. Step 5-04 receives these categories in current and earlier feedback. The summary excludes case inputs, actual deliveries, reviewer comments and expected answers. The scores and remaining retry budget stay unchanged.
- For an open task, `reviewedDeliveryBranches` can replay the final independent audit and its original delivery measurements. Both readers must identify the same branch for each requirement and input. Every delivery and required confirmation must match those branches and the frozen expectations. The original acceptance digest, case file and session counters stay intact. A pending or rejected separate review still takes precedence.
- For missing Python configuration, `inspectPythonResources` inspects only the reviewed target files. `resourceReviews.sites` distinguishes literal environment reads, writes and imported names. `fallback` records a fallback expression, not its value. `numericPathRefs` and `reviewNotes` flag contradictory path declarations and ambiguous configuration sources for review. They confer no permission to supply a value or alter the original receipt.
- Compare `resourceReviews[].requiredArguments` with `optionalArguments` when checking a service requirement. Test explicit input and the default path separately. For computed environment names, `dynamicReads` reports up to eight source locations and read operations without keys, expressions or defaults. When the selected entry uses an unmodified public parameter as the lookup key, `argument` gives the parameter path. Pass the name of the environment variable there. Keep the credential out of command arguments. A location alone cannot establish which setting was read, supply a grant or change a component’s status.
- `environmentGuard.related[]` lists up to four other configuration checks in the same top-level import chain. Review their source locations and alternatives separately. Only the observed guard contributes to the reported startup requirements. No extra name is granted or counted as missing.

- For functions that take the complete dataset as required arguments, `resourceReviews.inputDataset` identifies the function definitions, original configuration name and argument order. Review the source and the data requirements before adding `--dataset-inputs REF=ARG,ARG` to `create revise --draft ID --target TARGET --feedback TEXT`. This requires an initial installation awaiting exactly one dataset, with no linked targets or frozen independent checks. Review the new digest and install the child separately. Installation checks the call graph again, and the adapter requires the declared JSON inputs on every invocation. A frozen sibling loaded through a literal file reference must also pass the static review. Check `helpers` for file digests and function lines. `fields` describes nested sets forwarded directly to typed parameters. Supply arrays for sets and fixed-length arrays for their tuple elements. The adapter rejects conflicting types and missing fields.
- Use `latestPythonRevisions` on that verified history to select each entry's most recent observations, including ties. `sharedWith` links other reports only when the repository revision, declaration path, file digest, variable and line all match. Inspect the declaration once and verify each version's permissions, installation, rechecks and acceptance separately.
- Use `pythonRevisionPlans(entries, latest)` to read the next action for each revised CLI. `lineage.json` stores the result under `pythonRechecks`. Match `reportSha256` to the attempt before using the revision’s lock, startup variable names or cumulative count. Tied reports remain separate. This information grants no access.
- Use `pluginRevisionPlans(entries, observations, attempts)` with verified candidate observations and replayed attempts. In `lineage.json`, `pluginRechecks` links a failed mechanism revision to the registered `previousId` and the preceding `parentReportSha256`. Match the revision, report and independent check before using `pluginProgress` or `nextAction`. Parallel attempts keep their own evidence. Recheck counts may include earlier rounds. Never sum those counts or infer permission to retry from this index.
- A successful preview needs two distinct checks of the new entry. Supply their reports and receipts as sibling `reports/<digest>.json` and `receipts/<digest>.json` files. Include the failure report for a proposed script. Put any additional trial or preview locks under `pinned_deps/<digest>.txt` with locations in `--wheel-sources`. These observations stay separate from admitted installations and QA. In-place exports keep only matching observations.

For otherwise unclassified CLI failures, match the report digest, entry ID, version and source first. For a pinned Python package, `python-packaging` separates metadata or unpinned Git dependencies (`review-source`), conflicting constraints (`review-constraints`), and matching pins that still fail resolution (`review-platform`, check Python, platform and index). The installer, draft review and export compare the exact versions reported by the project and the constraint after normalizing distribution names. They preserve the original dependency declarations and the original report. Adapter startup failures can prompt `review-startup` even without a line number. The export omits build logs and leaves the source and pins intact.

For `configure-resource`, the installation summary groups candidates with exactly the same set of missing required field names and resource types. `candidateActionBreakdown(entries).resourceGroups` includes singletons and identifies each target by `entryId`, `version` and `reviewDigest`. Review shared configuration requirements together. Confirm the resource, grant and recheck for each target separately. The summary never exports values. Startup observations without a declaration stay outside these groups.

Plugin candidates use the final verified installation report to distinguish installation or self-test failures (`review-plugin`), independent behavior checks (`review-behavior`), and host integration checks (`review-integration`). The last repair proposal may refer to an earlier failure. The export matches the report hash, entry ID and version, preserves resource and dependency blockers, and omits raw diagnostic text.

A failed final blind execution may supply diagnostics for a revised Skill after a model change on the same named DSH deployment. Replay checks the stored model revisions, Profile, runtime, home, endpoint and credential variable name. Keep the original failure, case digest, reviewed passages and spent rounds. The current model must independently recompute the rule, revise the Skill, run it and confirm it again. The final confirmation consumes a reserved recheck.

For generated host plugins, the CLI checks for the named `apply` export before freezing or rechecking a revision. If `entryIssue` is present, have DSH check the registration function and its export. Resolve syntax errors first. Review independent checks against the actual registrations. Reject scripts that guess a tool by position or a partial name.

If generating an independent script failed and neither a valid script nor an installation report exists, `check-preparation` points back to step 5-02 for generation and review.

If a quota limit or a retryable provider failure interrupts an independent scenario review, run the same checks command again with the same inventory and output directory. The CLI rechecks the saved script, verifies each completed response against its prompt, phase and named model configuration, and requests the outstanding responses. A resumed session counts once in local usage. A completed review closes that attempt. An independent review of another revision needs its own evidence.

The CLI stores separate checkpoints for a dispute over the original check and the review of a proposed replacement. If an exact edit to an approved scenario fails JSON validation, the author receives `format` feedback with `applied=false` and resubmits against the unchanged source within the three-attempt limit. A format error alone cannot trigger a new scenario review or authorize a full rewrite.

For a Skill with no frozen cases or installation report, `nextAction` distinguishes missing source criteria (`review-evidence`), missing execution entry points (`review-entrypoint`), insufficient contrast between test inputs (`review-inputs`, step 4-01), and inconsistent independent calculations (`review-calculation`, step 5-03). `review-coverage` points to required outputs or success conditions that the checks do not cover. `review-load` calls for checking the Skill name, arguments and load receipt before replaying the original cases. A repeated preflight can identify a missing rule or binding for the selected target. Only a direct CLI diagnostic or a complete error object counts. Progress events and reviewer explanations cannot override the diagnosis. Unclassified preparation failures keep `review-cases`. These hints never authorize edits, disclose expected answers or reopen frozen cases. Resource and dependency failures take priority.

### Audit a fresh installation

Python transfers check every path and digest against the pinned project. Small label dictionaries use the same validation as the initial installation. Projects that use the host interpreter record its measured version. A pinned wheel environment still requires its own interpreter and dependency snapshot.

Run `node docs/examples/metaharness/paper-inventory-proof.mjs --ledger DIR --snapshot DIR --out FILE` to audit a completed transfer. Point `--ledger` at the current paper resource directory. Supply each snapshot in chronological order with its transfer manifest, resource directory, inputs, pinned sources when applicable, and the original per-paper outputs and receipts under `verified`. To retain earlier observations for unchanged versions, supply both `--baseline DIR` and `--previous FILE`. The audit only writes a complete report. It cannot change QA eligibility.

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

The batch author scheduler can group independent Skill case requests and Plugin check requests within the same named Profile. Check source generation, edits, scenario coverage, and independent counterevidence are separate phases. Each target retains its framed response and original session receipt, checked alongside its own check file.
