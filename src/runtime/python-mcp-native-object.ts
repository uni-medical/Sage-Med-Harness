// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

export const MEDICAL_MCPS_NATIVE_SOURCE = {
  repository: 'https://github.com/pascalwhoop/medical-mcps', revision: '227d13e450e91c38ad225e28229a23b1a15642b3',
  packageName: 'medical-mcps', version: '0.1.27', manifestSha256: '0f849bcb8acba6c6fa1e897e7e5edb51eceba88eb997292e258063d67424ea76',
  files: {
    'medical_mcps/http_server.py': 'ab52bbe7052436cb200703d819122ce508da825ac300e7f2c4ac64fe08cc4667',
    'medical_mcps/med_mcp_server.py': '2f8346445defe08ff2dabfc4cab534a8cad2bf3ee845c92a0708d3671e313358',
    'medical_mcps/fastmcp_server.py': '7257dbe4678977844e6d872e629d75335ea0835796d9f9888216baba65b2a5e4',
    'medical_mcps/settings.py': 'dcc2bf31603a9a7ef97a8004957856468a7238b096bfc20ef9452bfa0817afe9',
    'medical_mcps/servers/uspto_odp_server.py': '4af393f57d6571777f90b09d802a012405c79e5507c9ba769fd43008e75b2150',
    'medical_mcps/usage_logging.py': 'dc508c6f0865cc1ee797a66dd2d475e95bac212294f469e8413a93163f2a8308',
  },
  adaptedFiles: {
    "medical_mcps/api_clients/chembl_client.py": "d430f4cb83a869363bcd5172687c322c09784a22d561da879bbe3731305efea3",
    "medical_mcps/api_clients/openfda_client.py": "4c4b92987f80c2e7119808f5ff478db4c6d36fe2ab2075a6106e93c0fb3b1d6e",
    "medical_mcps/api_clients/reactome_client.py": "35133bb7f9dfd84a573d67c92808ea99eeb0ca1977a7509274b046baac69913e",
    "medical_mcps/api_clients/pathwaycommons_client.py": "c5d8382ea7f991b35263b4251e16065fb13f22fa19c5a2faf75cd468a12e0dec",
    "medical_mcps/api_clients/patent_client.py": "86b5a5be378a03e9164856e6174ca6cfbc5a2b08267dc188ae4ac496dd4ddefa",
    "medical_mcps/api_clients/base_client.py": "809a303598482b5951fb8d317cc4b485b5683386d0894849b751c4a0f586b758",
    "medical_mcps/servers/reactome_server.py": "d381e9a4b9388b10de065b15594794c131c30fb45abb903076038c6a0c723fd3"
},
} as const

const MEDICAL_STDIO_SCRIPT = `import importlib, os, sys, tempfile
from types import SimpleNamespace
with tempfile.TemporaryDirectory(prefix="dsh-med-medical-mcps-") as cache:
    os.environ.setdefault("MEDICAL_MCPS_CACHE_DIR", cache)
    usage_logs = importlib.import_module("medical_mcps.usage_logging")
    usage_logs.sys = SimpleNamespace(stdout=sys.stderr)
    server = getattr(importlib.import_module("medical_mcps.http_server"), "unified_mcp")
    importlib.import_module("medical_mcps.servers.uspto_odp_server")
    server.run(transport="stdio")`

/** 数据：已核对的适配文件与启动代码；算法：生成缓存配方摘要，CLI只绑定API修复，MCP同时绑定stdio与日志通道。 */
export function medicalMcpsSourceRecipeKey(nativeTransport: boolean): string {
  return createHash('sha256').update(JSON.stringify({ api: MEDICAL_MCPS_NATIVE_SOURCE.adaptedFiles,
    ...(nativeTransport ? { source: MEDICAL_MCPS_NATIVE_SOURCE.files, script: MEDICAL_STDIO_SCRIPT } : {}) })).digest('hex')
}

/** 数据：固定源码及包身份；算法：仅选取已核对的原生对象，CLI与其他来源不继承此策略。 */
export function reviewedPythonMcpNativeObject(repository: string, revision: string, packageName: string, version: string): boolean {
  const pin = MEDICAL_MCPS_NATIVE_SOURCE
  return repository.toLowerCase() === pin.repository && revision === pin.revision && packageName === pin.packageName && version === pin.version
}

/** 数据：实际安装的原文件；算法：核对原生对象注册及继承源码后，使用SDK自带stdio传输；不替换工具函数。 */
export async function medicalMcpsNativeLaunch(root: string): Promise<{ args: string[]; sourceEvidence: Record<string, string> }> {
  const lib = join(root, 'venv', 'lib')
  const versions = (await readdir(lib).catch(() => [] as string[])).filter(name => /^python3\.\d+$/.test(name))
  const sites = process.platform === 'win32' ? [join(root, 'venv', 'Lib', 'site-packages')]
    : [join(lib, 'site-packages'), ...versions.map(version => join(lib, version, 'site-packages'))]
  for (const [path, digest] of Object.entries({ ...MEDICAL_MCPS_NATIVE_SOURCE.files, ...MEDICAL_MCPS_NATIVE_SOURCE.adaptedFiles })) {
    let checked = false
    for (const site of sites) {
      const file = join(site, path)
      const info = await lstat(file).catch(error => { if (error.code === 'ENOENT') return undefined; throw error })
      if (info === undefined) continue
      if (!info.isFile() || info.isSymbolicLink()) throw new Error('Medical MCPs native object must be a regular installed source file')
      const bytes = await readFile(file)
      if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new Error('Medical MCPs native object differs from its fixed installed source')
      checked = true; break
    }
    if (!checked) throw new Error('Medical MCPs native object source is not installed')
  }
  return { args: ['-I', '-X', 'utf8', '-c', MEDICAL_STDIO_SCRIPT], sourceEvidence: { ...MEDICAL_MCPS_NATIVE_SOURCE.files,
    ...Object.fromEntries(Object.entries(MEDICAL_MCPS_NATIVE_SOURCE.adaptedFiles).map(([path, digest]) => [path + ':adapted', digest])),
    'dsh-med-native-recipe': medicalMcpsSourceRecipeKey(true) } }
}
