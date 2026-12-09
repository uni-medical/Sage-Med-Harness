<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Shusheng · Qingnang (`sagemed-harness`)

`sagemed-harness` · Version defined in the installed package's `package.json`

The DSH plugin workbench for Sage Med-Harness. Starting from a task inside **My Agents**, search, use, or create biomedical agents: state a requirement → generate a Preset/bundle → install → try it in the current conversation → confirm and save. Same-batch comparison runs only when optimization is explicitly requested; skipping evaluation does not block saving, but un-evaluated agents must never be claimed as validated.

## Capabilities

- **Create**: Orchestrator `qingnang-creator:medical-create` reuses the native conversation, agent loop, model, tools, and permissions; candidates are real `package.json` + `cordis.patch.yml` bundles that may include tool source and pinned dependencies.
- **Use**: Once generated and installed, invoke via `run_task` in the current conversation; results return inline and feedback can drive the next candidate. Ordinary usage is not paired evaluation.
- **Optimize**: When explicitly enabled, runs up to 3 candidate attempts by default under a fixed comparison task, model, and evaluation rubric, modifying relevant parts by root cause and stopping under the selected rule when gains plateau.
- **Save**: `publish` requests explicit confirmation before adding an agent to **My Agents**.
- **Ecosystem**: Reuses original SageMed CLI commands via `med_cli`; component catalog, capability atlas, and quality cards can be browsed offline. Task-selected Skills, supported CLIs, and npm/PyPI stdio MCPs can be assembled into an agent and tried live in the current conversation ([integration & verification details](docs/medical-creator.md#装配生态组件)).
- **Materials**: Accepts explicit text or binary files, recording hashes and raw input snapshots; revised versions can link back to task feedback.

See [docs/medical-creator.md](docs/medical-creator.md) for full details, minimal cases, and limitations.

## Requirements

- Node.js `>= 24.9`
- DSH Harness `>= 0.2.2-alpha.2, < 0.2.3-0` (verified on `0.2.2-alpha.2` and `0.2.2-rc.5`; `0.2.3-alpha` is not yet supported)
- Standalone releases bundle the CLI and component catalog, enabling offline search immediately after install.
- When pointing to an external CLI checkout, set `catalogDir` (catalog queries) and `ecosystemDir` (`med_cli`) in plugin `config` (setting only one shares it for both). The directory must contain a built `dist/bin/sagemed-cli.js` and matching catalog data; reload the plugin after editing config. Missing config returns `DSH_MED_CLI_UNAVAILABLE` without auto-cloning repositories or installing dependencies.
- `ecosystemInstallTimeoutMs` sets the per-install timeout in milliseconds (default `1800000`, range `1000–3600000`); search, install preflight, and dry-run use `ecosystemTimeoutMs` (default `300000`).

## Installation

In DSH Desktop: open **Plugins → Add plugin**, enter `sagemed-harness`, and install. In DSH Web / CLI: `dsh plugin --profile web add sagemed-harness`. You can also pass the absolute path to a local `.tgz` package. After installing, open the **Sage Med-Harness** workbench in the sidebar; actual install results and any missing native services are surfaced directly. See [docs/install.md](docs/install.md) for cross-machine setup and `config` examples, and [docs/ecosystem-release.md](docs/ecosystem-release.md) for monorepo build and release layout.

```sh
# Install locked dependencies and pack in this directory
npm ci --ignore-scripts --legacy-peer-deps
npm pack --ignore-scripts
```

## Release Notes

See `docs/release-*.md` (such as [0.9.9](docs/release-0.9.9.md) and [0.9.0](docs/release-0.9.0.md)) for per-version changes and verification boundaries. Verification records apply only to their respective version; installation, task trial, paired comparison, and medical validation are tracked separately. Arbitrary plugin code or shell execution has no process-level isolation guarantee; verify host/UI extensions in an isolated Profile.

## License

First-party plugin code and documentation are licensed under [MIT](LICENSE) (DSH-Med contributors). The root repository's CLI and catalog are CC0-1.0. Upstream licenses for DeepSeek skills, Acorn, and catalog metadata are listed in [NOTICE](NOTICE); catalog entries do not alter third-party component licenses or terms of service.
