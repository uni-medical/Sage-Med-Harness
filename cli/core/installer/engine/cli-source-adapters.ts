// LOCKED: false
import { createHash } from 'node:crypto'
import { MEDIKODE_RELEASE } from '../adapters/medikode-install.js'
import { AACT_LOCAL, isAactSource } from '../adapters/aact-local-runtime.js'
import { isFixedPubmedMcpSource, PUBMED_MCP_PUBLIC } from '../adapters/pubmed-mcp-runtime.js'
import { SIMPLE_PUBMED_MCP, TOGO_MCP_SOURCE } from './mcp-source-entrypoints.js'

/** Fixed build inputs for the reviewed src-layout wheel; the knowledge-base
 * checkout is application data, not part of this Python distribution. */
export function reviewedCliSourcePaths(repository: string, revision: string, packageName: string): string[] | undefined {
  if (repository.toLowerCase() === 'https://github.com/monarch-initiative/dismech'
      && revision === 'd5f9baddec88d0020275614c6f2ae4570ecfb5da' && packageName === 'dismech') {
    return ['pyproject.toml', 'README.md', 'LICENSE', 'uv.lock', 'src']
  }
  return undefined
}

/** 数据：固定来源身份；算法：仅对已审源码选择兼容运行时与安装依赖。 */
export function reviewedCliPythonPolicy(repository: string, revision: string, packageName: string, manifest?: string): { python: '3.11' | '3.12'; constraints: string[]; requirements?: string[]; runtimeEvidence?: Record<string, string> } | undefined {
  // 数据：固定OpenMed源码及原可选HF/MCP声明；算法：核对manifest后补足真正执行脱敏所需的CPU推理运行时。
  if (repository.toLowerCase() === 'https://github.com/maziyarpanahi/openmed'
      && revision === 'edf416073589badd76d29b668c70428484152b8b' && packageName === 'openmed') {
    if (manifest === undefined) return undefined
    const manifestSha256 = createHash('sha256').update(manifest.replace(/\r\n/g, '\n')).digest('hex')
    if (manifestSha256 !== '2e0f361149a5545d5396f1d91dea102fc9cd70f17175a928b4843ab64891ed54') throw new Error('reviewed OpenMed runtime manifest differs from its pinned source')
    return { python: '3.12', constraints: ['transformers==4.57.6', 'mcp==1.30.0'],
      requirements: process.platform === 'linux' && process.arch === 'x64'
        ? ['torch @ https://download-r2.pytorch.org/whl/cpu/torch-2.6.0%2Bcpu-cp312-cp312-linux_x86_64.whl#sha256=59e78aa0c690f70734e42670036d6b541930b8eabbaa18d94e090abf14cc4d91']
        : ['torch==2.6.0'],
      runtimeEvidence: { policy: 'openmed-original-hf-mcp-cpu-v1', repository, revision, packageName, version: '2.5.0', manifestSha256 } }
  }
  // This immutable source accepts Python >=3.11 but its Chroma 0.6 closure
  // pins a native wheel published for Windows CPython 3.11, not 3.12/3.13.
  // Select the compatible runtime; do not replace or omit the dependency.
  if (process.platform === 'win32' && process.arch === 'x64'
      && repository.toLowerCase() === 'https://github.com/arcinstitute/sragent'
      && revision === '67b60c24a49385d3eed8e5121be58d13c82839cd' && packageName === 'SRAgent') {
    if (manifest === undefined) return undefined
    const manifestSha256 = createHash('sha256').update(manifest.replace(/\r\n/g, '\n')).digest('hex')
    if (manifestSha256 !== 'd9e20152d8593fd36a4ab75c3d9eb9490ca4e08f490f2ce4ee44b3c9d86bd8b1') {
      throw new Error('reviewed SRAgent runtime manifest differs from its pinned source')
    }
    return { python: '3.11', constraints: [], runtimeEvidence: {
      policy: 'sragent-chroma-windows-cp311-v1', platform: 'win32-x64',
      repository, revision, packageName, version: '0.6.1', manifestSha256,
      declaredDependency: 'chromadb~=0.6.3', transitiveDependency: 'chroma-hnswlib==0.7.6',
      wheel: 'chroma_hnswlib-0.7.6-cp311-cp311-win_amd64.whl',
      wheelSha256: '0540b0ac96e47d0aa39e88ea4714358ae05d64bbe6bf33c52f316c664190a6a3',
      metadataSource: 'https://pypi.org/pypi/chroma-hnswlib/0.7.6/json',
    } }
  }
  // This exact source declares NumPy 1.x and SciPy <1.14. Their Windows
  // wheels cover CPython 3.11, while 3.13 attempts unsupported native builds.
  // Keep every source dependency and choose the compatible local runtime.
  if (process.platform === 'win32' && process.arch === 'x64'
      && repository.toLowerCase() === 'https://github.com/jimmc414/kosmos'
      && revision === '6cfe7f690dec3730cf0bc1b4bf09bbd0f0d33e24' && packageName === 'kosmos-ai-scientist') {
    if (manifest === undefined) return undefined
    const manifestSha256 = createHash('sha256').update(manifest.replace(/\r\n/g, '\n')).digest('hex')
    if (manifestSha256 !== '47f2c574bdf82dbed2ddb5725c198d252b6d232712dacda900cceab5e73e989c') {
      throw new Error('reviewed Kosmos runtime manifest differs from its pinned source')
    }
    return { python: '3.11', constraints: [], runtimeEvidence: {
      policy: 'kosmos-numpy-scipy-windows-cp311-v1', platform: 'win32-x64',
      repository, revision, packageName, version: '0.2.0', manifestSha256,
      declaredDependency: 'numpy>=1.24.0,<2.0.0', secondDeclaredDependency: 'scipy>=1.10.0,<1.14.0',
      wheel: 'numpy-1.26.4-cp311-cp311-win_amd64.whl',
      wheelSha256: 'cd25bcecc4974d09257ffcd1f098ee778f7834c3ad767fe5db785be9a4aa9cb2',
      secondWheel: 'scipy-1.13.1-cp311-cp311-win_amd64.whl',
      secondWheelSha256: '5713f62f781eebd8d597eb3f88b8bf9274e79eeabf63afb4a737abc6c84ad37b',
      metadataSource: 'https://pypi.org/pypi/numpy/1.26.4/json',
      secondMetadataSource: 'https://pypi.org/pypi/scipy/1.13.1/json',
    } }
  }
  // 固定源码 autosearch/mcp/server.py 使用 SDK 1 的 mcp.server.fastmcp；根 manifest 仅声明 mcp。
  if (repository.toLowerCase() === 'https://github.com/0xmariowu/autosearch'
      && revision === '00ad54c022a3effb9e848bb70b158b79584f6014' && packageName === 'autosearch') {
    return { python: '3.12', constraints: ['mcp==1.30.0'] }
  }
  if (repository.toLowerCase() === 'https://github.com/canyuchen/clinicalbench'
      && revision === '82f8b4507fdcd099407c4f3b7ef1509973227cfd' && packageName === 'clinicalbench') {
    return { python: '3.11', constraints: ['numpy<2'],
      ...(process.platform !== 'linux' || process.arch !== 'x64' ? {} : { requirements: [
        'torch @ https://download-r2.pytorch.org/whl/cpu/torch-2.6.0%2Bcpu-cp311-cp311-linux_x86_64.whl#sha256=5b6ae523bfb67088a17ca7734d131548a2e60346c622621e4248ed09dd0790cc',
      ] }) }
  }
  return undefined
}

/** 数据：固定源码控制台入口；算法：只对确实直接启动 stdio MCP、没有帮助参数的已审命令使用协议验证。 */
export function reviewedCliUsesStdioMcp(repository: string, revision: string, packageName: string, command: string): boolean {
  if (isAactSource(repository, revision, packageName) && command === AACT_LOCAL.packageName) return true
  if (reviewedPubmedCliEnvironment(repository, revision, packageName, command).length > 0) return true
  if (repository.toLowerCase() === `https://github.com/${TOGO_MCP_SOURCE.repository}`
      && revision === TOGO_MCP_SOURCE.revision && packageName === TOGO_MCP_SOURCE.packageName && command === 'togo-mcp-local') return true
  if (repository.toLowerCase() === 'https://github.com/maziyarpanahi/openmed'
      && revision === 'edf416073589badd76d29b668c70428484152b8b' && packageName === 'openmed' && command === 'openmed-mcp') return true
  if (repository.toLowerCase() === 'https://github.com/dermatologist/pyomop'
      && revision === 'dfaa6d4062dbc600f52f5377019a347c4caa2cc7' && packageName === 'pyomop' && command === 'pyomop-mcp-server') return true
  if (repository.toLowerCase() === 'https://github.com/jamesanz/medical-mcp'
      && revision === '97ce2a3b165418b14e33bc5414e5800969ea3ad3' && packageName === 'medical-mcp' && command === 'medical-mcp') return true
  if (repository.toLowerCase() === 'https://github.com/galaxyproject/galaxy-mcp'
      && revision === 'a4df5e45a311376d04649cb0c369df8f1fd7dd6a' && packageName === '@galaxyproject/galaxy-mcp' && command === 'galaxy-mcp') return true
  if (repository.toLowerCase() === 'https://github.com/appsilon/tealflowmcp'
      && revision === '1e2b752559c844f5fac29d4c7a0a97969e551239' && packageName === 'tealflow-mcp' && command === 'tealflow-mcp') return true
  if (repository.toLowerCase() === 'https://github.com/darkroaster/pubmearch'
      && revision === 'f71dd9424c75a566aff1b9d18ec6151dbc96040a' && packageName === 'pubmearch' && command === 'pubmearch_mcp') return true
  if (repository.toLowerCase() === 'https://github.com/grll/pubmedmcp'
      && revision === 'b50dd67f949876bad0f8ffeee9aab31f8c113149' && packageName === 'pubmedmcp' && command === 'pubmedmcp') return true
  if (repository.toLowerCase() === 'https://github.com/intersect-collaborations-llc/research-workflow-assistant'
      && revision === '51dcaa8a22b8ee54cdcc864a7d3e92d63f2c4a1d'
      && (packageName === command && ['bibliography-manager', 'semantic-scholar-server', 'zotero-server', 'europe-pmc-server', 'openalex-server', 'zotero-local-server', 'prisma-tracker'].includes(command)
        || packageName === 'pubmed-mcp-server' && command === 'pubmed-server')) return true
  return repository.toLowerCase() === 'https://github.com/0xmariowu/autosearch'
    && revision === '00ad54c022a3effb9e848bb70b158b79584f6014'
    && packageName === 'autosearch' && command === 'autosearch-mcp'
    || repository.toLowerCase() === 'https://github.com/lynnlangit/precision-medicine-mcp'
      && revision === '52394602b442f25808b5c6f96d7be1029d1cbf04'
      && packageName === 'mcp-perturbation' && command === 'mcp-perturbation'
}

/** 数据：固定源码在中文等非 UTF-8 OEM 代码页 Windows 下调用 cmd.exe 子进程（如 pydra mount 检查）；算法：仅对已审 CLI 在 Windows 省略 -X utf8。 */
export function reviewedCliAvoidsPythonUtf8Mode(repository: string, revision: string, packageName: string, command: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32'
    && repository.toLowerCase() === 'https://github.com/aramis-lab/clinica'
    && revision === '71d014731410ae52bc7ba9192b9c3e84eff61383'
    && packageName === 'clinica' && command === 'clinica'
}

/** 数据：固定源码在导入期硬依赖 POSIX 专有接口（resource / os.getuid）；算法：在 Windows 明确标记平台不支持，避免 60s 安装后崩溃。 */
export function reviewedWindowsUnsupportedCli(repository: string, revision: string, packageName: string, command?: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== 'win32') return undefined
  const repo = repository.toLowerCase()
  if (repo === 'https://github.com/genomoncology/biomcp'
      && revision === '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab'
      && packageName === 'biomcp-news-spike' && command === 'biomcp-news-pipeline') {
    return 'platform-unsupported: biomcp-news-pipeline imports the POSIX-only Python module `resource` at startup; Windows native execution is unsupported (use Linux, macOS, or WSL2).'
  }
  if (repo === 'https://github.com/pwwang/immunopipe'
      && revision === '41bef14338c0dd1683c87ed5d58778369787d0b3'
      && packageName === 'immunopipe' && (command === undefined || command === 'immunopipe')) {
    return 'platform-unsupported: immunopipe depends on `xqute`, which calls POSIX-only `os.getuid()` at import time; Windows native execution is unsupported (use Linux, macOS, or WSL2).'
  }
  return undefined
}

/** 数据：固定PubMed源码和原控制台；算法：仅转发原声明的联系配置名，不填充邮箱、不替代API密钥。 */
export function reviewedPubmedCliEnvironment(repository: string, revision: string, packageName: string, command: string): string[] {
  if (isFixedPubmedMcpSource(repository, revision, packageName) && command === PUBMED_MCP_PUBLIC.entrypoint) {
    return [PUBMED_MCP_PUBLIC.emailEnv]
  }
  const simple = SIMPLE_PUBMED_MCP
  if (repository.toLowerCase() === `https://github.com/${simple.repository}`
      && revision === simple.revision && packageName === simple.packageName && command === simple.packageName) return ['PUBMED_EMAIL']
  if (repository.toLowerCase() === 'https://github.com/wavelovey/pubmed_search'
      && revision === 'f56aa71342adbc3725901532b5f0e464219d27c8' && packageName === 'pubmed-search' && command === 'pubmed-search') return ['ENTREZ_EMAIL']
  if (repository.toLowerCase() === 'https://github.com/arcinstitute/sragent'
      && revision === '67b60c24a49385d3eed8e5121be58d13c82839cd' && packageName === 'SRAgent' && command === 'SRAgent') {
    const present = ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY'].filter(name => Boolean(process.env[name]?.trim()))
    const base = present.length > 0 ? present : ['OPENAI_API_KEY']
    return process.env.OPENAI_BASE_URL?.trim() ? [...base, 'OPENAI_BASE_URL'] : base
  }
  return []
}

export const HEALTHCARE_DICOM_PARSER_VERSION = '1.8.21'

/** The fixed Healthcare entrypoint imports dicom-parser without declaring it. */
export function reviewedHealthcareNpmArtifact(packageName?: string, version?: string, integrity?: string, command?: string): boolean {
  return packageName === 'healthcare-mcp' && version === '2.1.1' && command === 'healthcare-mcp'
    && integrity === 'sha512-9TExoEfriyd05bH5ottLc4eCP0pBtbBa12osxYT8a8wS51QPfnuX0Wlkfq2UwywLhidYl8o/iF87wu8EjgYffg=='
}

/** 数据：固定 npm 制品及其 bin；算法：只有已核验的 stdio 服务才以 MCP 协议取代无效的 --help。 */
export function reviewedRegistryCliUsesStdioMcp(packageName: string, version: string, integrity: string, command: string): boolean {
  if (packageName === MEDIKODE_RELEASE.packageName && version === MEDIKODE_RELEASE.version && command === MEDIKODE_RELEASE.bin) {
    return integrity === MEDIKODE_RELEASE.integrity
  }
  if (packageName === '@pharmatools/pubcrawl' && version === '2.5.1' && command === 'pubcrawl') {
    return integrity === 'sha512-3PGx0v3ebrPD62U1Uiw9lsZZ5uVMdo52hNbgtBTuS2SrA1tJnQC5d4My4qaaPXU/838SevlVa/CifGgpZx9DjA=='
  }
  if (reviewedHealthcareNpmArtifact(packageName, version, integrity, command)) return true
  if (version !== '0.2.1') return false
  return packageName === 'openevidence-mcp' && command === 'openevidence-mcp'
    && integrity === 'sha512-egEKE/oCgezN1rh6lk2RjcU3dZRdr0DNkaJR1uRi2VYO5dX/me9vTdDOYKO82DQ7VVKBIFvIbMYtQRzQfO6vrQ=='
    || packageName === '@oath-md/oath-mcp' && command === 'oath-mcp'
    && integrity === 'sha512-LDg1bs+G45oxsko5Kk7OnNbosnHd4kF3wL7yyjVaAhyirvKBytLR+Wor986awyXSoUFFaYSpf5mauGJ+p8kHCw=='
}

// Reviewed entrypoints that start MCP but do not share the standalone CLI smoke recipe.
const registryMcpLaunchers = new Map([
  ['@neiltron/apple-health-mcp@1.4.5:apple-health-mcp', 'sha512-ekjcVHM3XQUJcsCU1NaLd2uypaGUGUsauw1WYIhSlPmSp7uv/zHk8/W29+X6iESCkqPiYeDwqVZPZ0HWHn/wpQ=='],
  ['healthcare-mcp@2.1.1:healthcare-mcp', 'sha512-9TExoEfriyd05bH5ottLc4eCP0pBtbBa12osxYT8a8wS51QPfnuX0Wlkfq2UwywLhidYl8o/iF87wu8EjgYffg=='],
  ['clinicaltrialsgov-mcp-server@2.9.8:clinicaltrialsgov-mcp-server', 'sha512-1vCUqCvQkQGY/c6sY4fMmokKEr13U+N/NtWN11uJldTp/fhgMTM2Z3k9Nbc6PjZEr7/Tb6sGP4cOGaN4CdsHRA=='],
  ['@cyanheads/pubmed-mcp-server@2.10.14:pubmed-mcp-server', 'sha512-WJ+2V+Pwmnw6cOr2TsRS64GzfgcxItdlYHtNj2U/kYCCu8k8qgGjnNhDngniH+WUZ1kJmBUcjZVysWgzOKNMFg=='],
  ['firecrawl-mcp@3.25.2:firecrawl-mcp', 'sha512-Z0PWA9UD757p8w1ahAh6Fyqm28uDc8ng7OkTE3NE0x1F85vAeU4/MMmx1l+xtmDm8OSpybriMjNJZavca4ijfA=='],
  ['@jmrp.io/libgen-mcp@1.7.3:libgen-mcp', 'sha512-kMMwYjCavp27xFt3h1DC9hzRYTq74OhxHItkA1SASzA+/G+x8uyt4IxwmwZv2yM0xQmNJfI0Cb+vmYYKl93NxA=='],
  ['mcp-pubmed-llm-server@3.0.0:mcp-pubmed-llm-server', 'sha512-CB/UuDJMuv16kN96ugVDJ6KYzG08RpCLji54GYR4iCFMovyhHZuvCcWIAwf3uvX0GZeA0Gtu9IFFzIzTaazjTw=='],
  ['medical-terminologies-mcp@1.12.1:medical-terminologies-mcp', 'sha512-QExfb1nO+CLlkkfFrScotr8SopKC6bDdjyPuZtDqsfMWxiCrY8w3QqqR4PjOwAKqt67sp17+Vd5RRu/+VV50uA=='],
])

export function reviewedRegistryBinStartsStdioMcp(packageName: string, version: string, integrity: string, command: string): boolean {
  return reviewedRegistryCliUsesStdioMcp(packageName, version, integrity, command)
    || registryMcpLaunchers.get(`${packageName}@${version}:${command}`) === integrity
}

/** 数据：固定来源原 manifest；算法：去除重复包含同一路径的构建声明，保留包内全部文件。 */
export function reviewedPythonBuildManifest(repository: string, revision: string, packageName: string, manifest: string): string {
  if (repository.toLowerCase() !== 'https://github.com/aiming-lab/autoresearchclaw'
      || revision !== 'be4ba4755bf1b52220f25e13b2293b5956590070' || packageName !== 'researchclaw') return manifest
  if (createHash('sha256').update(manifest).digest('hex') !== '687ff13f9efbc68d0d3ab9ef3ee9f613bc9182fe1d047de80e552faccc549601') {
    throw new Error('reviewed ResearchClaw build manifest differs from its pinned source')
  }
  return manifest.replace('[tool.hatch.build.targets.wheel.force-include]\n"researchclaw/templates/styles" = "researchclaw/templates/styles"\n', '')
}

/** 数据：来源及实际控制台命令；算法：为已知系统命令冲突使用稳定命名空间，不覆盖系统程序。 */
export function reviewedCliAlias(repository: string, revision: string, packageName: string, command: string): string {
  if (isAactSource(repository, revision, packageName) && command === AACT_LOCAL.packageName) return AACT_LOCAL.cliAlias
  return repository.toLowerCase() === 'https://github.com/drug-discovery-ai/deda-drug-evaluation-and-discovery-agent'
    && revision === '5efde180de1e0e8311a0415a9d64ccadbb3dde12' && packageName === 'drug-discovery-agent' && command === 'chat'
    ? 'deda-chat' : command
}

/** 数据：已审固定 monorepo；算法：保留完整 workspace，按目标及其本地依赖执行声明的构建。 */
export function reviewedNpmWorkspace(repository: string, revision: string, packageName: string): { root: string } | undefined {
  if (repository.toLowerCase() === 'https://github.com/awbx/fhir-dsl'
      && revision === '8ba22e259e1c7d92592754d8e4d205cc02e43cad' && packageName === '@fhir-dsl/cli') return { root: '.' }
  if (repository.toLowerCase() === 'https://github.com/galaxyproject/galaxy-mcp'
      && revision === 'a4df5e45a311376d04649cb0c369df8f1fd7dd6a'
      && ['@galaxyproject/galaxy-cli', '@galaxyproject/galaxy-mcp'].includes(packageName)) return { root: 'galaxy-agent-tools' }
  return undefined
}

/** 数据：固定 CLI 包版本；算法：补上与已审 Server.list_tools 接口匹配的 MCP SDK 版本。 */
export function reviewedPypiCliRequirements(packageName: string, version: string): string[] {
  return packageName === 'openemr-mcp' && version === '0.1.0' ? ['mcp==1.30.0'] : []
}

/** 数据：已审包装入口不完整的来源；算法：禁止把 CLI 的 start:main 猜成另一 MCP 模块。 */
export function reviewedCliRequiresExactConsole(repository: string, revision: string): boolean {
  return repository.toLowerCase() === 'https://github.com/the-momentum/fhir-mcp-server'
      && revision === 'df048bc8d4e8a784f2dd3e690d43e535355ea7ef'
    || repository.toLowerCase() === 'https://github.com/the-momentum/apple-health-mcp-server'
      && revision === '638e05a2451a6fb6e5e619e9f49a3052e0e99985'
}

/** 数据：同时含 Python 与 Cargo manifest 的固定源码；算法：保持已审 CLI 的 Rust 构建身份。 */
export function reviewedCliBuildKind(repository: string, revision: string, bin?: string): 'cargo' | undefined {
  return repository.toLowerCase() === 'https://github.com/genomoncology/biomcp'
    && revision === '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab'
    && (bin === 'biomcp' || bin === 'biomcp-cli') ? 'cargo' : undefined
}

/** 数据：固定源码缺包的 start.py；算法：保留原参数解析，用已安装的同一 venv 启动，避免再由 uv 建环境。 */
export function reviewedCliPythonLauncher(repository: string, revision: string, packageName: string, original?: string): { sha256: string; content?: string; previousSha256?: string; requiredEnvRefs?: string[] } | undefined {
  if (!reviewedCliRequiresExactConsole(repository, revision)) return undefined
  const fhir = repository.toLowerCase().endsWith('/fhir-mcp-server')
  if (packageName !== (fhir ? 'fhir-mcp-server' : 'apple-health-mcp-server')) return undefined
  const sha256 = fhir ? '552eff5c9ce4ce0fb370ba6b8dac3e1a43187bc01951bfd021bbcf2e3b9259f2' : '841b12c2022cce6eb9dbf0b8001a263d6f2e1f81300a70622dec930568f54a62'
  const configuration = fhir ? {} : { requiredEnvRefs: ['DUCKDB_FILENAME'] }
  if (original === undefined) return { sha256, ...configuration }
  if (createHash('sha256').update(original).digest('hex') !== sha256) throw new Error('reviewed CLI launcher differs from its pinned source')
  const console = "import sys; from importlib.metadata import distribution; sys.exit(next(e for e in distribution('fastmcp').entry_points if e.group == 'console_scripts' and e.name == 'fastmcp').load()())"
  const content = '# LOCKED: false\nfrom importlib.metadata import distribution\n' + original
    .replace('return Path(__file__).parent.resolve()', `return Path(distribution(${JSON.stringify(packageName)}).locate_file(""))`)
    .replace(/"uv",\n\s*"run",\n\s*"--directory",\n\s*str\(project_dir\),\n\s*"fastmcp",/g, `sys.executable, "-c", ${JSON.stringify(console)},`)
    .replace(/"uv",\n\s*"run",\n\s*"--directory",\n\s*str\(project_dir\),\n\s*"python",/g, 'sys.executable,')
    .replace('"app/main.py"', 'str(project_dir / "app/main.py")')
  if (content.includes('"uv",')) throw new Error('reviewed CLI launcher adaptation is incomplete')
  const managed = content.replace('from importlib.metadata import distribution\n', 'from importlib.metadata import distribution\nimport os\n')
    .replace('result = subprocess.run(cmd)', 'result = subprocess.run(cmd, env={**os.environ, "PYTHONPATH": os.pathsep.join(str(p) for p in (Path(sys.prefix) / "lib" / "site-packages", Path(sys.prefix) / "Lib" / "site-packages") if p.is_dir())})')
  return { sha256, content: managed, previousSha256: createHash('sha256').update(content).digest('hex'), ...configuration }
}

/** 数据：固定 Cargo 包与命令；算法：只补齐已审包装命令的同包依赖及编译修正。 */
export function reviewedCargoPolicy(repository: string, revision: string, packageName: string, bin: string): {
  companions: string[]; patches: { path: string; sha256: string; changes: { from: string; to: string }[] }[];
  probe?: { filename: string; content: string }
} {
  if (repository.toLowerCase() === 'https://github.com/reason-healthcare/rh'
      && revision === '53e3818f7fca2b6234bb4d30a00c6e282b730f82' && packageName === 'rh-cql' && bin === 'cql-test-parse') {
    return { companions: [], patches: [], probe: { filename: 'install-check.cql',
      content: "library DshMedInstallCheck version '1.0.0'\ndefine SmokeCheck: true\n" } }
  }
  if (repository.toLowerCase() === 'https://github.com/genomoncology/biomcp'
      && revision === '867e2efea8bfb6ccd6aad2cc93ef353c1bb8c2ab' && packageName === 'biomcp-cli' && bin === 'biomcp-cli') {
    return { companions: ['biomcp'], patches: [] }
  }
  if (repository.toLowerCase() === 'https://github.com/wang-q/intspan'
      && revision === '0d4e5153268bf51eb824f7cc93a51415a255a3c2' && packageName === 'intspan' && bin === 'rgr') {
    return { companions: [], patches: [{ path: 'src/cmd_rgr/pl_2rmp.rs',
      sha256: '0e8834e8490b8aaee2fda8e752426887417fc1134bb1f910a20f678cf17d2523',
      changes: [{ from: '    let curdir = env::current_dir()?;',
      to: '    let curdir = env::current_dir()?;\n    let curdir_display = curdir.display();',
      }, { from: '${curdir}', to: '${curdir_display}' }],
    }] }
  }
  return { companions: [], patches: [] }
}
