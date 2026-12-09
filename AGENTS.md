<!-- LOCKED: false -->
# AGENTS.md

Read `docs/architecture.zh.md` before changing catalog schemas, adapters, writers, or installation metadata. It also defines product scope and tradeoffs: prioritize the complete discover/use/create/improve/reuse path, reuse mature suitable tools, and keep maintenance-only capabilities under `sagemed-cli-dev` rather than adding duplicate user flows or CLI backends.

## Scope

- This repository owns a static biomedical DSH plugin catalog, maintainer-side conversion tooling, and a local CLI with an opt-in, contract-bound DSH workflow.
- The workflow requires an explicitly named DSH Profile. Its configuration attestation confirms required MCPs appear in the profile, but does not prove that only selected Entries are exposed or enforce tool permissions. Do not describe it as a security boundary or claim scientific/clinical validity; do not store credentials or process patient data.
- Keep the implementation as one TypeScript package until separate publication or dependency lifecycles require a workspace split.

## Conversion rules

- Pin every upstream source to a full immutable revision.
- Scanning is read-only: never install dependencies or execute upstream code.
- Keep source facts, human policy, generated artifacts, and verification observations in separate files.
- Use source-specific adapters. Do not introduce a universal biomedical adapter or infer licenses, provenance, or runtime permissions.
- Writers produce only documented DSH targets and deterministic byte-for-byte output.
- Generated Skills that call tools must bind to concrete model-visible DSH tool names or an explicit fixed mapping.

## Documentation

- Keep AGENTS.md limited to important, stable project requirements.
- Keep installation implementation details, progress, counts, verification results, and outstanding work in docs/; do not put them in AGENTS.md.

## Catalog rules

- One file under `domain_resources/install/specs/` describes one installable DSH Distribution.
- Generate install commands from structured distribution fields; catalog entries must not contain arbitrary shell commands.
- Record only verification actually performed. Source review, runtime operation, and scientific validation are separate states.
- Do not describe an entry as diagnostic, clinically validated, safe, or treatment-grade without direct evidence.

## Code and tests

- Keep `cli/` organized by layer (`bin/`, `commands/`, `dev-commands/`, `core/`, `scripts/`, `tests/` — see `cli/README.md`).
- Generated-component repair agents edit only their assigned workspace. Do not write repository-root package metadata, Profile patches, host CLI code, shared locks, or transaction files while repairing a component.
- Use ESM TypeScript with strict type checking and explicit discriminated unions.
- Validate YAML, JSON, Git, archive, process, and network inputs at their parser boundaries.
- Reject path traversal, output-root escapes, unexpected symlinks, duplicate IDs, and unpinned release sources.
- Verify deterministic regeneration (`pnpm run build`), the package file allowlist (`npm pack --dry-run`) and the standalone smoke test before publication.
- Keep real network, MCP, and fresh-profile installation checks separate from deterministic unit tests and record their environment.

## Changes

- Keep pull requests source- or feature-focused.
- Update the relevant README, schema documentation and checks together.
- Do not add a server, database, dynamic resolver, recommendation engine, or runtime provisioning framework without a demonstrated static-catalog limitation and an approved architecture change.
