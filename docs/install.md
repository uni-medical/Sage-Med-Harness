# Install Sage Med-Harness

English · [中文](install.zh.md)

Install **Sage Med-Harness** in DSH Desktop to use medical components and create reusable agents through conversation. You can also use [sagemed-cli](#install-the-cli) independently.

## Install the agent workbench

### Online installation

DSH can install plugins from npm by entering a package name in **Plugins → Add plugin**. The workbench is published as **`sagemed-harness`**:

```bash
dsh plugin --profile web add --config.package-import-method=copy sagemed-harness
```

If you use multiple profiles on one machine, use the copy option above when installing into a new profile. For a local package, replace `sagemed-harness` at the end of the command with the absolute path to the `.tgz` file. Copying keeps pnpm from hard-linking the workbench entry file across profiles. Adding or removing a hard link changes the file’s `ctime`, which can trigger a DSH hot reload and return another workbench to the home screen.

This option applies to one installation. If existing profiles share hard links, finish pending approvals and close the affected workbenches before upgrading or removing a profile. DSH controls how the Desktop interface installs plugins.

If you receive a `.tgz` and its `.tgz.sha256` file, keep them together and run `sha256sum -c <checksum-file>` from that directory before installing. Release candidates can share a filename, so use the checksum supplied with that specific archive.

`npm install -g sagemed-cli` installs only the standalone CLI, not the workbench.

### Local installation package

**Standalone workbench package:** in a compatible version of DSH, open **Plugins → Add plugin**, enter the absolute path to the standalone `.tgz`, install it, and reload as directed. Workbench search uses the included CLI and catalog by default; no separate CLI installation or directory setting is needed. Existing `catalogDir` and `ecosystemDir` settings that point at a working CLI take precedence; one that points at a CLI too old for this plugin is automatically replaced by the bundled CLI with a notice in the host log. Remove those overrides to use the bundled runtime unconditionally. Download the `.tgz` with `npm pack sagemed-harness`.

**Upgrading from a version before 0.10.0:** older releases required a manual `catalogDir` for search. The new package ships its own CLI; removing that setting is recommended. Leaving it in place is also safe — the plugin recognises an old directory and falls back to the bundled CLI.

**Split ecosystem bundle:** if your archive contains separate `plugin/` and `dsh-med/` directories, extract it and follow these steps to connect the external catalog:

1. **Install the plugin:** in DSH's sidebar, open **Plugins → Add plugin**. Enter the **full absolute path** to the `.tgz` file inside the bundle's `plugin/` directory, then install and enable it.
2. **Connect the catalog:** in DSH Creator mode, ask the agent: “Set `catalogDir` on the Sage Med-Harness plugin row `qingnang-creator` to `D:/SageMed/dsh-med`.” Replace the example with the **full absolute path** of your bundle's `dsh-med/` directory. Leave `ecosystemDir` empty to use the same directory.
3. **Start a task:** follow the installation receipt to reload; restart Harness if requested. Open **Sage Med-Harness** in the sidebar and describe your task in the workbench.

The ecosystem bundle includes the CLI, catalog, and production dependencies. No separate pnpm installation or source build is required. Keep the extracted `dsh-med/` directory available to the plugin.

<details>
<summary>Manual configuration and upgrades</summary>

You can also use DSH's **Settings → Open configuration file** to set `config.catalogDir` on the current Profile's `qingnang-creator` plugin row. The plugin currently has no dedicated directory configuration form.

For an existing installation, use the upgrade flow available in your DSH plugin manager. Older managers may require uninstalling and reinstalling; record your directory configuration before upgrading.

</details>

<details>
<summary>Ask DSH to install it</summary>

Send this in DSH Creator mode, replacing the placeholders with your actual paths:

> Install “the absolute path to the plugin package.tgz” using the native plugin manager and enable Sage Med-Harness. Set its catalogDir to “the absolute path to the extracted dsh-med directory”. Check the installation receipt and tell me if a restart is needed.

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

[sagemed-cli](https://www.npmjs.com/package/sagemed-cli) is available on npm. Requires **Node.js 24.9+ and npm**:

```bash
npm install -g sagemed-cli
sagemed-cli search "PubMed literature search" --limit 2
dsh-med catalog validate
```

Use the same install command to upgrade from older versions. See the [0.2.0 release checks](cli.md) for the historical 0.2.0 archive identity and verified results.

Before running agent tasks, configure the model and standalone runtime using the [Meta Harness setup guide](metaharness.md#getting-started).

<details>
<summary>Installation troubleshooting</summary>

- **PowerShell blocks the script:** use `npm.cmd` and `sagemed-cli.cmd`.
- **Command not found:** open a new terminal and check npm's executable directory is on PATH.
- **Installation directory is not writable:** user components and drafts are stored under `~/.dsh-med/user-inventory` (override with `DSH_MED_USER_INVENTORY`). If global npm install lacks permissions, install locally in your project and run via `npx --no-install sagemed-cli`:

```bash
npm install sagemed-cli
npx --no-install sagemed-cli search "PubMed" --limit 5
```

</details>

### Keep local installation records together

Before a batch, set `DSH_MED_USER_INVENTORY` and `DSH_MED_FORMAL_INVENTORY` to separate subdirectories of one private directory, such as `$PRIVATE/inventory` and `$PRIVATE/formal`. Use the same paths when resuming. After `create build`, `installation.file` points to the [installation snapshot](schemas/paper-install.schema.json) for generated components that passed this build. See [Python dependencies and verification](cli.md#create-a-cli-from-python-source).

For reviewed Python downloads, the installer checks the size limits and SHA-256 in the staging directory. If verification fails, it waits for the file to close and removes only the file it created. If the name is already in use, the existing file stays intact. Check the staging directory for name conflicts, write permissions or insufficient disk space. These errors stop the download without a network retry. A GitHub release redirect that does not match the recorded asset is rejected on the first request.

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
| Workbench plugin | 0.1.5 supports Harness 0.2.2-alpha.2 through 0.2.3-alpha.4 and 0.3.0-alpha.1 through 0.3.0-rc.2 with the native tool registry |
| Standalone CLI tasks | Match DSH CLI and SDK versions. See [setup (Chinese)](metaharness.zh.md#开始使用) |

These environments are configured independently. CLI `--runtime` points to the DSH installation, not the component catalog. Workbench installation may fetch js-yaml from npm. Creation and execution use your configured model; external components connect to their services as needed.

Automated validation covers Windows, Linux, macOS Intel and macOS Apple Silicon for CLI build/typecheck, offline/platform suites and online component install/invoke/reinstall/uninstall. Standalone package assembly and local catalog smoke have also passed on Ubuntu, Windows and macOS. Isolated workbench UI acceptance was performed on Windows; per-OS desktop UI acceptance is not claimed. Component scoring requires a separate [optional evaluation engine](evaluate.md).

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

For a local transfer of the paper plugins, add `--formal-inventory <absolute-source-formal-directory>` to the same command. The release tool checks the source index, artifacts, and admission evidence against the paper catalog and writes a separate `paper-formal-transfer.tar.gz` to the output directory. Extract it, run its `verify.mjs`, and use its `formal-inventory/` directory to install by Entry ID. The workbench uses the Formal inventory scoped to the current Profile. The transfer includes frozen paper materials for authorized local handoff. [Formal inventory installation guide (Chinese)](metaharness.zh.md#85接收并安装正式集合)

</details>

[CLI guide](cli.md) · [Tasks and reusable agents](metaharness.md) · [Licenses](licenses.md)
