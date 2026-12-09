// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MEDICAL_MCPS_API_POLICY, MEDICAL_MCPS_NATIVE_SOURCE as pin } from '../runtime/python-mcp-native-object.js'
import { medicalOrangeBookSource } from './medical-orangebook-data.js'
import { medicalReactomeDiseaseSource, medicalReactomeTextSource, medicalReactomeDiseaseServerSource } from './medical-reactome-disease.js'
import { medicalGwasV2Client, medicalGwasV2ToolDescriptions } from './medical-gwas-api.js'
import { medicalPathwayCommonsGraphSource, medicalPathwayCommonsGraphServerSource } from './medical-pathway-commons.js'

const files = {
  'medical_mcps/api_clients/chembl_client.py': 'a3937ffcd974dc15890881bb786c3bfe31019e9ee5deafa5da532322ff713249',
  'medical_mcps/api_clients/openfda_client.py': '98df6e0f4daea94b72310bcfc104c7ef74f0f1e161d0d17f953eaa6a34d26fb7',
  'medical_mcps/api_clients/reactome_client.py': 'd5856cd575602b8875db55bbdb8d2305e2c5ec3a79cb64898c02582e8485e22e',
  'medical_mcps/api_clients/pathwaycommons_client.py': 'e575a26f00324c613fcd99e8e63e8cc98a89725cd25de4d92494e6b64ce484c1',
  'medical_mcps/api_clients/patent_client.py': 'e8e4529513b9761e7d3db2cc247117be7d4cd5308c1812eb75442a116dec73e9',
  'medical_mcps/api_clients/base_client.py': 'f8e1b29d35636fc3a0f714f68a43bd2adb6b84018de2a42a303fd51a0f7bc137',
  'medical_mcps/servers/reactome_server.py': '2aac14428a4101ec442d5181f716488ff3e57fdc150c4252f809afd37083396a',
  'medical_mcps/api_clients/gwas_client.py': 'd1a7ba14fc50595c7b31dfbfc5c0b66165baf65a1eb73678d601639f9445d8cc',
  'medical_mcps/servers/gwas_server.py': '1b6e171f5d4c90a7bcc6766f26d8c083651ec6633449b1794b326561f4594ad4',
  'medical_mcps/servers/pathwaycommons_server.py': '3606ae5ddb8e12c73bb60b3968efa63eec1ef457ece1b44438ef00b1030a5fb1',
} as const
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex')

/** 数据：固定原文与已确认的API契约差异；算法：仅改动已核对的位置，保留其余函数与依赖。 */
export function repairedMedicalApiSource(path: string, original: string): string {
  if (!(path in files) || sha(original) !== files[path as keyof typeof files]) throw new Error('Medical API repair source differs from its fixed revision')
  if (path.endsWith('/base_client.py')) return medicalReactomeTextSource(original)
  if (path.endsWith('/servers/reactome_server.py')) return medicalReactomeDiseaseServerSource(original)
  if (path.endsWith('/api_clients/gwas_client.py')) return medicalGwasV2Client
  if (path.endsWith('/servers/gwas_server.py')) return medicalGwasV2ToolDescriptions(original)
  if (path.endsWith('/servers/pathwaycommons_server.py')) return medicalPathwayCommonsGraphServerSource(original)
  if (path.endsWith('/patent_client.py')) return medicalOrangeBookSource(original)
  if (path.endsWith('/chembl_client.py')) {
    const search = original.replace('self.chembl_client.target.filter(\n                target_synonyms__synonyms__icontains=query\n            )', 'self.chembl_client.target.search(query)')
    const start = search.indexOf('            # First get drug_chembl_id from molecule', search.indexOf('async def get_drug_indications'))
    const end = search.indexOf('            return list(indications)', start)
    if (start < 0 || end < start || search === original) throw new Error('Medical ChEMBL repair anchors are missing')
    return search.slice(0, start) + `            indications = self.chembl_client.drug_indication.filter(molecule_chembl_id=molecule_chembl_id).only(
                ["molecule_chembl_id", "mesh_heading", "mesh_id", "efo_id", "efo_term", "max_phase_for_ind"]
            )
` + search.slice(end)
  }
  if (path.endsWith('/openfda_client.py')) {
    if (original.split('"set_id": result.get("id")').length !== 3) throw new Error('Medical OpenFDA repair anchors differ')
    return original.replace('"search": f\'id:"{set_id}"\'', '"search": f\'set_id:"{set_id}"\'')
      .replaceAll('"set_id": result.get("id")', '"set_id": result.get("set_id")')
  }
  if (path.endsWith('/reactome_client.py')) {
    return medicalReactomeDiseaseSource(original.replace('if species == "Homo sapiens":\n            species = "9606"', 'if species == "9606":\n            species = "Homo sapiens"')
      .replace('f"/data/pathway/{pathway_id}/participatingMolecules"', 'f"/data/participants/{pathway_id}/participatingPhysicalEntities"'))
  }
  const start = original.indexOf('        url = f"{self.base_url}{endpoint}"'), end = original.indexOf('\n    async def search(', start)
  if (start < 0 || end < start) throw new Error('Medical Pathway Commons repair anchors are missing')
  const withTextResponse = (original.slice(0, start) + `        text = await self._request("GET", endpoint=endpoint, params=params, return_json=False)
        try:
            return json.loads(text)
        except (ValueError, TypeError):
            return text
` + original.slice(end)).replace('import logging\n', 'import logging\nimport json\n').replace('data = await self._request("POST", endpoint="/v2/top_pathways", json_data=payload)\n        return self.format_response(data, {"limit": limit})',
    'data = await self._request("POST", endpoint="/v2/top_pathways", json_data=payload)\n        if isinstance(data, dict) and isinstance(data.get("searchHit"), list):\n            data = {**data, "searchHit": data["searchHit"][:limit]}\n        return self.format_response(data, {"limit": limit})')
  return medicalPathwayCommonsGraphSource(withTextResponse)
}

/** 数据：不可变来源、manifest及原文件；算法：全部核对后才适配副本，并返回原/新摘要，不修改Inventory或授予信任。 */
export async function prepareReviewedMedicalApiRepair(repository: string, revision: string, root: string): Promise<Record<string, string> | undefined> {
  if (repository.toLowerCase() !== pin.repository || revision !== pin.revision) return undefined
  const checked = async (path: string) => {
    const file = join(root, path), info = await lstat(file)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Medical API repair requires regular source files')
    return readFile(file, 'utf8')
  }
  if (sha(await checked('pyproject.toml')) !== pin.manifestSha256) throw new Error('Medical API repair manifest differs from its fixed revision')
  const adapted = await Promise.all((Object.keys(files) as (keyof typeof files)[]).map(async path => {
    const original = await checked(path)
    const content = repairedMedicalApiSource(path, original)
    const digest = sha(content)
    if (digest !== pin.adaptedFiles[path]) throw new Error(`Unexpected fixed Medical API repair output: ${path}`)
    return { path, content, digest }
  }))
  const evidence: Record<string, string> = { policy: MEDICAL_MCPS_API_POLICY }
  for (const row of adapted) {
    await writeFile(join(root, row.path), row.content)
    evidence[row.path + ':original'] = files[row.path]
    evidence[row.path + ':adapted'] = row.digest
  }
  return evidence
}
