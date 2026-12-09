// LOCKED: false
import { createHash } from 'node:crypto'
import { searchBoostSource } from '../../catalog/dsh-plugin-search-boost.js'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ComponentType } from '../../catalog/marketplace-types.js'
import { SCHOLARLY_MCP } from './scholarly-mcp.js'
import { TAIWAN_HEALTH_MCP } from './taiwan-health-mcp.js'

export type NodeSourceRuntime = 'node' | 'tsx' | 'bun' | 'bash'
export interface ReviewedNodeSourceBuild {
  id: string
  kind: 'locked-typescript'
  projectDirectory: string
  lockFile: 'package-lock.json'
  compilerConfig: 'tsconfig.json'
  compilerVersion: string
  upstreamBinDeclared?: true
}
export interface ReviewedNodeSourceEntrypoint {
  packageName: string
  version: string
  bin: string
  entrypoint: string
  runtime: NodeSourceRuntime
  kind: 'stdio-server' | 'cli' | 'deployment-app' | 'http-service-app' | 'library'
  sourceEvidence: Readonly<Record<string, string>>
  sourcePaths?: readonly string[]
  build?: ReviewedNodeSourceBuild
  managedLiteratureBun?: true
  cdkSynthesisTemplate?: string
  diagnostic?: string
  dshPluginEntry?: `dsh-plugin:${string}`
  dshPluginTools?: readonly string[]
}

/** Policies are bound to the actual fixed manifest and entrypoint bytes. A
 * package main export is never sufficient evidence that it starts an MCP. */
export function reviewedNodeSourceEntrypoint(repository: string, revision: string, packageName: string, version: string, type?: ComponentType): ReviewedNodeSourceEntrypoint | undefined {
  const key = repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/, '').toLowerCase()
  const policy = policies.find(row => row.repository === key && row.revision === revision && row.packageName === packageName && row.version === version)
  if (policy === undefined) return undefined
  const { repository: _repository, revision: _revision, ...entrypoint } = policy
  const scholarly = SCHOLARLY_MCP
  if (type === 'mcp' && key === scholarly.repository) {
    return {
      ...entrypoint,
      runtime: 'node',
      entrypoint: 'dist/index.js',
      build: { id: scholarly.buildPolicy, kind: 'locked-typescript', projectDirectory: '.', lockFile: 'package-lock.json',
        compilerConfig: 'tsconfig.json', compilerVersion: '5.9.2', upstreamBinDeclared: true },
      sourcePaths: ['package.json', 'package-lock.json', 'src', 'tsconfig.json', 'LICENSE'],
      sourceEvidence: { ...scholarly.sourceEvidence, 'package-lock.json': scholarly.lockFileDigest,
        'tsconfig.json': scholarly.compilerConfigDigest },
    }
  }
  return entrypoint
}

/** The reader consumes repository-relative paths at the already selected pin.
 * This function does not install dependencies or execute source code. */
export async function verifyReviewedNodeSourceEntrypoint(policy: ReviewedNodeSourceEntrypoint, readSource: (path: string) => Promise<string | Uint8Array | undefined>): Promise<void> {
  for (const [path, digest] of Object.entries(policy.sourceEvidence)) {
    const source = await readSource(path)
    if (source === undefined || createHash('sha256').update(source).digest('hex') !== digest) {
      throw new Error(`reviewed npm source entrypoint differs from its fixed source: ${path}`)
    }
  }
}

/** A shell or Bun shebang must not be executed with Node. TypeScript runtime
 * policies are explicit because Node type stripping does not resolve tsconfig,
 * extensionless imports, or TypeScript dependencies inside node_modules. */
export function nodeSourceRuntime(source: string, entrypoint: string, reviewed?: NodeSourceRuntime): NodeSourceRuntime {
  const line = source.replace(/^\uFEFF/, '').split(/\r?\n/, 1)[0] ?? ''
  const shebang = /^#!\s*(?:\/usr\/bin\/env(?:\s+-S)?\s+|\/(?:usr\/)?bin\/)(node|bun|bash|sh)(?:\s|$)/.exec(line)?.[1]
  if (shebang === 'bun') return 'bun'
  if (shebang === 'bash' || shebang === 'sh') return 'bash'
  if (reviewed !== undefined) return reviewed
  if (/\.(?:ts|tsx|mts|cts)$/.test(entrypoint)) throw new Error('TypeScript source entrypoint requires an explicit reviewed build or runtime policy')
  return 'node'
}

/** All interpreter paths are supplied by the installer after dependency
 * checks. Missing Bun/Bash is a runtime requirement, not a Node syntax error. */
export function nodeSourceLaunch(entrypoint: string, runtime: NodeSourceRuntime, executables: { node: string; tsxLoader?: string; bun?: string; bash?: string }): { command: string; args: string[] } {
  if (!isAbsolute(entrypoint)) throw new Error('npm source entrypoint must be an absolute path')
  if (runtime === 'node') return { command: executables.node, args: [entrypoint] }
  if (runtime === 'tsx') {
    if (executables.tsxLoader === undefined) throw new Error('source npm entrypoint requires the reviewed tsx@4.20.5 loader')
    if (!isAbsolute(executables.tsxLoader)) throw new Error('TypeScript loader must be an absolute installed path')
    return { command: executables.node, args: ['--import', pathToFileURL(executables.tsxLoader).href, entrypoint] }
  }
  const command = runtime === 'bun' ? executables.bun : executables.bash
  if (command === undefined) throw new Error(`source npm entrypoint requires the ${runtime === 'bun' ? 'Bun (bun)' : 'Bash (bash)'} runtime`)
  return { command, args: [entrypoint] }
}

const policies: ReadonlyArray<ReviewedNodeSourceEntrypoint & { repository: string; revision: string }> = [
  {
    repository: 'mr-remon219/dsh-search-boost', revision: searchBoostSource.revision,
    packageName: searchBoostSource.packageName, version: searchBoostSource.version, bin: '', entrypoint: 'index.js', runtime: 'node', kind: 'library',
    sourceEvidence: {
      'package.json': searchBoostSource.manifestSha256,
      'index.js': searchBoostSource.indexSha256,
    },
    dshPluginEntry: searchBoostSource.entry,
    dshPluginTools: ['deep_research', 'fetch_page', 'fused_search', 'research_parallel', 'search_stats', searchBoostSource.diagnostic.tool],
    diagnostic: 'The fixed package exports DSH search and fetch providers through its native plugin.',
  },
  {
    repository: SCHOLARLY_MCP.repository, revision: SCHOLARLY_MCP.revision,
    packageName: SCHOLARLY_MCP.packageName, version: SCHOLARLY_MCP.version, bin: SCHOLARLY_MCP.packageName,
    entrypoint: 'src/index.ts', runtime: 'tsx', kind: 'stdio-server',
    sourceEvidence: SCHOLARLY_MCP.sourceEvidence,
  },
  {
    repository: 'aks129/healthclawguardrails', revision: '4f9e7f0ad2d35e3e7470d6b5a13a08cc377fd4c1',
    packageName: 'fhir-mcp-guardrails', version: '1.10.0', bin: 'fhir-mcp-guardrails',
    entrypoint: 'dist/stdio.js', runtime: 'node', kind: 'stdio-server',
    sourcePaths: ['services/agent-orchestrator', 'package.json'],
    build: { id: 'healthclaw-locked-stdio-v2', kind: 'locked-typescript', projectDirectory: 'services/agent-orchestrator', lockFile: 'package-lock.json', compilerConfig: 'tsconfig.json', compilerVersion: '5.9.3' },
    sourceEvidence: {
      'package.json': '4bcfa57cb9c7cfa1360a4b0584725220cf12756863265a7433984a92783ef8aa',
      'services/agent-orchestrator/package.json': '99c8ba26726b08b3b25f6604219545f7a8c652966d7617ba01bc3d57c7c076d8',
      'services/agent-orchestrator/package-lock.json': '73558f1a21d648231069e52532af42541a9d5eebccca208242677226107a2d8a',
      'services/agent-orchestrator/tsconfig.json': 'bce6686b3ea6d94d1fd2639b32247e7dbabc1e300c7794a222c8ea07c11d84ec',
      'services/agent-orchestrator/src/stdio.ts': '4af2921a8d563b8d151ccf53d1e3e43588d4770471f92d5580deb79bd917ced5',
      'services/agent-orchestrator/src/tools.ts': '148c402083a3bf1364b105d1c49f1c60019b1b05b308b3025725899b0c333a0d',
      'services/agent-orchestrator/src/mcp-tool-result.ts': 'afbd0ce42a01fb73888f5e19a1a2845b1076da68ec3386cde9fa9cb3eeac4021',
    },
    diagnostic: 'The fixed child package has no upstream npm bin. Build its original locked TypeScript project and activate dist/stdio.js through a managed launcher; the child npm start/main select the separate HTTP service. FHIR backend calls remain a separate business configuration.',
  },
  {
    repository: 'healthymind-tech/taiwan-health-mcp', revision: TAIWAN_HEALTH_MCP.revision,
    packageName: TAIWAN_HEALTH_MCP.packageName, version: TAIWAN_HEALTH_MCP.version,
    bin: TAIWAN_HEALTH_MCP.bin, entrypoint: TAIWAN_HEALTH_MCP.entrypoint, runtime: 'node', kind: 'stdio-server',
    sourcePaths: [TAIWAN_HEALTH_MCP.directory],
    build: { id: TAIWAN_HEALTH_MCP.buildPolicy, kind: 'locked-typescript', projectDirectory: TAIWAN_HEALTH_MCP.directory,
      lockFile: 'package-lock.json', compilerConfig: 'tsconfig.json', compilerVersion: '5.9.3' },
    sourceEvidence: TAIWAN_HEALTH_MCP.sourceEvidence,
    diagnostic: 'Configure the selected PostgreSQL database and load the upstream module used by this tool. Redis is optional.',
  },
  {
    repository: 'u14app/deep-research', revision: '4a211edd9face54d0786ecf73e69ce5257627e20',
    packageName: 'deep-research', version: '0.11.1', bin: '', entrypoint: 'src/app/api/mcp/route.ts', runtime: 'tsx', kind: 'http-service-app',
    sourceEvidence: {
      "package.json": "4bb8a71f68f5e234c5b702215ad9440f1b7589382d371ad76d750777b9d3dc0a",
      "src/app/api/mcp/route.ts": "a8d5bc4ef6760f53d4b6a66b65bb029110c8b38ebca32992a635d71c4dc969fb",
      "src/app/api/mcp/[...slug]/route.ts": "2e2f2e591527ea4babf4e045e36485e2efe19bc8595de43ad55e07ad7946969b",
      "src/app/api/mcp/server.ts": "0822b9640011307d5023f1231d82ad7fb890c4652e154a2a922210016d7c207e",
      "src/libs/mcp-server/streamableHttp.ts": "d6ea67b9491ab28f72187a2e318a2a4ed43d183c79f3e4317f72f75a3a5bb29b",
      "src/libs/mcp-server/sse.ts": "bd558bd8eaf4c74555e7779994aa5a2671308cade2e4c034dc593820c9949eb0"
},
    diagnostic: 'This fixed Next.js application exposes MCP through deployed Streamable HTTP /api/mcp and SSE /api/mcp/sse routes. It declares no npm bin or stdio server; deploy the application and provide its actual /api/mcp service URL before MCP connection. Installing its npm dependencies alone does not establish an activatable MCP provider.',
  },
  {
    repository: 'anthropics/healthcare', revision: 'c7ed150d376bdd13219eb0bfeb4203e12da85516',
    packageName: '@anthropic-ai/mcp-server-documents', version: '0.0.1', bin: 'mcp-server-documents', entrypoint: 'src/index.mjs', runtime: 'node', kind: 'stdio-server',
    sourcePaths: ['plugins/healthcare/servers/documents', 'plugins/healthcare/servers/shared'],
    sourceEvidence: {
      'plugins/healthcare/servers/documents/package.json': '0cdcee5a5e97c95f65d21e737f06888ef469adb6f3c1c6a3767e66202060268a',
      'plugins/healthcare/servers/documents/src/index.mjs': '3c59b371040ed8787d956afef2cf1ad002e35ae4fbaf443c361e20fa53e580bd',
      'plugins/healthcare/servers/shared/rpc.mjs': '766c5e62b19213f641e575c095449a1bbad5f006aabee1d5092001258eef2c3b',
    },
  },
  {
    repository: 'anthropics/healthcare', revision: 'c7ed150d376bdd13219eb0bfeb4203e12da85516',
    packageName: '@anthropic-ai/mcp-server-fhir', version: '0.0.1', bin: 'mcp-server-fhir', entrypoint: 'src/index.mjs', runtime: 'node', kind: 'stdio-server',
    sourcePaths: ['plugins/healthcare/servers/fhir', 'plugins/healthcare/servers/shared', 'plugins/healthcare/skills/doc-extract/scripts/decoders.mjs'],
    sourceEvidence: {
      'plugins/healthcare/servers/fhir/package.json': '7375ea0cc4970430929091602cb50ffe99e44f3cc4384ebfbaf3ba601a898976',
      'plugins/healthcare/servers/fhir/src/index.mjs': '25984a3c22495c52dbf3a3a46330d55409c935f30bea2d3c7d30436fcd30fe8d',
      'plugins/healthcare/servers/fhir/src/documents.mjs': '21c7bc1002e58fe7b1e17e28fc8437220ddb639b7a6f0da5bf62cb22b903a880',
      'plugins/healthcare/skills/doc-extract/scripts/decoders.mjs': '78726ad86b0397aebc44248c1e81d36c56bf72cf302dae3cbc059087f9f1c9ec',
      'plugins/healthcare/servers/shared/rpc.mjs': '766c5e62b19213f641e575c095449a1bbad5f006aabee1d5092001258eef2c3b',
    },
  },
  {
    repository: 'patsnap/patent-literature-search-mcp', revision: '799f58a28dc33561a9fc5ee55ce3a089515d2cfa',
    packageName: '@patsnap/patent-literature-search-mcp', version: '1.2.0', bin: 'patent-literature-search-mcp', entrypoint: 'src/index.js', runtime: 'node', kind: 'stdio-server',
    sourceEvidence: { 'package.json': 'a524cc48a0d9c4e0135dc33d40c1b12cc8ebd8fbd86934abbc0e6cf128c8eefc', 'src/index.js': '3f01cf16dbb0f34a70ac2c52f77ee3527c23864697feb9659e690845977e5d1b' },
  },
  {
    repository: 'chris-lovejoy/evidence-based-medicine-mcp', revision: '063116775d4f098489b680bde26d87e1b3805e50',
    packageName: 'evidence-based-medicine-mcp', version: '0.0.1', bin: 'evidence-based-medicine-mcp', entrypoint: 'index.ts', runtime: 'tsx', kind: 'stdio-server',
    sourceEvidence: { 'package.json': 'a03b807b0fdc1a60f881032d66efb237cd6210b3d66c8916fc51c6a9e26a1302', 'index.ts': 'b7564ab4cc47f26337d42d6504ca0401eb1be4a29190713e63fad96088c1b00e' },
  },
  {
    repository: 'terilios/smartsheet-server', revision: '6819cc966a39e77ce882e4e456b59fee4e077fa0',
    packageName: '@terilios/smartsheet-server', version: '0.3.0', bin: 'smartsheet-server', entrypoint: 'src/index.ts', runtime: 'tsx', kind: 'stdio-server',
    sourceEvidence: { 'package.json': 'a9a7ff63a4bdd09f1ddf266ffa0639a62750f0a9b0dc3d44fd63644b694598cf', 'src/index.ts': '0a1da2905ffca20cc846c0899eb88dae4ef5e63f47af9e7135ac75be8ad7960b' },
  },
  {
    repository: 'mikkelkrogsholm/skills', revision: '6a777a6bf3b74a8861ebf866e29b6bd775a3f86f',
    packageName: 'medrxiv-cli', version: '1.0.0', bin: 'medrxiv', entrypoint: 'src/cli.ts', runtime: 'bun', kind: 'cli', managedLiteratureBun: true,
    sourceEvidence: { 'skills/medrxiv-search/cli/package.json': '52ed93205f07ed8b20653bcaa887d8162a3156772231acdba784af5a33141264', 'skills/medrxiv-search/cli/src/cli.ts': 'df1c1e27f013b18d6287d7c4a0679b718dbc0a7aca181545bcb59e55d264ea1f' },
  },
  {
    repository: 'mikkelkrogsholm/skills', revision: '6a777a6bf3b74a8861ebf866e29b6bd775a3f86f',
    packageName: 'pubmed-cli', version: '1.0.0', bin: 'pubmed', entrypoint: 'src/cli.ts', runtime: 'bun', kind: 'cli', managedLiteratureBun: true,
    sourceEvidence: { 'skills/pubmed-database/cli/package.json': 'dd7972b973f28e610a869093a20fd183ca91d354f5c4fd10eae401225e6d0941', 'skills/pubmed-database/cli/src/cli.ts': '9f2e0b2f18055cf76693869ae0409ea95ad410b9522f1bad44d4048e49f3f9f6' },
  },
  {
    repository: 'zaoqu-liu/scienceclaw', revision: 'bd262ce56216f7cbc1d028f4246f90135c073d9f',
    packageName: 'scienceclaw', version: '0.2.0', bin: 'scienceclaw', entrypoint: 'scienceclaw', runtime: 'bash', kind: 'cli',
    sourceEvidence: { 'package.json': '61b1f7a890e04db0a3de7a9cf9c7cb8a95a3619220eb98d2d8085ede96cc5f45', 'scienceclaw': 'a8f339ab1d015967023750fb60064e28015154205b8ef1bd917537fedc944555' },
  },
  {
    repository: 'aws-samples/amazon-bedrock-agents-healthcare-lifesciences', revision: '996056562151b226065c611d5708562253c0055c',
    packageName: 'medical-device-fargate-deployment', version: '0.1.0', bin: 'cdk-app', entrypoint: 'cdk/cdk-app.ts', runtime: 'tsx', kind: 'deployment-app',
    cdkSynthesisTemplate: 'MedicalDeviceAppFargateStackV2.template.json',
    sourceEvidence: {
      'agents_catalog/26-Medical-Device-Agent/package.json': 'b067f0f0e27fb6f5487526658bce8302a18670db7fe79719855a63c67a034c8c',
      'agents_catalog/26-Medical-Device-Agent/cdk/cdk-app.ts': '71e5dbecb6a93f861cba02c47355eb31e97d8bb3a1114a35217e394c5b646152',
      'agents_catalog/26-Medical-Device-Agent/cdk/constant.ts': '0ee7e5d9714c087b4e5a9e0e613ee0183a20cc72a73b86c67576c02ba2e05c54',
      'agents_catalog/26-Medical-Device-Agent/cdk/utility.ts': 'e4ff84d410598d4bca7558034fc48fab9fbd46ce52c3b886bf3523f714baa89b',
      'agents_catalog/26-Medical-Device-Agent/cdk/stacks/medical-device-fargate-stack.ts': 'b9f759c67b96dfad71a70fcda85564879554bf272fe47b8c3a0d065b7d92e2a6',
    },
    diagnostic: 'Startup verification synthesizes a local CloudFormation template. AWS deployment requires an authorized AWS configuration.',
  },
  {
    repository: 'awbx/fhir-dsl', revision: '8ba22e259e1c7d92592754d8e4d205cc02e43cad',
    packageName: '@fhir-dsl/mcp', version: '1.2.2', bin: '', entrypoint: 'dist/index.cjs', runtime: 'node', kind: 'library',
    sourceEvidence: { 'packages/mcp/package.json': 'c5d344856003db2b941bc157dbf4a535e426426938f5727a5e922445a8147f47', 'packages/mcp/src/index.ts': 'c88bd73a008844eb22771efaa6f3ca68ca72e6b0ff81a84d22d5bb011a2bd23e' },
    diagnostic: 'This fixed @fhir-dsl/mcp package exports a protocol library and declares no executable MCP service; an application must explicitly construct a server and transport.',
  },
]
