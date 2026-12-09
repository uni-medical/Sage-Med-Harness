// LOCKED: false
/** ToolUniverse 1.5.1 singlecell extra and its non-credential package-presence flag. */
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
export const TOOLUNIVERSE_CENSUS_RUNTIME = {
  repository: 'mims-harvard/tooluniverse',
  revision: '80b9a9331bdb336319c7c69f365e892aec342691',
  packageName: 'tooluniverse', version: '1.5.1',
  integrity: 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18',
  requirements: ['cellxgene-census==1.18.0', 'tiledbsoma==2.3.0'],
  names: ['CELLxGENE_download_h5ad', 'CELLxGENE_get_cell_metadata', 'CELLxGENE_get_census_versions',
    'CELLxGENE_get_embeddings', 'CELLxGENE_get_expression_data', 'CELLxGENE_get_gene_metadata', 'CELLxGENE_get_presence_matrix'],
} as const

type Source = { repository?: string; revision?: string; packageName?: string; version?: string; integrity?: string }

// 数据：固定来源和具体工具；算法：仅七个原singlecell工具追加已核对的依赖，不改变同包其他工具。
export function reviewedToolUniverseCensusRequirements(source: Source, name: string): string[] {
  const fixed = TOOLUNIVERSE_CENSUS_RUNTIME
  const repository = source.repository?.replace(/^https:\/\/github\.com\//, '').replace(/\.git$/, '').toLowerCase()
  if (repository !== fixed.repository || source.revision !== fixed.revision || source.packageName !== fixed.packageName
    || source.version !== fixed.version || (source.integrity !== undefined && source.integrity !== fixed.integrity)
    || !(fixed.names as readonly string[]).includes(name)) return []
  return [...fixed.requirements]
}

// 数据：不可变wheel与已纳入安装计划的依赖；算法：只为真实安装Census闭包的该包设置非凭据标记。
export function toolUniverseCensusPackageEnvironment(plan: { details: Source & { pythonRequirements?: string[] } }): Record<string, string> {
  const fixed = TOOLUNIVERSE_CENSUS_RUNTIME, identity = plan.details
  return identity.packageName === fixed.packageName && identity.version === fixed.version && identity.integrity === fixed.integrity
    && fixed.requirements.every(requirement => identity.pythonRequirements?.includes(requirement))
    ? { CELLXGENE_CENSUS_PACKAGE_INSTALLED: '1' } : {}
}

const CENSUS_MODULE_SHA256 = '9c57bd290e465df09a58262eeaf688ef2f2cfd66149e66565fe535db59ec7996'
const ORIGINAL_AXES = 'Presence matrix retrieved. Shape: (genes, datasets)'
const CORRECT_AXES = 'Presence matrix retrieved. Shape: (datasets, genes)'
const CENSUS_DEFINITIONS_SHA256 = '0d2282d61c5a4426851d198db078c4885fb1d5cb0cff4ad7af073bcc1b3be810'
const EMBEDDINGS_METHOD = `    def _get_embeddings(
        self, arguments: Dict[str, Any], census_version: str
    ) -> Dict[str, Any]:
        """List public embeddings or read explicitly selected cells with Census 1.18."""
        try:
            import numpy as np
            from cellxgene_census import experimental
            from cellxgene_census._get_anndata import CENSUS_EMBEDDINGS_LOCATION_BASE_URI

            organism = arguments.get("organism", "Homo sapiens")
            experiments = {"Homo sapiens": "homo_sapiens", "Mus musculus": "mus_musculus"}
            if organism not in experiments:
                raise ValueError("organism must be Homo sapiens or Mus musculus")
            experiment = experiments[organism]
            name = arguments.get("embedding_name")
            joinids = arguments.get("obs_soma_joinids")
            if not name:
                if joinids is not None:
                    raise ValueError("embedding_name is required with obs_soma_joinids")
                available = experimental.get_all_available_embeddings(census_version)
                available = [item for item in available if item.get("experiment_name") == experiment
                             and item.get("data_type") == "obs_embedding"]
                return {"status": "success", "data": {
                    "organism": organism, "available_embeddings": available,
                    "message": "Specify embedding_name and obs_soma_joinids to retrieve cell vectors"}}
            if not isinstance(joinids, list) or not joinids or any(
                type(value) is not int or value < 0 or value > np.iinfo(np.int64).max for value in joinids
            ):
                raise ValueError("obs_soma_joinids must be a nonempty list of nonnegative int64 cell IDs; get IDs with CELLxGENE_get_cell_metadata")
            metadata = experimental.get_embedding_metadata_by_name(name, experiment, census_version)
            resolved_version = metadata["census_version"]
            uri = CENSUS_EMBEDDINGS_LOCATION_BASE_URI.rstrip("/") + "/" + resolved_version + "/" + metadata["id"]
            unique_ids, inverse = np.unique(np.asarray(joinids, dtype=np.int64), return_inverse=True)
            vectors = experimental.get_embedding(resolved_version, uri, unique_ids)[inverse]
            if vectors.ndim != 2 or vectors.shape != (len(joinids), int(metadata["n_features"])):
                raise ValueError("embedding dimensions differ from requested cells and official metadata")
            if np.isinf(vectors).any():
                raise ValueError("embedding contains infinite values")
            values = [[None if np.isnan(value) else float(value) for value in row] for row in vectors]
            missing = [joinids[i] for i, row in enumerate(vectors) if np.isnan(row).all()]
            return {"status": "success", "data": {
                "organism": organism, "embedding_name": name, "census_version": resolved_version,
                "obs_soma_joinids": joinids, "shape": list(vectors.shape), "values": values,
                "missing_soma_joinids": missing,
                "message": "Embedding vectors retrieved in requested cell order; null denotes missing embedding values"}}
        except Exception as error:
            return {"status": "error", "error": str(error)}

`
const EMBEDDING_DESCRIPTION = 'List CELLxGENE Census embeddings for an organism, or retrieve real cell vectors by embedding_name and explicit obs_soma_joinids. Obtain cell IDs with CELLxGENE_get_cell_metadata. Results preserve input order; null values denote cells without embeddings. Requires the installed Census runtime.'
const EMBEDDING_IDS = { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1 }
const EMBEDDING_INPUT = { ...EMBEDDING_IDS, description: 'Census soma_joinid cell IDs; required with embedding_name. No default cells or silent sampling.' }
const EMBEDDING_OUTPUT = {
  available_embeddings: { type: ['array', 'null'], items: { type: 'object' } },
  obs_soma_joinids: EMBEDDING_IDS,
  missing_soma_joinids: { type: 'array', items: { type: 'integer' } },
  values: { type: 'array', items: { type: 'array', items: { type: ['number', 'null'] } } },
  census_version: { type: 'string' },
}
const digest = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex')
type CensusPlan = { details: Source & { pythonRequirements?: string[] } }

// 数据：已锁定wheel及实际Census依赖；算法：将轴说明、嵌入API及其工具参数的修复版本加入独立缓存身份。
export function toolUniverseCensusRepairKey(plan: CensusPlan): string {
  const recipe = digest(JSON.stringify([EMBEDDINGS_METHOD, EMBEDDING_DESCRIPTION, EMBEDDING_INPUT, EMBEDDING_OUTPUT]))
  return Object.keys(toolUniverseCensusPackageEnvironment(plan)).length === 0 ? '' : 'census-embeddings-v3:' + CENSUS_MODULE_SHA256 + ':' + CENSUS_DEFINITIONS_SHA256 + ':' + recipe
}

// 数据：固定wheel内的原模块；算法：纠正轴说明和过时的嵌入API，不改变其余函数；未知版本和修改过的来源拒绝套用。
export function reviewedToolUniverseCensusModule(plan: CensusPlan, original: string): string | undefined {
  if (toolUniverseCensusRepairKey(plan) === '') return undefined
  if (digest(original) !== CENSUS_MODULE_SHA256 || original.split(ORIGINAL_AXES).length !== 2) {
    throw new Error('CELLxGENE Census module differs from its reviewed wheel')
  }
  const start = original.indexOf('    def _get_embeddings('), end = original.indexOf('    def _download_h5ad(', start)
  if (start < 0 || end < start) throw new Error('CELLxGENE embedding method boundaries differ')
  return (original.slice(0, start) + EMBEDDINGS_METHOD + original.slice(end)).replace(ORIGINAL_AXES, CORRECT_AXES)
}

// 数据：固定wheel原工具定义；算法：只补齐嵌入读取的细胞ID与向量结果Schema，其他六个定义保持语义不变。
export function reviewedToolUniverseCensusDefinitions(plan: CensusPlan, original: string): string | undefined {
  if (toolUniverseCensusRepairKey(plan) === '') return undefined
  if (digest(original) !== CENSUS_DEFINITIONS_SHA256) throw new Error('CELLxGENE Census definitions differ from the reviewed wheel')
  const definitions = JSON.parse(original) as Array<{ name: string; description: string; parameter: { properties: Record<string, unknown> }; return_schema: { properties: Record<string, unknown> } }>
  const embedding = definitions.find(item => item.name === 'CELLxGENE_get_embeddings')!
  embedding.description = EMBEDDING_DESCRIPTION
  embedding.parameter.properties.obs_soma_joinids = EMBEDDING_INPUT
  Object.assign(embedding.return_schema.properties, EMBEDDING_OUTPUT)
  return JSON.stringify(definitions, null, 2) + '\n'
}

// 数据：隔离Provider与原/新模块摘要；算法：仅修改安装副本，保存原文和账本；复用时重新核对，禁止把未知源码当成已修复。
export async function applyToolUniverseCensusRepair(root: string, plan: CensusPlan): Promise<void> {
  if (toolUniverseCensusRepairKey(plan) === '') return
  const lib = join(root, 'venv', 'lib')
  const versions = (await readdir(lib).catch(() => [] as string[])).filter(name => /^python3\.\d+$/.test(name))
  const sites = [join(root, 'venv', 'Lib', 'site-packages'), ...versions.map(version => join(lib, version, 'site-packages'))]
  const provider = await realpath(root)
  for (const site of sites) {
    const file = join(site, 'tooluniverse', 'cellxgene_census_tool.py')
    const info = await lstat(file).catch(() => undefined)
    if (info === undefined) continue
    const location = relative(provider, await realpath(file))
    if (!info.isFile() || info.isSymbolicLink() || isAbsolute(location) || location === '..' || location.startsWith('..' + sep)) {
      throw new Error('CELLxGENE Census module escapes its Provider')
    }
    const text = await readFile(file, 'utf8'), originalFile = join(root, 'dsh-med-census-original.py')
    const definitionsFile = join(site, 'tooluniverse', 'data', 'cellxgene_census_tools.json')
    const definitionsInfo = await lstat(definitionsFile)
    const definitionsLocation = relative(provider, await realpath(definitionsFile))
    if (!definitionsInfo.isFile() || definitionsInfo.isSymbolicLink() || isAbsolute(definitionsLocation)
      || definitionsLocation === '..' || definitionsLocation.startsWith('..' + sep)) throw new Error('CELLxGENE Census definitions escape their Provider')
    const definitions = await readFile(definitionsFile, 'utf8'), originalDefinitionsFile = join(root, 'dsh-med-census-original-tools.json')
    const ledgerFile = join(root, 'dsh-med-census-adaptation.json')
    for (const artifact of [originalFile, originalDefinitionsFile, ledgerFile]) {
      const saved = await lstat(artifact).catch(() => undefined)
      if (saved !== undefined && (!saved.isFile() || saved.isSymbolicLink())) throw new Error('CELLxGENE Census adaptation artifact is unsafe')
    }
    if (digest(text) === CENSUS_MODULE_SHA256 && digest(definitions) === CENSUS_DEFINITIONS_SHA256) {
      const adapted = reviewedToolUniverseCensusModule(plan, text)!
      const adaptedDefinitions = reviewedToolUniverseCensusDefinitions(plan, definitions)!
      await writeFile(originalFile, text)
      await writeFile(originalDefinitionsFile, definitions)
      await writeFile(file, adapted)
      await writeFile(definitionsFile, adaptedDefinitions)
      await writeFile(ledgerFile, JSON.stringify({ _locked: false, recipe: toolUniverseCensusRepairKey(plan),
        originalSha256: digest(text), adaptedSha256: digest(adapted),
        originalDefinitionsSha256: digest(definitions), adaptedDefinitionsSha256: digest(adaptedDefinitions),
        change: 'correct presence axes text; repair Census embedding API, explicit cell selection and vector result schema; other tools unchanged' }, null, 2) + '\n')
      return
    }
    const original = await readFile(originalFile, 'utf8'), ledger = JSON.parse(await readFile(ledgerFile, 'utf8'))
    const originalDefinitions = await readFile(originalDefinitionsFile, 'utf8')
    const adapted = reviewedToolUniverseCensusModule(plan, original)!
    const adaptedDefinitions = reviewedToolUniverseCensusDefinitions(plan, originalDefinitions)!
    if (text !== adapted || ledger.recipe !== toolUniverseCensusRepairKey(plan)
      || ledger.originalSha256 !== digest(original) || ledger.adaptedSha256 !== digest(text)
      || definitions !== adaptedDefinitions || ledger.originalDefinitionsSha256 !== digest(originalDefinitions)
      || ledger.adaptedDefinitionsSha256 !== digest(definitions)) {
      throw new Error('CELLxGENE Census installed adaptation differs from its receipt')
    }
    return
  }
  throw new Error('CELLxGENE Census reviewed module is not installed')
}
