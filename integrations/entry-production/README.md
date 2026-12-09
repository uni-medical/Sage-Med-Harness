<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Local Entry Production Service

This integration deploys the upstream Entry production, in-pool checking, and required dependencies inside this repository for legacy `entryedit add` workflows. Source provenance: `uni-medical/awesome-dsh-med-plugin` at `first-principles-architecture@c8760faedacd6f2af0c6072020838c4d4fa89dde`. It preserves the original input protocol, 15-field Entry format, isolated artifact pool, pinned references, live runtime checks, and labeling workflow.

Only required service dependencies were migrated (without upstream histories, datasets, or run artifacts). Source path rewrites and deployment adaptations are documented in `provenance.json`. The service shares this repository's installed Node.js, `tsx`, and catalog implementation with no duplicate dependency tree.

```mermaid
flowchart LR
    CLI["CLI add session"] --> API["Local HTTP service"]
    API --> M["Material fetch and raw archive"]
    M --> L["DeepSeek Flash1017 field extraction"]
    L --> P["Isolated artifact pool"]
    P --> Q["Pinned references and deployed runners"]
    Q --> A["Available list after checks and labeling"]
```

## Legacy CLI Planning Endpoint

The legacy four-file CLI workflow submits `{input:{operation:"metaharness",stage:"decompose"|"assess"|"review",context:{...}}}` to `/entries/research`. The service invokes `harness.ts` for task decomposition, candidate coverage assessment, or adoption review, archiving requests and model receipts under `research/harness-*/` in the artifact pool.

## Startup & Connection

Run from the repository root using the installed Node.js and development dependencies:

```bash
source ~/.dsh/.env
export NODE_USE_ENV_PROXY=1
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"
npm run entry:serve -- --config integrations/entry-production/config.json
```

Local secrets live outside the repository in `~/.dsh/.env` (`chmod 600`) as `export DEEPSEEK_API_KEY=...`; service configs and logs never store credentials. Sourcing it exposes the key only to the current shell and child service process. Press Ctrl-C to stop the service, and avoid binding the same port twice (PID stored in `runs/entry-production/service.pid`). Restart the service after machine reboots.

From another terminal:

```bash
export DSH_MED_ENTRY_API_URL=http://127.0.0.1:8093
export NO_PROXY="127.0.0.1,localhost,${NO_PROXY:-}"
curl --noproxy 127.0.0.1 --fail --silent --show-error "$DSH_MED_ENTRY_API_URL/entries/available"
```

This queries service pool artifacts directly; standard catalog `search` queries only registered catalog Entries. An initial `{"entries":[]}` response is normal for an empty pool and does not imply EpiGuard tools have been produced, verified, or installed.

## Configuration & Boundaries

`config.json` listens on `127.0.0.1:8093`, targets `https://api.deepseek.com`, and requests official `deepseek-flash`. Before calling, verify the [official model mapping](https://api-docs.deepseek.com/quick_start/pricing/) for current Flash1017, disable thinking mode, and log actual usage. Endpoint and requested model are bound into check receipts; changing either invalidates prior receipts. Model names and mappings do not attest internal weight digests.

- `readRoots` exposes only `runs/epiguard/`; materials frozen into text by the CLI are passed through the original protocol. Artifacts live in `runs/entry-production/pool/` (gitignored), strictly separated from the official catalog (`domain_resources/`) and runtime inventory (`runtime_controls/`).
- `programs` defaults to empty: the service can read materials and produce draft Entries, but artifacts without real runners cannot promote to available. Requirements or guidelines never automatically become collectors, prediction code, model weights, or execution proof. The unified research endpoint currently reads live sources and generates API Skills; no real Paper2Agent conversion host is pre-deployed (see below).

## Verification & File Index

```bash
node node_modules/typescript/bin/tsc -p integrations/entry-production/tsconfig.json
node --import tsx --test integrations/entry-production/transport.test.mjs \
  integrations/entry-production/upstream/packages/entry-intake/producers/tests/entry-service.test.ts \
  integrations/entry-production/upstream/packages/entry-intake/producers/tests/entry-write.test.ts
```

Offline check stubs do not represent live production quality, and EpiGuard forecasting is not exercised by these unit checks.

| File | Purpose |
| --- | --- |
| `config.json` | Local service, material scope, isolated pool, and model endpoint config (no secrets) |
| `provenance.json` | Pinned upstream revision, file digests, and path/deployment adaptation notes |
| `upstream/` | Upstream service and required dependencies preserving original source structure |
| `transport.test.mjs` | Gateway routing, pinned model, credential scope, and rejection tests |
| `tsconfig.json` | Typecheck config for the service and static dependencies |

## Unified Research, Generation & Adoption

`main.ts` serves as the deployment entry point, reusing the production service, model, credentials, and isolated pool while exposing `POST /entries/research` with `{input:{query,feedback,existingEntries?}}`. When candidates exist, the model evaluates coverage and returns a composition plan citing only retrieved IDs; otherwise, research fetches live sources via search, paper metadata, and public HTTPS readers, archiving originals, summaries, model receipts, and results under `runs/entry-production/pool/research/<id>/`. External materials are treated strictly as data and cannot modify deployment config or execute arbitrary shell commands.

The public API route validates a small real JSON sample and generates a `SKILL.md` bound to fixed CLI API calls; credentialed APIs are explicitly marked pending configuration and never claimed as verified. Candidates remain drafts until explicitly adopted by the user, and rejection reasons feed into subsequent research rounds.

```mermaid
flowchart LR
  Q["Query and prior rejection reasons"] --> R["Search papers and fetch articles"]
  R --> A["API config spec and fixed calls"]
  R --> P["Real Paper2Agent host"]
  A --> S["Skill and archived materials"]
  P --> S
  S --> U["Final user decision"]
  U -->|"Adopt"| I["User collection"]
  U -->|"Reject with reason"| Q
```

## Research Failures & Continuation

Research runs share a 240-second deadline so the CLI always returns a clear outcome. Transient model/GET network failures, rate limits, and server errors retry at most once; HTTP 400 errors are not blindly retried. Redacted retry reasons are archived. Coverage contradictions, invalid members, or malformed final JSON are repaired at most once, preserving real gaps and surfacing unverified items as `limitations`.

Public APIs require real fetched sources and direct verification of a small JSON sample; failed fetches, HTML error pages, or empty samples never count as success. Failure reasons stay attached to the draft for inspection and continuation; updates to service source require restarting the running process.

## Paper2Agent Host Adapter Convention

[Official Paper2Agent](https://github.com/jmiao24/Paper2Agent) requires a coding-agent host capable of running Skills, shell commands, and parallel specialists. Deployers must install the official repo, its Skills, and a Python environment themselves. This repository does not bundle a deployed `/convert` host; when research selects the paper route, gaps remain explicit and ordinary LLM wrappers are never misrepresented as Paper2Agent outputs.

This service can connect to a real Paper2Agent host configured under `paper2agent`. The `/convert` contract below is a project adapter convention (not an official Paper2Agent HTTP API):

- **Request**: paper URL, repository, pinned 40-char commit revision, original query, feedback, and output-directory hint. The host uses its own isolated workspace and never treats the hint as arbitrary local write authorization.
- **Response**: `{materials:[{filename,content}],tools:[{name,type:"mcp"|"cli",invocation}],receipt:{generator:"paper2agent",status:"generated",...}}` with concrete tool artifacts, explicit CLI/MCP types, and fixed invocation mappings. Outputs remain Candidate awaiting user adoption; conversion receipts never imply scientific or clinical validity.
- **Auth**: token must reside in the service process environment; personal config stores only the variable name (`PAPER2AGENT_TOKEN`).

Key modules: `intake.ts` (unified research and Skill wrapping), `intake.test.ts` (offline orchestration checks), `main.ts` (service entry point), and `cli/commands/inspect/api-config-cli.ts` (personal API config and invocation CLI in the main package).

## Historical Notes (2026-11)

- **Entry reuse, feedback search & partial coverage**: `/entries/research` supports internal `operation=entry-search` returning refined search queries from prior feedback so the CLI executes local search directly. Assessments allow `sufficient=false, relevant=true` with explicit `gaps`, distinguishing `coverageGaps` from blocking `missing` items. Relevance judgments never replace installation or domain verification.
- **Incremental `metaharness` assessment**: `assess` accepts `selected` and `previousSteps` to incrementally supplement capabilities, returning `gaps`, `continueSearch`, `nextQuery`, and explicit `replacements` with old/new IDs and reasons while preserving real gaps.
