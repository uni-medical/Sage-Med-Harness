<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Major Medical Workflow Controlled Study

> Run evidence under `runs/metaharness-validation/` is not distributed via Git; references below point to local evaluation run directories.

This suite compares native DSH against DSH assembled through `sagemed-cli` discovery, version pinning, and installation under identical model, inputs, and budget. It is a workflow pilot study — not a clinical-validity study — and is not equivalent to official InclusionMed or ALE scores.

The three tasks cover critical-care cohort screening, lung-cancer trial design, and resource-allocation bias auditing. Cohort and audit datasets are generated from fixed seeds. Trial design uses public ALE NSCLC protocol parameters with explicit, independently verifiable numeric definitions. Scorers and answer keys are never mounted into the agent's filesystem.

The autonomous workflow has completed 12 planned runs with a 32,768-token task-reply cap and a 2,400-second top-level session cap. All six artifacts in each arm passed validation, and all 12 scripts replayed cleanly. The enhanced arm hit two timeouts without feedback, with reported tokens at 2.31× native and unreported usage still missing. The prior 14-run batch used an earlier protocol (8,192 / 600s main, 16,384 / 600s follow-up). Keep batches separate; never overwrite or merge them.

Those results reflect a frozen pre-fix revision. Newer code fixes duplicate Skill assembly; new runs must be stored and interpreted separately without overwriting historical records.

Two enhanced modes are supported: `setup.mjs` uses operator-preselected pinned Skills, while `setup-agentic.mjs` lets the host DSH autonomously search, select, assemble, run, and give feedback under an explicit prompt. The autonomous time limit covers the entire flow and aggregates reported usage across host sessions, child sessions, and component-generation API calls. Freeze protocols and interpret results separately for each mode.

```mermaid
flowchart LR
  A["Fixed inputs and independent scorer"] --> B["Frozen protocol"]
  B --> E["Isolated native DSH run"]
  B --> C["Enhanced DSH autonomous search and selection"]
  C --> D["CLI generates and assembles Harness"]
  D --> F["Child agent execution"]
  F --> I["Host agent verification and feedback"]
  I -->|"At most one revision round"| D
  E --> G["Actual outputs and raw events"]
  I --> G
  G --> H["External scoring and token accounting"]
```

## Reproducing from Scratch

1. Follow steps 1–4 of the [Meta Harness guide](../../../metaharness.md) to fetch code, build the CLI, install pinned DSH, and configure the model. Linux additionally requires working `bwrap` and Python venv. Run all commands below from the repository root.

2. Pin the Node and Python environments. `MED_RUNTIME` is the DSH install directory from the guide. This study used Node 24.11.1, DSH/SDK 0.2.2-rc.2, and Python 3.12 (`bwrap` from the system `bubblewrap` package).

```bash
npm install --prefix "$MED_RUNTIME" --save-exact node@24.11.1
export PATH="$MED_RUNTIME/node_modules/node/bin:$PATH"
/usr/bin/python3 -m venv .tmp/major-medical-venv
.tmp/major-medical-venv/bin/pip install \
  numpy==2.2.6 scipy==1.15.3 pandas==2.3.3 matplotlib==3.10.7
export MED_EXPERIMENT="$PWD/runs/metaharness-validation/my-major-medical-run"
mkdir -p "$MED_EXPERIMENT"
```

3. Generate data, reference values, verify the scorer, then discover and assemble components. No model API key is needed yet; component installation requires network access to pinned GitHub revisions.

```bash
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/prepare.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/score.py "$MED_EXPERIMENT" reference
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/audit-reference.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/check-scorer.py "$MED_EXPERIMENT"
node docs/examples/metaharness/major-medical/setup.mjs "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/freeze.py "$MED_EXPERIMENT"
```

To run the autonomous ecosystem flow instead, replace only the `setup.mjs` line in a fresh experiment directory with the following command. Do not run both setup scripts on the same directory.

```bash
node docs/examples/metaharness/major-medical/setup-agentic.mjs "$MED_EXPERIMENT"
```

The autonomous flow uses [agentic-instructions.md](agentic-instructions.md). Each run gets its own Harness, user inventory, modification policy, and CLI working directory. The host agent chooses components and instructs the child agent on concrete usage steps. Failures may undergo one feedback-driven revision round, preserving all artifacts and logs. The native arm runs directly with identical base settings and task inputs. The external scorer evaluates only after sessions end; self-checks in feedback are not external grading.

4. In the same shell with `DSH_MED_MODEL_KEY` exported, run the 12 live sessions (32,768-token reply cap, 2,400-second session cap, no aggregate token cap; actual cost depends on the model provider). Round 1 runs native then enhanced; Round 2 reverses order. All three scenarios repeat with identical inputs rather than 12 distinct tasks.

```bash
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/batch.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/summarize.py "$MED_EXPERIMENT"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/replay.py "$MED_EXPERIMENT"
```

After summarizing an autonomous batch, cross-check parent/child usage, pinned sources, actual Skill loading, and post-feedback revisions:

```bash
node docs/examples/metaharness/major-medical/audit-workflow.mjs "$MED_EXPERIMENT"
```

`batch.py` skips completed sessions and does not auto-rerun incomplete directories. Each run mounts only required dependencies, current inputs, and the Profile; answer keys, other runs, and host `HOME` are excluded. Model network access is open without egress filtering; keys are inherited only via environment variables.

Usage accounting includes returned task replies and logged compaction calls (cached input counted once); local truncation incurs no model call. When DSH rejects compaction for insufficiently short or empty summaries, failed-request usage is not written to events. Failed compaction and aborted-request usage are never estimated, so reported tokens are a lower bound rather than a full bill. `workflow-audit.json` lists failed compaction counts separately; `results.json` is the authoritative summary.

Task-reply caps and DSH internal compaction limits are configured separately. Completed 2,400s runs used native compaction defaults with a 65,536 reservation (effective threshold 32,768). New autonomous host Profiles set summary cap 8,192, reservation 16,384, tail keep 8,192, and one retry each for compaction and overflow, yielding an 81,920 threshold at the current model context window. Treat this as a new protocol — never mix it with prior results or treat it as proven efficiency gain.

Fixed mode compares reuse of operator-selected Skills and persistent `med_cli`, whereas autonomous mode compares the full ecosystem workflow against native execution (where extra prompts are part of the intervention). Both modes must verify actual event logs — installation or declaration alone never proves component use, mechanism replacement, or feedback revision.

5. Inspect `results.json`, `replay-results.json`, and (for autonomous runs) `workflow-audit.json` for artifact pass rate, normal-completion rate, verified component usage, and total workflow cost. Feedback logs are agent-submitted and not blind external grades. Report iterations only when post-feedback manifest revisions or newly added components actually occurred. Model random seeds are unpinned, so reruns may vary. Historical follow-up scripts remain for traceability and are not required for this reproduction.

## Unlimited-Time Follow-Up for Two NSCLC Timeouts

In both timeouts, the child agent finished the task while the host agent hit the 2,400s cap during verification and compaction. Original prompts permitted keeping default mechanisms and triggered at most one revision on deficiency, so forced mechanism replacement was not tested. `feedback` persists records while the host agent decides whether to call `edit`.

The steps below prepare an isolated config for these two tasks, preserving both the original run and earlier time-limit-only runs. Preparation makes no model calls. The current revision also adds mandatory four-mechanism review, quality/efficiency decisions, single linked revisions, long-output summaries, and host compaction/wrap-up tuning; because multiple changes are bundled, results must not replace the original paired study.

```bash
export MED_PRIMARY="$PWD/runs/metaharness-validation/major-medical-32768-2400s-2026-11-20"
export MED_FOLLOWUP="$PWD/runs/metaharness-validation/major-medical-optimized-unlimited-nsclc-2026-11-20"
python3 docs/examples/metaharness/major-medical/prepare-unlimited.py "$MED_PRIMARY" "$MED_FOLLOWUP"
```

The new config includes only `trial-r1-enhanced` and `trial-r2-enhanced` with unlimited overall duration and a 32,768-token reply cap. Both restart from clean isolated state rather than resuming closed SDK sessions. Export the model key per the guide, then run:

```bash
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/batch.py "$MED_FOLLOWUP"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/summarize.py "$MED_FOLLOWUP"
.tmp/major-medical-venv/bin/python docs/examples/metaharness/major-medical/replay.py "$MED_FOLLOWUP"
```

`timeoutMs: 0` removes experiment and SDK request timers plus the one-hour outer cap on `med_cli run/agent`, while keeping initialization, network-idle, and per-tool limits intact. Unlimited duration and the single linked-revision cap are controlled independently. Retaining default mechanisms requires justification rather than forcing artificial replacements. Re-verification must inspect reviews, decisions, actual config diffs, and raw events; this updated flow has only been locally validated without live-model effect claims.

## File Index

| File | Purpose |
| --- | --- |
| `prepare.py` | Fixed-seed synthetic data and tasks |
| `score.py`, `audit-reference.py`, `check-scorer.py` | Reference calculation, raw-table audit, and positive/negative scorer checks |
| `setup.mjs` | Invokes real CLI modules for search, source pinning, and assembly |
| `setup-agentic.mjs`, `agentic-instructions.md` | Sets up autonomous ecosystem trials with no preselected components and host instructions |
| `freeze.py` | Freezes protocol and code digests before execution |
| `batch.py`, `run-one.mjs` | Launches isolated real DSH SDK sessions, recording full events and reported tokens |
| `summarize.py` | Scores outputs, aggregates host/child/generation usage, and extracts actual component calls |
| `replay.py` | Clears outputs and replays model-submitted scripts without calling any model |
| `audit-workflow.mjs` | Cross-checks autonomous SDK usage, pinned sources, and revisions without calling any model |
| `prepare-followup.mjs` | Prepares a separate higher-output-cap NSCLC follow-up pair |
| `prepare-unlimited.py` | Prepares isolated unlimited-time configs for the two NSCLC enhanced timeouts without calling any model |
| `runs/metaharness-validation/major-medical-scenarios-2026-11-19/` | Local run directory for prior fixed-Skill protocol, events, and results (not in Git) |
| `runs/metaharness-validation/major-medical-32768-2400s-2026-11-20/` | Local run directory for autonomous protocol, isolated state, and evidence (not in Git) |

A creatinine-staging label bug in the prior batch's synthetic generator has been recorded alongside the original reference and correction. The generator is now fixed and verified against raw tables prior to runs. Code used during each run is archived under `frozen-source/` inside the experiment directory, and `results.json` is the source of truth for statistics.
