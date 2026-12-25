---
name: sagemed-harness-execution
description: End-to-end operational guide for executing Sage-Med-Harness and sagemed-cli across component discovery, relation exploration, Paper2Component creation (skill, dsh-plugin, cli, mcp — including zero-LLM deterministic CLI, Python entrypoint, and pinned SKILL.md imports), review, independent checks, sandboxed verification, E01-E04 admission into generated_components/, metaharness task execution, and QC evaluation.
---

# Sage-Med-Harness & `sagemed-cli` Execution Guide

Use this skill whenever operating a harness over `Sage-Med-Harness` and `generated_components/` via `sagemed-cli`. Follow the commands, gates, and integrity boundaries below strictly—never fabricate verification outcomes, never bypass `Checks` or `Verify`, and never leak credentials.

For the 5-step Paper2Component prompt architecture, data handoffs, and all compiled prompt branch keys, see [prompts-summary.md](prompts-summary.md) and the full copied prompt templates in [prompts/](prompts/).

## 1. Core Principles & Directory Boundaries

- **Separate from official archives**: `generated_components/` stores verified generated components (`skill`, `cli`, `dsh-plugin`) and their fused capability/dependency graph (`relations.json`), separate from immutable official archives (`domain_resources/entry-index.json`, `runtime_controls/inventory.json`).
- **Read live counts from disk**: Always read `generated_components/manifest.json` and `generated_components/relations.json` for current counts and digests rather than hardcoding totals (the snapshot contains paper-derived entries plus separately imported `paperNumber: 0` entries).
- **Engineering verification ≠ business verification**: Passing `E03`/`E04` and entering `formal` proves installation, startup, and declared checks only. Always preserve `business_verified: false` and `runtimeVerified: false` until separate domain/clinical evaluation exists.
- **Strict admission rule**: Only `formalEntryIds` produced by `sagemed-cli create build` under **`E03`** or **`E04`** may be appended to `generated_components/`. `sagemed-cli install` is for installation/diagnostics only and must **never** be used as a shortcut to mark a `candidate` as `formal`.
- **Sandboxed execution & secret hygiene**:
  - Isolate runs with explicit `DSH_HOME`, `DSH_MED_USER_INVENTORY`, `DSH_MED_METAHARNESS_HOME` (when using profiles), `DSH_TELEMETRY_DISABLED=1`, and `NPM_CONFIG_USERCONFIG=/dev/null` (unset `npm_config_prefix`).
  - Never print, log, commit, or embed API keys or tokens in manifests, checks, or ledgers. Keep secrets outside git repos with `chmod 600`.
  - Never delete, rename, or overwrite `.draft.lock` or `.inventory.lock` files; on timeout leave the old lock intact and retry in a fresh sandbox if needed.

## 2. Four-Pillar End-to-End Architecture

1. **Produce `skill / dsh-plugin / cli / mcp` from frozen `paper/repo`**:
   1. **Freeze source & extract targets**: Pin the original artifact/commit; the `auto` path extracts cited `needs` in batches and groups independent deliverables, the mechanism path (`3-03`) checks four host roles (`orchestration`, `contextMemory`, `permissions`, `evaluationFeedback`), and repos with existing `SKILL.md` / declarative CLI / Python entrypoints support **zero-LLM deterministic import**.
   2. **Reuse match, assess & route**: Search existing Formal entries first to determine reuse scope, assess all four types (`skill`, `dsh-plugin`, `cli`, `mcp`) and plan primary items plus dependencies, then route each item to **Reuse / Generate / Skip with gap**; generate new items in dependency order with prechecks, producing `candidate` artifacts and `requiredResources`.
   3. **Review, freeze checks & sandbox verification**: `Review` inspects gaps against the function list (supporting targeted revision or same-source re-reading via `SourceCorrection`); `Checks` freezes independent checks (`.mjs` mandatory for `skill`/`dsh-plugin`, `.json` for Python functions/methods); after confirming the review digest, `Verify` registers, installs, verifies, and performs bounded repairs (`<= 10` retries per item), followed by joint verification and required-dependency checks.
   4. **Admit via four endpoints (`E01–E04`)**: `E01` (no components produced), `E02` (all candidates), `E03` (partial delivery: passing items become `formal`, gaps remain `candidate`), `E04` (full delivery). `formal` indicates engineering verification only — always retain `business_verified: false`.
2. **Unified layered verification & candidate installation kernel (`sagemed-cli`)**:
   - The same `sagemed-cli` execution engine (installation, activation, startup, independent `runtimeCheck`/`integrationCheck`) serves both the `Verify` stage inside `create build` and standalone candidate diagnostics/re-checks via `sagemed-cli install` / `sagemed-cli install verify`.
3. **Link into the existing component relation graph (read-only fusion)**:
   - Official archives (`domain_resources/entry-index.json`, `component-relations.json`) stay immutable. At query time, `withGeneratedComponents()` projects `generated_components/relations.json` nodes and `cap:*` capabilities into the search view, while `openComponentRelationReader()` → `openGeneratedComponentsGraph()` merges `provides`, `requires`, `composes_with`, and `alternative_to` edges, enforces that every dependency target exists in either the official index or `generated_components/`, and re-verifies the `relations.json` SHA-256 snapshot.
   - Distinguish provenance honestly: paper-batch entries (`paperNumber > 0`) carry cross-inventory edges (`requires` / `composes_with` / `alternative_to`) declared during `3-02`/`3-03` with source quotes and report digests; zero-LLM direct-import entries (`paperNumber === 0`) emit `provides` edges initially and must explicitly add verified `requires` / `composes_with` / `alternative_to` edges (never fabricate unverified links) while keeping `runtimeVerified: false`.
4. **Parallel security review (explicitly mark unreviewed items)**:
   - Security review / six-dimension quality card evaluation (`sagemed-cli evaluate` / QC kit) runs in parallel with production and admission and never auto-promotes entries to `formal`.
   - Any component that has **not** completed security review **must remain explicitly labeled as unreviewed** (e.g., `requires_allow_unreviewed: true`, no fabricated security verdict or pass score).

## 3. Full `Paper2Component` & `sagemed-cli` Workflow

Aligned with `tests/paper2component/logic/diagrams/01-overview/paper2component-flow.mmd`:

```mermaid
flowchart TB
    Source["Source: Pin paper / DOI / PMCID / arXiv / GitHub commit"] --> Split{"Intake mode"}
    Split -->|"auto (needs extraction)"| Prep["1. Prep: Extract cited needs, group independent deliverables"]
    Split -->|"mechanisms (3-03)"| Mech["3-03: Check 4 host roles (orchestration / contextMemory / permissions / evaluationFeedback)"]
    Split -->|"deterministic (no LLM)"| Det["CLI / Python __main__ / pinned upstream SKILL.md import"]
    Prep --> Match["2. Match: search / inspect / neighbors existing Formal entries"]
    Match --> Assess["3. Assess: Evaluate skill, dsh-plugin, cli, mcp + dependencies"]
    Assess --> Plan{"Plan per item"}
    Mech --> Plan
    Plan -->|Reuse| Reuse["Bind existing ID, version & entry"]
    Plan -->|Generate| Gen["4. Generate in dependency order + precheck + requiredResources"]
    Plan -->|Skip| Gap["Record gap (independent items continue)"]
    Reuse --> Review["5. Review: create review --draft ID (inspect gaps / revise)"]
    Gen --> Review
    Det --> Review
    Gap --> Review
    Review -->|No components| E01["E01: No components produced"]
    Review -->|Approved| Checks["Checks: Freeze checks.mjs (mandatory for skill/dsh-plugin) or cases.json (Python funcs)"]
    Checks --> Verify["Verify: create build --accept DIGEST [--checks ...] [--repair --repair-rounds <=10]"]
    Verify --> Joint["Joint check + required dependencies + record formal/candidate"]
    Joint -->|"formal > 0, gaps remain"| E03["E03: Partial delivery (admit formalEntryIds only)"]
    Joint -->|"formal = 0, candidate > 0"| E02["E02: All candidates (retain reasons)"]
    Joint -->|"ready = true"| E04["E04: Full delivery"]
```

## 4. Step-by-Step `sagemed-cli` Reference

Invoke via `sagemed-cli` (or `node dist/bin/sagemed-cli.js` from the `Sage-Med-Harness` root; run `node cli/scripts/build.mjs` after editing `cli/`).

### Stage A — Discover & Explore Existing Components (`search`, `inspect`, `neighbors`)

Always search before creating to maximize reuse:

```bash
# 1. Search local Formal entries (includes admitted generated components)
sagemed-cli search "PubMed literature review" --type skill --limit 10
sagemed-cli search "orchestration" --type dsh-plugin --role orchestration
sagemed-cli search export   # Export full index to runs/search/all-entries/

# 2. Inspect entry details, interfaces, config, materials, and evidence
sagemed-cli inspect <ENTRY_ID>
sagemed-cli inspect <ENTRY_ID> --section capabilities
sagemed-cli inspect <ENTRY_ID> --section interfaces
sagemed-cli inspect <ENTRY_ID> --section configuration
sagemed-cli inspect <ENTRY_ID> --section materials
sagemed-cli inspect <ENTRY_ID> --material <MATERIAL_ID> --start 0 --length 4000
sagemed-cli inspect --evidence <EVIDENCE_ID> [TO_ID] --json

# 3. Explore dependency, upstream/downstream, alternative, and complement edges
sagemed-cli neighbors <ENTRY_ID> --mode dependencies --depth 2 --limit 50
sagemed-cli neighbors <ENTRY_ID> --mode producers
sagemed-cli neighbors <ENTRY_ID> --mode consumers
sagemed-cli neighbors <ENTRY_ID> --mode alternatives
sagemed-cli neighbors <ENTRY_ID> --mode complements
sagemed-cli neighbors <ENTRY_ID> --mode relations
```

### Stage B — Create & Admit Components (`create`)

#### B1. Draft (`Source → Prep/Match/Assess/Plan/Generate`)

```bash
# Deterministic no-LLM path for GitHub repos with declarative CLI or Python entrypoints
sagemed-cli create draft "<NAME_OR_SELECTED_BIN>" --from https://github.com/owner/repo --type cli --json

# Deterministic no-LLM path for GitHub repos that already ship a valid SKILL.md
# (entry-add-paper.ts imports the pinned SKILL.md BEFORE calling loadSettings()/callDshAuthor())
sagemed-cli create draft "<REPO_OR_SKILL_NAME>" --from https://github.com/owner/repo --type skill --json

# LLM-assisted auto-routing (requires configured DSH Profile via `metaharness setup`)
sagemed-cli create draft "<TASK>" --from <FILE|PMCID|DOI|arXiv|URL> --type auto --json

# Four-role host mechanism extraction (requires DSH Profile)
sagemed-cli create draft "<TASK>" --from <FILE|PMCID|DOI|arXiv|URL> --type dsh-plugin --json
```

Notes for reading draft JSON output:
- Read entries from `draft.receipt.entries` (not `draft.proposal.entries`).
- Parse **only trailing payload JSON from `stdout`**; `stderr` carries structured logger lines (`{"level":"info",...}`).
- If `--type cli` returns `请明确选择已声明的命令。...`, pick a declared command prioritizing `pyproject-cli` / `npm-cli` / `cargo-cli` > Python `__main__` > other `py-*` functions, and **skip `setuppy-cli`** (rejected by the installer).
- If `--type cli` returns `固定提交未声明可确认的 CLI 命令。`, retry with `--type skill` to check for an upstream `SKILL.md`.
- Note: On `create draft`, exit code `2` with `draft.status === "produced"` means the draft succeeded and is awaiting review.

#### B2. Review (`⑤ Review`)

```bash
sagemed-cli create review --draft <DRAFT_ID> --json
```

Save `review.digest` (`--accept <DIGEST>`). Inspect gaps and check `draft.history` when iterating:

```bash
sagemed-cli create history [DRAFT_ID]
```

#### B3. Revise (Optional, Preserves Parent Draft)

```bash
# Feedback-driven child draft (auto/role/target)
sagemed-cli create revise --draft <DRAFT_ID> --feedback "<REASON>" [--target <ID> [--review-requirements] | --role <ROLE> [--expand]] [--from <ORIGINAL> --rule-ranges <JSON>]

# Local no-LLM plugin revision with authored module & tests
sagemed-cli create revise --draft <DRAFT_ID> --target <ID> --feedback "<REASON>" --module <INDEX.MJS> --tests <TESTS.MJS>

# Deterministic Python adapter revisions (no LLM)
sagemed-cli create revise --draft <DRAFT_ID> --target <ID> --feedback "<REASON>" --refresh-source
sagemed-cli create revise --draft <DRAFT_ID> --target <ID> --feedback "<REASON>" --omit-unused-imports
sagemed-cli create revise --draft <DRAFT_ID> --target <ID> --feedback "<REASON>" --dataset-inputs REF=ARG1,ARG2
```

#### B4. Independent Checks (`Checks`)

- **`skill` and `dsh-plugin` (mandatory)**: Freeze an independent `.mjs` module exporting both `runtimeCheck(ctx, assert)` and `integrationCheck(ctx, assert, { runTask })`.
  - Generate with DSH profile (when LLM is permitted):
    ```bash
    sagemed-cli create checks --draft <DRAFT_ID> --target <TARGET> --out <CHECKS.MJS> --json
    ```
  - Or author `<CHECKS.MJS>` directly (zero LLM / zero API key) using real DSH host services (`ctx.skills` / `ctx.reflect.get('skills')`) in `runtimeCheck` and deterministic `runTask({ prompt, responses, after })` in `integrationCheck`.
- **Python functions/methods**: Supply fixed input/output `.json` test cases (`--checks <CASES.JSON>`). Startup-only Python `__main__` scripts record `pythonVerification: {"formalStartupOnly":1,"formalWithCases":0,"failedCases":0}` and must preserve `business_verified: false`.

#### B5. Build & Verify (`Verify → Result`)

```bash
# Single-entry draft (pass FILE directly without ID=)
sagemed-cli create build --draft <DRAFT_ID> --accept <REVIEW_DIGEST> [--checks <CHECKS_FILE>] [--repair --repair-rounds 10] --json

# Multi-entry draft (repeat TARGET=FILE)
sagemed-cli create build --draft <DRAFT_ID> --accept <REVIEW_DIGEST> --checks <ID1=FILE1> --checks <ID2=FILE2> [--repair --repair-rounds 10] --json

# Resume previous accepted build
sagemed-cli create build --draft <DRAFT_ID> --resume --json
```

Useful build flags:
- `--repair-rounds N` must satisfy `0 <= N <= 10` (matches `paper2component-flow.mmd`).
- `--freeze-checks`, `--verify-reuse`, `--defer-unchecked [--target ID] [--python-cases]`.
- For Python CLI wheel isolation, supply a reviewed lock via `DSH_MED_PYTHON_WHEEL_STORE` / `DSH_MED_PYTHON_WHEEL_LOCK` (optional `DSH_MED_PYTHON_WHEEL_FETCH=recorded|pypi`; never download in offline mode).
- For service credentials needed at Python startup/call time, declare env var names via `DSH_MED_PYTHON_GRANTS` while keeping secret values strictly in the local environment.

#### B6. Admit `E03`/`E04` Results to `generated_components/`

When `endpoint.code` is `E03` or `E04`:
1. Match `formalEntryIds` against `draft.receipt.entries[i].id`, or for Python adapters (which lack `id` in the draft receipt) against `build.components[i].entryId` / single `formalEntryIds[0]`.
2. Write `inputs/entries/<version>.json` and `domain_resources/install/specs/0__<type>__<slug>__<id24>.yml`, recording:
   - Pinned repository & 40-char commit SHA
   - `endpoint`, `draftId`, `review digest`, `checks sha256` (if applicable), `pythonVerification` (if `cli`), `report sha256`, `receipt sha256`
   - `business_verified: false` and `runtimeVerified: false`
3. Update `relations.json` (sorted `entries`/`capabilities`/`relations`, recomputed `digest` via `snapshotDigest`), `manifest.json`, and `SHA256SUMS`.
4. Verify integrity (see Section 6).

### Stage C — Standalone Installation, Verification & Local Repair (`install` / `uninstall`)

Use `sagemed-cli install` for sandboxed diagnostics, installation of Formal/external components, layered verification, and receipt-backed repair:

```bash
# Diagnostic sandboxed install (never promotes candidate to formal)
sagemed-cli install "github:owner/repo?path=subdir#<40-char-sha>" \
  --type skill --allow-unreviewed --sandbox <DIR> --no-user-path --json

# Install by catalog Entry ID (supports --type, --profile, --skill, --bin, --asset, --entrypoint, --version, --sha256, --server-name, --header-env)
sagemed-cli install <ENTRY_ID|SOURCE> [--profile <NAME>] [--checks <FILE>] [--diagnostic] [--repair] [--dry-run] [--install-only] [--json]

# Layered three-stage verification (installation / activation / startup / independent checks)
sagemed-cli install verify <ENTRY_ID> [--id <ID2>] [--checks <FILE>] [--diagnostic] [--sandbox <DIR>] [--json]

# Local receipt & repair lifecycle (leaves immutable official files untouched)
sagemed-cli install repair status|run|demote|promote|reset [ENTRY_ID] [--json]

# Receipt inspection & removal
sagemed-cli install --list [--json]
sagemed-cli install --status <INSTALLATION_ID>
sagemed-cli uninstall <INSTALLATION_ID> [--dry-run --json]
```

### Stage D — Task Orchestration with `metaharness`

Only needed when running a named DSH Profile with a model endpoint:

```bash
# Configure an isolated named Profile
sagemed-cli metaharness setup \
  --runtime <DSH_RUNTIME_DIR> --home <DSH_HOME> --profile <NAME> \
  --base-url <URL> --model <MODEL_ID> --key-env <ENV_NAME> \
  [--context-window N] [--max-tokens N] [--timeout-ms N]

# Check runtime compatibility & inspect harnesses
sagemed-cli check --scope metaharness [--runtime <DIR>] [--id <ID>]
sagemed-cli metaharness guidance
sagemed-cli metaharness list --json
sagemed-cli metaharness show --id <ID> [--section mechanisms|review|task|environment] --json

# Generate, edit, assemble, run, and record feedback
sagemed-cli metaharness generate --id <ID> --query "<TASK>" [--entry <ID>] [--gap "<TEXT>"] [--preset <ID>]
sagemed-cli metaharness edit --id <ID> --revision <N> --reason "<REASON>" [--add-entry <ID>] [--remove-entry <ID>]
sagemed-cli metaharness assemble --id <ID>
sagemed-cli metaharness run --id <ID> [--stage <NAME>] [--prompt-file <FILE>] [--cwd <DIR>]
sagemed-cli metaharness agent "<TASK>" [--cwd <DIR>]
sagemed-cli metaharness feedback --id <ID> --run-id <RUN> --outcome pass|fail|partial --evidence "<TEXT>" --improvement "<TEXT>" --decision-file <FILE>
```

### Stage E — Six-Dimension Quality Card Evaluation (`evaluate`)

```bash
sagemed-cli evaluate init <DIR> [--kit <KIT_DIR>]
sagemed-cli evaluate check --config <FILE> [--tools]        # No model calls
sagemed-cli evaluate run --config <FILE> [--stages ...]     # Add --live only for LLM judge, --fetch-sources only to fetch repos
sagemed-cli evaluate package --config <FILE> [--out <DIR>] [--title "<TEXT>"]
sagemed-cli evaluate convert-paper --paper-inventory <FILE> --formal-inventory <DIR> --output <FILE>
```

Stages: `inventory → sources → static → hit-review → judge-input → evidence → judge → labels → card-review → taxonomy → cards → results`. `evaluate` never auto-installs, saves agents, or promotes entries to `formal`.

## 5. Known Failure Modes & Exact Fixes

| Symptom | Root Cause | Required Action |
|---|---|---|
| `parseTrailingJson` returns logger object | `stderr` contains `{"level":"info",...}` | Parse `stdout` only and skip objects where `level !== undefined` |
| Draft appears empty despite `status: "produced"` | Entries live in `draft.receipt.entries` | Check `draft.receipt.entries \|\| draft.proposal.entries \|\| draft.entries` |
| Python adapter dropped during `E04` admission | Draft receipt lacks `entry.id` | Read assigned ID from `build.components[i].entryId` / `build.formalEntryIds` |
| `unknown or ambiguous check role skill:user/added/...` | Single-entry draft passed `--checks ID=FILE` | Pass `--checks FILE` directly when `entries.length === 1` |
| `现有安装器无法绑定该目录或命令` (`setuppy-cli`) | Installer rejects `setuppy-cli` | Skip `setuppy-cli` entries honestly |
| `missing Python module ...` | Isolated Python venv lacks third-party package | Keep isolation; supply reviewed lock via `DSH_MED_PYTHON_WHEEL_STORE` / lock or leave as `E02` |
| `No compatible Python interpreter (>=3.13,<3.15)` | Upstream requires newer Python than host | Set `DSH_MED_PYTHON` to compatible interpreter or leave as `E02` |
| `Entry writer is busy: .../.draft.lock` | Prior timed-out run left lock file | Do **not** delete the lock; retry cleanly in a fresh isolated sandbox |
| `Intake refuses symlink` / `requires bounded regular file` | `loadGeneratedComponentsGraph()` rejects symlinks and directories | Pass the realpath to `relations.json` directly |
| Upstream `SKILL.md` skipped in `--type cli` mode | Repo has no CLI/Python entrypoints | Retry `--type skill` to trigger deterministic `tryImportPinnedSkill()` |

## 6. Mandatory Post-Update Verification

Run after any update to `generated_components/` (and verify zero secret matches in any added files):

```bash
cd /path/to/Sage-Med-Harness/generated_components && sha256sum -c SHA256SUMS --quiet

node --input-type=module -e "
import fs from 'node:fs';
import { loadGeneratedComponentsGraph } from '/path/to/Sage-Med-Harness/dist/core/graph/generated-components-graph.js';
const g = await loadGeneratedComponentsGraph('/path/to/Sage-Med-Harness/generated_components/relations.json');
const m = JSON.parse(fs.readFileSync('/path/to/Sage-Med-Harness/generated_components/manifest.json', 'utf8'));
if (m.relationsGraphDigest !== g.digest || m.counts.formalEntries !== g.snapshot.formalEntries) {
  throw new Error('manifest.json out of sync with relations.json');
}
console.log({ formalEntries: g.snapshot.formalEntries, byType: g.snapshot.byType, totalRelations: g.counts.totalRelations, digest: g.digest });
"
```

Keep `domain_resources/` and `runtime_controls/` sub-checksums verified whenever those subdirectories change (`cd domain_resources && sha256sum -c SHA256SUMS --quiet`, `cd ../runtime_controls && sha256sum -c SHA256SUMS --quiet`).
