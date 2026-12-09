<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Single-Manifest Meta Harness

This module turns host-agent choices into a versioned manifest and assembles a real DSH Bundle/Profile. See the [Meta Harness guide](../../../docs/metaharness.md) for the full end-to-end workflow.

Harness operations live under `metaharness`: list harnesses with `list`, inspect one with `show --id ID`, and attach capabilities with `edit --add-entry ID` (combinable with mechanism patches in a single revision). Ecosystem capability search reuses top-level `search`, and Entry/material/API inspection continues to use top-level `inspect`. Paper-based generation uses `create draft --paper FILE`. The legacy `metaharness edit add` entry point remains compatible and shares the same draft and review workflow.

```mermaid
flowchart LR
  CLI["CLI and persistent plugin"] --> G["generate and guidance"]
  G --> M["manifest validation"]
  M --> S["store version control"]
  CLI -->|"create draft --paper"| P["CLI model analyzes 4D evidence and generates per dimension"]
  P --> D["Frozen draft and nextActions"]
  D --> A["DSH host agent review"]
  A -->|"--feedback"| D
  A -->|"--accept"| V["CLI registration and real admission"]
  V -->|"Formal"| G
  CLI -->|"show / list / edit"| S
  S --> Q["review four mechanisms and acceptance thresholds"]
  Q --> R["runtime assembly and SDK execution"]
  S --> L["Local lock checks holder process and children"]
  L --> R
  R --> V2["Phase-by-phase verification of calls and returns"]
  V2 --> F["feedback aggregates participation, rules, and efficiency"]
  F --> A2["DSH host agent decides revise or stop"]
  A2 -->|"Real edit and re-evaluation"| S
  A2 -->|"stop"| END["Deliver output and unresolved items"]
  F --> E["Ecosystem feedback and failure isolation"]
```

`manifest.ts` validates manifests and pre-run evaluations, `store.ts` manages revisions and invalidates stale evaluations, `guidance.ts` provides mechanism and completion guidance, `runtime.ts` assembles and records execution, `review.ts` summarizes efficiency facts and validates decisions, and `feedback.ts` persists bidirectional feedback and linked revisions. `settings.ts` stores only credential references; `cli.ts` and `plugin.ts` share the same CLI implementation.

`run` requires a complete review, and `feedback --decision-file` explicitly chooses whether to revise or stop. Feedback can only be submitted after a run completes. Only finished runs may be recorded as `pass`; when output is truncated, completed portions may be preserved under `partial`. `run --after-run` validates real changes and enforces at most one revision round. Without an explicit decision, only pending feedback is saved — the CLI never edits YAML automatically or adds a hidden decision model. Main Profile compaction and completion settings are independent from sub-Harnesses. Long tool results are written to full files, returning a summary and locator path.

`participation.ts` enumerates all selected environment and mechanism components from a pinned revision and verifies them phase by phase against raw DSH calls and returns. Unspecified components default to on-demand observation. Skills match native return payloads and actual install directories, while standalone tools match registered names. Mechanisms, MCPs, or CLIs without attributable calls can be checked with independent rules for observable behavior. The host submits a boolean checklist bound to the run ID via `feedback --evaluation-file`. A pass can be recorded only when both the primary endpoint and all required components are satisfied.

`field-rules.ts` powers `run --field-rules` on demand. It checks designated delivery fields against pinned-hash JSON source records, exact scopes, and bounded operations. `verify` reuses the native session's single output-revision budget, while `apply` writes explicitly declared computed values. Raw DSH events and run receipts distinguish drafts, rule hits, and final delivery, and linked reruns preserve the original rules and material summaries.

Interrupted assemblies can be retried with the original `assemble` command. On Linux systems with `flock`, the CLI verifies that the lock-holding process has exited and waits for still-writing child processes to release the lock. Legacy locks containing only a PID verify the holder first.

Mechanism components remain `dsh-plugin` entries that declare purpose and replacement scope via `harness.role` / `replaces`. `entry-harness.ts` provides shared boundary validation, `entry-add-paper.ts` freezes source materials, and `generated-plugin-probe.ts` launches a real DSH instance to run mechanism self-checks. `generate.ts` places Entries by role, and `runtime.ts` installs both component classes together before applying task parameters last. Feedback leaves it to the host to add components or revise the composition.

`entry-add-mechanisms.ts` analyzes four-dimensional evidence from PDFs or other text and generates one standalone Plugin Entry per supported dimension. Each receipt is independently bound to its materials, draft previews use dimension prefixes, and `mechanisms` returns evidence, gaps, and generated outputs. Explicit `--role` and existing module imports stay on the single-role path. Batch outputs are saved to full files by `plugin.ts`, with summaries retaining draft identity, four-dimensional status, and review actions.

Draft review hints are shared by both guidance and command results. `entry-add-draft.ts` uniformly derives status, summaries, and `nextActions`, while `entry-edit-cli.ts` only parses review actions. `--feedback` reuses the generation pipeline to produce child drafts, and paper improvements read the previous round's source code. `completed` and `ready` remain distinct, and unknown production states halt automatic continuation.
