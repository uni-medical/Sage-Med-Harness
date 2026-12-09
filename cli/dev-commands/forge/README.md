<p>
  <img src="https://img.shields.io/badge/Language-English-2f6f5e?style=flat-square" alt="English" />
  <a href="README.zh.md"><img src="https://img.shields.io/badge/%E5%88%87%E6%8D%A2%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-426f9b?style=flat-square" alt="中文" /></a>
</p>

# Python / CLI to DSH Bundle: Forge v1

## What Problem It Solves

`forge` packages a Python script, Python module, or local CLI with an explicit invocation interface into an npm Bundle installable via `dsh plugin add`. It never asks an LLM to guess CLI flags and never executes upstream code during scanning.

In one sentence: a maintainer writes a `forge.json` spec, Forge generates the Bundle and publishes it to npm after verification, and users install the Bundle and explicitly run `setup` once.

## Minimal Example

```bash
pnpm install
pnpm run build
sagemed-cli-dev forge build docs/examples/python-echo/forge.json --out out/python-echo
sagemed-cli-dev forge verify out/python-echo --runtime
```

Install the generated Bundle as follows:

```bash
dsh plugin --profile biomedical add ./out/python-echo
dsh plugin --profile biomedical exec python-echo-provider setup
dsh plugin --profile biomedical exec python-echo-provider doctor
```

`npm install` never downloads Python dependencies behind the scenes. `setup` is an explicit, visible step that returns a direct error on failure.

## GitHub Release Source Adapter

The GitHub Release Adapter is not a sixth Runtime Adapter. It maps platform assets from a pinned GitHub Release into an existing `binary-cli` or `archive-cli` spec, and those two adapters handle installation. Typical usage is a single command:

```bash
sagemed-cli-dev forge github medtool.json
```

By default it writes to `out/medtool/`, always producing `release.json`, `release-source.json`, `forge.json`, and `bundle/`. `--install` adds a fresh DSH installation, plugin module import, `setup`, `doctor`, and live smoke verification. `--out` changes the output directory, and `--release` replays a pinned snapshot offline in CI.

`medtool.json` explicitly declares `owner/repository`, `tag`, runtime type, platform matrix, asset filenames, and executable path. By default the adapter queries the public GitHub API for the tag and enforces:

- API `tag_name` must exactly match the recipe; drafts are rejected, and prereleases must be explicitly allowed.
- Each asset filename must match exactly once, have state `uploaded`, and stay within runtime size limits.
- Download URLs must belong strictly to the declared GitHub repository, tag, and asset filename.
- Prefers the API `sha256:` digest; when an older release lacks a digest, the recipe must supply SHA-256 explicitly, and when both exist they must match.
- Preserves raw `release.json` and writes `forge.json` and `release-source.json` separately so source facts never mix into execution configuration.

Network fetches are capped at 30 seconds and 2 MiB, and never read a GitHub token. To update a version, a maintainer bumps the tag in the recipe, re-runs the command, and reviews snapshot diffs.

## Five Runtime Adapters

### Python

- `entrypoint.kind: "script"`: copies a regular Python file inside the spec directory into the Bundle.
- `entrypoint.kind: "module"`: installs strictly pinned requirements inside an isolated environment and invokes via `python -m`.
- Each provider and runtime hash gets its own venv: `$DSH_HOME/providers/<provider>/<hash>/venv`.
- Requirements accept only `name==version`; v1 rejects version ranges, Git branches, or arbitrary install commands.

### npm CLI

- Registry sources must declare an exact `name` and `version`; `^`, `~`, tags, and Git branches are rejected.
- Local `.tgz` archives must reside inside the spec directory with a declared SHA-256; Forge verifies the hash before copying into the Bundle.
- `setup` installs into a provider-private `npm/` directory without touching global npm or using Windows `.cmd` shims.
- npm lifecycle scripts are unconditionally disabled; packages relying on install scripts fail explicitly in v1.
- Post-install verification checks package name, version, bin name, and real bin path, recording the `package-lock.json` digest in the receipt.

### Binary CLI

- A Bundle may declare multiple `win32/linux/darwin × x64/arm64` artifacts, at most one per platform.
- Local files must reside inside the spec directory and must not be symlinks; Forge verifies SHA-256 before copying into the Bundle.
- Remote files allow only HTTPS URLs without embedded credentials and are downloaded during explicit `setup`.
- `maxBytes` and `downloadTimeoutMs` must be declared in the spec; responses without `Content-Length` are metered while streaming and aborted if exceeded.
- Missing platform artifacts, hash mismatches, or HTTPS downgrade redirects fail immediately.
- Outputs land in a provider-private `binary/` directory, POSIX sets the executable bit automatically, and the receipt records platform, source, and relative path.
- Handles single executable files only; does not extract zip/tar archives or install system libraries.

### External CLI

- v1 wraps only commands already installed on the host machine.
- Forge generates and installs the DSH Bundle without claiming that the external command is isolated.
- Install receipts explicitly record `isolation: external-command`.
- Does not copy, download, or extract files; zip remains a separate future format.

### Archive CLI

- v1 supports `tar.gz` only, avoiding mixed zip path/link semantics.
- Source, platform matrix, HTTPS, SHA-256, download size, and timeout rules match Binary CLI.
- `stripComponents` is declared explicitly; extracted `executable` uses a relative POSIX path.
- Before extraction, all entries are inspected: only regular files and directories are allowed; absolute paths, `..`, backslashes, colons, symlinks, hard links, device nodes, and path collisions are rejected.
- Accumulates `maxExtractedBytes` from tar entry sizes and confirms `executable` exists after stripping.
- Extracts into a staging directory first, checks `executable` realpath and file type, then atomically swaps into `archive/`.
- Because Archive Bundles rely on a pinned tar parser, full runtime verification uses `verify --install --runtime`.

## How Tool Arguments Map to `argv`

Each tool explicitly declares parameters and argv fragments:

- `literal`: fixed argument.
- `positional`: positional argument.
- `option`: e.g. `--count 2`.
- `flag`: appends `--uppercase` when boolean is `true`.

Forge constructs an `argv` array directly rather than a shell string, so spaces and special characters in arguments cannot inject extra commands.

See a complete example in [`docs/examples/python-echo/forge.json`](../../../docs/examples/python-echo/forge.json).

## What Verification Actually Checks

`verification-report.json` records five separate dimensions:

1. `conversion`: spec validated and deterministic fixed-path writer completed.
2. `artifact`: file allowlist check and `npm pack --dry-run`.
3. `install`: passes only with `--install` after installing into a temporary fresh Profile, merging config, and importing the installed Cordis module; missing host dependencies fail directly.
4. `runtime`: passes only with `--runtime` after completing isolated `setup` and a real smoke call.
5. `scientific`: never flips to pass from technical smoke tests; scientific validity requires independent benchmarks or human review.

On Windows, `--install` locates the globally installed `@deepseek-ai/dsh/lib/bin.js` directly instead of invoking `dsh.cmd` through a shell. For a development DSH checkout, set `DSH_FORGE_DSH_ENTRY` to the built JavaScript CLI entry point.

## Intentional Non-Goals in v1

- Does not auto-infer CLI arguments or tool schemas.
- Does not execute upstream install scripts to "discover" interfaces.
- Does not support arbitrary shell provisioning commands or npm lifecycle scripts.
- Does not manage Conda, CUDA, OCI, workflows, or laboratory instruments.
- Does not equate "runs cleanly" with "clinically or scientifically valid".
