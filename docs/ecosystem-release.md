# Install SageMed Harness

Install **Shusheng Qingnang** in DSH Desktop to use medical components and create reusable agents through conversation. You can also use [sagemed-cli](#install-the-cli) independently.

## Install the agent workbench

### Online installation

DSH can install plugins from npm by entering a package name in **Plugins → Add plugin**. The workbench will be published as **`sagemed-harness`**:

```bash
dsh plugin --profile web add sagemed-harness
```

**Workbench status: not yet on npm.** `sagemed-harness` is the planned name for the first public release; until then use the local package below. `npm install -g sagemed-cli` installs only the standalone CLI, not the workbench.

### Local installation package

**Standalone workbench package:** in a compatible version of DSH, open **Plugins → Add plugin**, enter the absolute path to the standalone `.tgz`, install it, and reload as directed. Workbench search uses the included CLI and catalog by default; no separate CLI installation or directory setting is needed. Existing `catalogDir` and `ecosystemDir` settings that point at a working CLI take precedence; one that points at a CLI too old for this plugin is automatically replaced by the bundled CLI with a notice in the host log. Remove those overrides to use the bundled runtime unconditionally. **A public download is not available yet.**

**Upgrading from a version before 0.10.0:** older releases required a manual `catalogDir` for search. The new package ships its own CLI; removing that setting is recommended. Leaving it in place is also safe — the plugin recognises an old directory and falls back to the bundled CLI.

**Split ecosystem bundle:** if your archive contains separate `plugin/` and `dsh-med/` directories, extract it and follow these steps to connect the external catalog:

1. **Install the plugin:** in DSH's sidebar, open **Plugins → Add plugin**. Enter the **full absolute path** to the `.tgz` file inside the bundle's `plugin/` directory, then install and enable it.
2. **Connect the catalog:** in DSH Creator mode, ask the agent: “Set `catalogDir` on the Shusheng Qingnang plugin row `qingnang-creator` to `D:/SageMed/dsh-med`.” Replace the example with the **full absolute path** of your bundle's `dsh-med/` directory. Leave `ecosystemDir` empty to use the same directory.
3. **Start a task:** follow the installation receipt to reload; restart Harness if requested. Open Shusheng Qingnang and describe your task in the workbench.

The ecosystem bundle includes the CLI, catalog, and production dependencies. No separate pnpm installation or source build is required. Keep the extracted `dsh-med/` directory available to the plugin.

<details>
<summary>Manual configuration and upgrades</summary>

You can also use DSH's **Settings → Open configuration file** to set `config.catalogDir` on the current Profile's `qingnang-creator` plugin row. The plugin currently has no dedicated directory configuration form.

For an existing installation, use the upgrade flow available in your DSH plugin manager. Older managers may require uninstalling and reinstalling; record your directory configuration before upgrading.

</details>

<details>
<summary>Ask DSH to install it</summary>

Send this in DSH Creator mode, replacing the placeholders with your actual paths:

> Install “the absolute path to the plugin package.tgz” using the native plugin manager and enable Shusheng Qingnang. Set its catalogDir to “the absolute path to the extracted dsh-med directory”. Check the installation receipt and tell me if a restart is needed.

Installation uses the native `plugin_manager` action `install_bundle`; local package targets must use absolute paths. [Official DSH installation guide](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-plugin-manager/README.md)

</details>

<details>
<summary>Already installed sagemed-cli?</summary>

Use your existing CLI package as the catalog directory:

| CLI installation | Absolute path for `catalogDir` |
| --- | --- |
| Global npm package | `sagemed-cli` under the directory printed by `npm root -g` |
| Local npm package | Your project's `node_modules/sagemed-cli` |
| Ecosystem bundle | `dsh-med` under the extracted directory |

The directory must contain `package.json`, `dist/dsh-med.js`, and `data/`. With only `catalogDir` set, catalog search and the CLI share it. Set `ecosystemDir` separately only when they use different directories.

</details>

## Install the CLI

[sagemed-cli 0.2.0](https://www.npmjs.com/package/sagemed-cli/v/0.2.0) is available on npm. Requires **Node.js 24.9+ and npm**:

```bash
npm install -g sagemed-cli@0.2.0
sagemed-cli search "PubMed literature search" --limit 2
dsh-med catalog validate
```

Use the same install command to upgrade from 0.1.0. See the [0.2.0 release checks](cli-release-0.2.0.md) for the published archive identity and verified results.

Before running agent tasks, configure the model and standalone runtime using the [Meta Harness setup guide (中文)](../README.metaharness.zh.md#开始使用).

<details>
<summary>Installation troubleshooting</summary>

- **PowerShell blocks the script:** use `npm.cmd` and `sagemed-cli.cmd`.
- **Command not found:** open a new terminal and check npm's executable directory is on PATH.
- **Installation directory is not writable:** search records and some drafts currently live inside the package. Install in your project and use `npx --no-install sagemed-cli`:

```bash
npm install sagemed-cli@0.2.0
npx --no-install sagemed-cli search "PubMed" --limit 5
```

</details>

### Offline ecosystem bundle

Extract the complete bundle to a user-writable location. Install the workbench using `plugin/*.tgz`, or run the CLI directly:

```bash
node "/path/to/ecosystem/dsh-med/dist/dsh-med.js" search "PubMed" --limit 5
```

Run `node <extracted-folder>/verify.mjs` to check file integrity. Use a long-path-capable extractor on Windows.

<details>
<summary>Compatibility and runtime requirements</summary>

| Use | Runtime |
| --- | --- |
| Workbench plugin | DSH Desktop's Harness; this version supports **0.2.2-alpha.2 or later** (tested on 0.2.2-alpha.2, 0.2.2-rc.5 and 0.2.3-alpha.3) |
| Standalone CLI tasks | Separately installed **DSH CLI / SDK 0.2.2-rc.2**; see [setup (中文)](metaharness-reference.zh.md#3-安装固定版本的-dsh) |

These environments are configured independently. CLI `--runtime` points to the DSH installation, not the component catalog. Workbench installation may fetch js-yaml from npm. Creation and execution use your configured model; external components connect to their services as needed.

Automated validation covers Windows, Linux, macOS Intel and macOS Apple Silicon for CLI build/typecheck, offline/platform suites and online component install/invoke/reinstall/uninstall. Standalone package assembly and local catalog smoke have also passed on Ubuntu, Windows and macOS. Isolated workbench UI acceptance was performed on Windows; per-OS desktop UI acceptance is not claimed. Component scoring requires a separate [optional evaluation engine](ecosystem-qc.md).

</details>

<details>
<summary>Bundle contents</summary>

| Path | Contents |
| --- | --- |
| `dsh-med/` | CLI, catalog, production dependencies, and public paper-component source |
| `plugin/` | Workbench installation package |
| `release-manifest.json`, `SHA256SUMS` | Versions, provenance, verification records, and file hashes |
| `LICENSES/` | First-party and third-party license notices |

The catalog and quality cards are bundled snapshots. Some paper components contain only public source and evaluation material; entries marked `inventory-required` still need installation artifacts.

</details>

<details>
<summary>Developers: build and package from source</summary>

The CLI is under `src/`, and the plugin under `integrations/shusheng-qingnang/`. Use pnpm 11.22.0:

```bash
pnpm install --frozen-lockfile
pnpm run build
node dist/dsh-med.js --help
```

`npm run release:prepare -- --out <NEW absolute directory>` creates a local ecosystem bundle without publishing or changing a DSH Profile. The old `dsh-med` and `biomed-forge` commands and internal paths remain compatible.

</details>

[CLI guide (中文)](../CLI.zh.md) · [Tasks and reusable agents (中文)](../README.metaharness.zh.md) · [Licenses](ecosystem-licenses.md)
