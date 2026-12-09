/** Supported scalar and collection parameter declarations for generated tools. */
export type ParameterType = 'string' | 'number' | 'integer' | 'boolean' | 'json' | 'array'

/** One model-visible tool parameter. */
export interface ParameterSpec {
  type: ParameterType
  description?: string
  required?: true
  items?: { type: Exclude<ParameterType, 'array'> }
}

/** One safe argv fragment. No fragment is interpreted by a shell. */
export type ArgvPart =
  | { kind: 'literal'; value: string }
  | { kind: 'positional'; argument: string }
  | { kind: 'option'; name: string; argument: string }
  | { kind: 'flag'; name: string; argument: string }

/** One DSH tool backed by the provider process. */
export interface ToolSpec {
  name: string
  description: string
  parameters: Record<string, ParameterSpec>
  argv: ArgvPart[]
  output: 'text' | 'json'
  timeoutMs?: number
}

/** A pre-existing command resolved in the DSH subprocess execution world. */
export interface CliRuntimeSpec {
  kind: 'cli'
  command: string
  prefixArgs?: string[]
}

/** A Python script copied into the generated bundle. */
export interface PythonScriptEntrypoint {
  kind: 'script'
  path: string
}

/** A Python module installed into the provider virtual environment. */
export interface PythonModuleEntrypoint {
  kind: 'module'
  module: string
}

/** Python runtime provisioned into a provider-specific virtual environment. */
export interface PythonRuntimeSpec {
  kind: 'python'
  python: string
  requirements: string[]
  entrypoint: PythonScriptEntrypoint | PythonModuleEntrypoint
}

/** Exact npm registry release used by an isolated JavaScript CLI. */
export interface NpmRegistrySourceSpec {
  kind: 'registry'
  name: string
  version: string
}

/** Local npm tarball whose bytes are pinned before copying into the Bundle. */
export interface NpmTarballSourceSpec {
  kind: 'tarball'
  name: string
  version: string
  path: string
  sha256: string
}

/** JavaScript CLI installed into a provider-specific npm project. */
export interface NpmCliRuntimeSpec {
  kind: 'npm-cli'
  source: NpmRegistrySourceSpec | NpmTarballSourceSpec
  bin: string
}

/** Host combinations accepted by the prebuilt binary adapter. */
export type BinaryPlatform = 'win32-x64' | 'win32-arm64' | 'linux-x64' | 'linux-arm64' | 'darwin-x64' | 'darwin-arm64'

/** Local executable copied into the generated Bundle after hash verification. */
export interface BinaryFileSourceSpec {
  kind: 'file'
  path: string
  sha256: string
}

/** Remote executable downloaded during explicit setup. */
export interface BinaryUrlSourceSpec {
  kind: 'url'
  url: string
  sha256: string
}

/** One prebuilt executable selected for an exact operating system and architecture. */
export interface BinaryArtifactSpec {
  platform: BinaryPlatform
  executable: string
  source: BinaryFileSourceSpec | BinaryUrlSourceSpec
}

/** Standalone executable installed into a provider-specific directory. */
export interface BinaryCliRuntimeSpec {
  kind: 'binary-cli'
  maxBytes: number
  downloadTimeoutMs: number
  artifacts: BinaryArtifactSpec[]
  prefixArgs?: string[]
}

/** One tar.gz artifact selected for an exact host platform. */
export interface ArchiveArtifactSpec {
  platform: BinaryPlatform
  executable: string
  source: BinaryFileSourceSpec | BinaryUrlSourceSpec
}

/** tar.gz CLI extracted into a provider-specific directory after full entry auditing. */
export interface ArchiveCliRuntimeSpec {
  kind: 'archive-cli'
  format: 'tar.gz'
  maxArchiveBytes: number
  maxExtractedBytes: number
  downloadTimeoutMs: number
  stripComponents: number
  artifacts: ArchiveArtifactSpec[]
  prefixArgs?: string[]
}

/** Explicit smoke call used by runtime verification. */
export interface SmokeSpec {
  tool: string
  arguments: Record<string, unknown>
}

/** Maintainer-authored input accepted by the Forge. */
export interface ForgeSpec {
  schemaVersion: 1
  package: {
    name: string
    version: string
    description: string
    license: string
  }
  provider: {
    id: string
    runtime: CliRuntimeSpec | PythonRuntimeSpec | NpmCliRuntimeSpec | BinaryCliRuntimeSpec | ArchiveCliRuntimeSpec
    tools: ToolSpec[]
  }
  verification: {
    smoke: SmokeSpec
  }
}

/** Runtime plan embedded into a generated bundle. */
export interface ProviderPlan {
  schemaVersion: 1
  providerId: string
  runtimeHash: string
  runtime:
    | CliRuntimeSpec
    | BinaryCliRuntimeSpec
    | ArchiveCliRuntimeSpec
    | (Omit<NpmCliRuntimeSpec, 'source'> & {
      source: NpmRegistrySourceSpec | (Omit<NpmTarballSourceSpec, 'path'> & { path: 'artifacts/cli.tgz' })
    })
    | (Omit<PythonRuntimeSpec, 'entrypoint'> & {
      entrypoint: { kind: 'script'; path: 'python/tool.py' } | PythonModuleEntrypoint
    })
  tools: ToolSpec[]
  smoke: SmokeSpec
}

/** Status of one independently meaningful verification layer. */
export interface VerificationLayer {
  status: 'passed' | 'failed' | 'not-run'
  checks: string[]
  error?: string
}

/** Machine-readable verification result. */
export interface VerificationReport {
  schemaVersion: 1
  bundle: string
  conversion: VerificationLayer
  artifact: VerificationLayer
  install: VerificationLayer
  runtime: VerificationLayer
  scientific: VerificationLayer
}
