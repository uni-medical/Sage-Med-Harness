// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const DEDA_NATIVE_SOURCE = {
  "repository": "https://github.com/drug-discovery-ai/deda-drug-evaluation-and-discovery-agent",
  "revision": "5efde180de1e0e8311a0415a9d64ccadbb3dde12",
  "packageName": "drug-discovery-agent",
  "version": "0.1.0",
  "manifestSha256": "54a40fd6fb0df14efda554073a71878bc8e83f43277d8901d83bd9757400b260",
  "files": {
    "__init__.py": "043306da512c311cd1f76c772279ffe3598b3f033bd68004355c4df7da33cb12",
    "chat.py": "15b019ee466edfa6032a7adc05b1334477597b032c592e2cb43b1c8cfde85156",
    "chat_server/__init__.py": "cb5450333a03f33f1369cd9ceede4522c8be06ea0a6ffa633f22e8ff80de7b06",
    "chat_server/__main__.py": "3ef1393a900cea3a5f427843cb910e21651bba992a649dd1be0caa25a00371f1",
    "chat_server/models.py": "3e5d70e84ad188538185c3dafb61e1a0a25b2d59544fae737f659d6067ff02ed",
    "chat_server/server.py": "7330ed4522fe6503f99a98372b57ca7b41ca8fb5a540ccc1783c6b428eb95d25",
    "chat_server/session_manager.py": "6613f3d2328adbb29e3fb840e616286004dbdc85583930b348362a5648df0a0b",
    "config.py": "cfe71fd1cbc840d8dec05036e3625725c80aefb481d5e4d6fbdeea0d67b9aea2",
    "core/__init__.py": "1bd3ac123ad19ff9b6dce1c2cbf6038d5095be247cf0582b7196fede4e4292c3",
    "core/alphafold.py": "e486fe6ea36809bf71e9e43c1d92eee517f7be01f49367980210dc28d5050226",
    "core/analysis.py": "667f0f5624e7f0f12af805e8748f8dd8e894d092d8ab157130960501342b1520",
    "core/ebi.py": "7f55a60f692ca7e7ab5a53195286f1f5b10b0a07409dd67d7aaae5007a8f2304",
    "core/opentarget.py": "3aa8cf1600e54dffd9b2ea0b4cea1578f3f9c9dc5ab11b8e6c798401881fdd0b",
    "core/pdb.py": "7ed0c3c74d06b4a962df5f8488bbae000ef86a74023abcbb907122d06f706830",
    "core/uniprot.py": "181f05e1e21d043ec1d5869ba4861af6ecdd73a8e813a5eb9b56cc945d291c4e",
    "interfaces/__init__.py": "110675fb14445c5c0cb549e1f18c35aab2321bd838f503d46474fa8d6df24236",
    "interfaces/langchain/__init__.py": "9e11032282e708230d8b33901a76ea419a09dc0ed3afc5aecc545dde6837e393",
    "interfaces/langchain/agent_graph.py": "f8a6c6a256f12ab41a2a7ebc6cc79959b53d4265fbc5b57e4aad1c23cfde2251",
    "interfaces/langchain/agent_mode_chat_client.py": "884b445429dec7d8b82ba0f490e076d6918c4cee21efd4ee281f72fc2c14441d",
    "interfaces/langchain/agent_state.py": "9be1aedc2382a90e9ca1edc0ab45ea8978424aba25093839ee073ba9e3228ff3",
    "interfaces/langchain/chat_client.py": "9d7ab0b7f3d9ea247661fa2502642d4d901752ce21c629848f5dafd960bbbd2e",
    "interfaces/langchain/executor.py": "fc6666662caf9ba6d6cfca4b38be36abde64446b7c096eddaa882cefcc706d0a",
    "interfaces/langchain/models.py": "55ec3f7c03aeb1dddfa177db1b9aab6aaac9f710f3606022c73726df2e094f21",
    "interfaces/langchain/planner.py": "063b00c2ca681c088dbd47d461b83602db13549a5001da2743754feafb8b68d4",
    "interfaces/langchain/tools.py": "7bb9126da2f321b778504204bb2c44f9baf95281c5f3f37dbea431e05341c818",
    "interfaces/mcp/__init__.py": "48a8ed7e92226fd00e6dbb4e0040893785af1f9f42d36dba5dd6707c63ea99ae",
    "interfaces/mcp/client.py": "3f6ba1d1a2f367018e7566256ef183eb4f40d4f623b70ae5c7b0efb9c58cc593",
    "interfaces/mcp/server.py": "712c0a3b80654419558dc3c9f98482c4e2619a866dc75d9e4b4284ce0171792c",
    "interfaces/mcp/tools.py": "6b5bbe83f3d0b778db4ee5709e8cb811c3f60410ca2bd5b18f3a117b7264bc46",
    "key_storage/__init__.py": "a7f0a95ac885bf3032954e23e472ec4b405142a456d149085e7b4d452d61bcc0",
    "key_storage/key_manager.py": "1b26db4b8072c407b08136af44d51e06f338c85e352ae810c1bc44e3dea086cf",
    "key_storage/storage_fallback.py": "f9728cd90e9c8c0612c789897cc99892696decb1376264eba4db5c50a000af24",
    "key_storage/validation.py": "bd3ddd0fca601bc5c4fe24f9ded4743a5528fbf5a9249148cad690830c12cdf5",
    "settings/__init__.py": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    "settings/api_key/__init__.py": "61a026d3259c9e3b7ff2edcff2e52e0d3075f669c660fdbdfc249c217ba0d016",
    "settings/api_key/models.py": "4bbbffcc90c285f735445c452d3df55b1e8330712694e20c3b91abcb0b734465",
    "settings/api_key/settings.py": "9857909001a9ae70db756961d9ca50c5eddaf9ad38aa33237858ba45076af214",
    "utils/__init__.py": "0478a6f872f0ab62342256b6fae231e778aa8d12980da037c4f643a2a381140e",
    "utils/constants.py": "1c5bca9c2c8e73998b2f871502816dc7d72bf97059bf0cdfcfb9f3bd74810393",
    "utils/env.py": "01b6175ce38d77f70addbbb5b1c0f011687f11a82d8e8586ae92cc75cf4b0526",
    "utils/http_client.py": "09afab2bf565d3ed6296e2d9a186c3e9cb1d682b0bc69d85942b9ab3779bd3e0"
  },
  "patches": {
    "core/uniprot.py": [
      {
        "from": "            return \"\" if expected_format == \"text\" else {}",
        "to": "            raise RuntimeError(f\"UniProt request failed for {url}: {e}\") from e"
      },
      {
        "from": "        return data or \"\"",
        "to": "        if not isinstance(data, str) or not data.strip() or not data.startswith(\">\") or not \"\".join(data.splitlines()[1:]).strip():\n            raise ValueError(f\"No FASTA sequence retrieved for {uniprot_code}\")\n        return data"
      },
      {
        "from": "        if not isinstance(data, dict) or \"error\" in data:\n            return []",
        "to": "        if not isinstance(data, dict) or \"error\" in data:\n            raise ValueError(f\"UniProt cross-reference request failed for {uniprot_id}: {data}\")"
      }
    ],
    "core/ebi.py": [
      {
        "from": "            return []\n        except Exception as e:",
        "to": "            raise RuntimeError(f\"EBI disease request failed: {e}\") from e\n        except Exception as e:"
      },
      {
        "from": "            return []\n\n        data: dict[str, Any]",
        "to": "            raise RuntimeError(f\"EBI disease request failed: {e}\") from e\n\n        data: dict[str, Any]"
      },
      {
        "from": ".startswith(\"EFO\")",
        "to": ".startswith((\"EFO_\", \"MONDO_\"))"
      }
    ],
    "core/pdb.py": [
      {
        "from": "            ligands = []",
        "to": "            ligands = []\n            chemical_components = {}"
      },
      {
        "from": "                    if entry_resp.status_code != 200:\n                        continue",
        "to": "                    entry_resp.raise_for_status()"
      },
      {
        "from": "                        if ligand_resp.status_code != 200:\n                            continue",
        "to": "                        ligand_resp.raise_for_status()"
      },
      {
        "from": "                        ligands.append(ligand_data)",
        "to": "                        comp_id = ligand_data.get(\"pdbx_entity_nonpoly\", {}).get(\"comp_id\")\n                        if not isinstance(comp_id, str) or not comp_id.isalnum():\n                            raise ValueError(\"RCSB nonpolymer entity has no valid chemical component ID\")\n                        component_url = f\"https://data.rcsb.org/rest/v1/core/chemcomp/{comp_id}\"\n                        if comp_id not in chemical_components:\n                            component_response = await client.get(component_url, timeout=10)\n                            component_response.raise_for_status()\n                            component = component_response.json()\n                            if component.get(\"chem_comp\", {}).get(\"id\") != comp_id:\n                                raise ValueError(\"RCSB chemical component identity mismatch\")\n                            chemical_components[comp_id] = component\n                        component = chemical_components[comp_id]\n                        ligand_data.update({\n                            \"ligand_id\": comp_id,\n                            \"name\": component[\"chem_comp\"].get(\"name\"),\n                            \"formula\": component[\"chem_comp\"].get(\"formula\"),\n                            \"smiles\": component.get(\"rcsb_chem_comp_descriptor\", {}).get(\"SMILES\"),\n                            \"chemical_component_source\": component_url,\n                        })\n                        ligands.append(ligand_data)"
      }
    ],
    "core/opentarget.py": [
      {
        "from": "                data: dict[str, Any] = response.json()\n                return data",
        "to": "                data: dict[str, Any] = response.json()\n                if data.get(\"errors\"):\n                    raise ValueError(f\"OpenTargets GraphQL errors: {data['errors']}\")\n                return data"
      },
      {
        "from": "                return None\n\n    # Disease",
        "to": "                raise RuntimeError(f\"OpenTargets request failed: {e}\") from e\n\n    # Disease"
      },
      {
        "from": "            knownDrugs{\n                count\n                rows{\n                    targetId\n                    drugId\n                    drugType\n                    approvedName\n                }\n            }",
        "to": "            drugAndClinicalCandidates{\n                count\n                rows{\n                    maxClinicalStage\n                    drug{ id drugType name }\n                }\n            }"
      },
      {
        "from": "            target_info = await self.fetch_target_details_info(row[\"target\"][\"id\"])",
        "to": "            target_info = await self.fetch_target_details_info(row[\"target\"][\"id\"])\n            if target_info is None:\n                raise ValueError(f\"OpenTargets returned no details for {row['target']['id']}\")"
      }
    ],
    "interfaces/mcp/tools.py": [
      {
        "from": "ontology matches (EFO terms)",
        "to": "ontology matches (EFO or MONDO disease IDs)"
      },
      {
        "from": "genetic constraints, and known drugs from OpenTargets ",
        "to": "genetic constraints, and drug/clinical-candidate associations from OpenTargets "
      },
      {
        "from": "\"description, tractability data, and drug associations relevant to the disease. \"",
        "to": "\"description, tractability data, and target-level drugAndClinicalCandidates (including investigational drugs). \"\n                \"These target-level associations do not establish approval or efficacy for the queried disease. \""
      },
      {
        "from": "\"`get_top_pdb_ids_for_uniprot`, or `analyze_sequence_properties`. \"",
        "to": "\"or `analyze_sequence_properties`. \""
      }
    ],
    "interfaces/mcp/server.py": [
      {
        "from": "ontology matches (EFO terms)",
        "to": "ontology matches (EFO or MONDO disease IDs)"
      },
      {
        "from": "genetic constraints, and known drugs from OpenTargets.",
        "to": "genetic constraints, and drug/clinical-candidate associations from OpenTargets; associations do not establish disease-specific approval or efficacy."
      }
    ]
  }
} as const

const STDIO_SCRIPT = `import contextlib, functools, importlib, sys
with contextlib.redirect_stdout(sys.stderr):
    server = importlib.import_module("drug_discovery_agent.interfaces.mcp.server")
    for name in ["uniprot", "ebi", "opentarget"]:
        module = importlib.import_module("drug_discovery_agent.core." + name)
        module.print = functools.partial(print, file=sys.stderr)
server.mcp.run(transport="stdio")`

// 数据：配方或实际源码；算法：摘要参与缓存身份及逐文件核验。
function digest(value: string): string { return createHash('sha256').update(value).digest('hex') }

// 数据：固定来源及版本；算法：仅匹配已审DEDA，不向其他来源或CLI继承原生传输策略。
export function reviewedDedaNativeObject(repository: string, revision: string, packageName: string, version: string): boolean {
  const pin = DEDA_NATIVE_SOURCE
  return repository.toLowerCase() === pin.repository && revision === pin.revision && packageName === pin.packageName && version === pin.version
}

// 数据：完整源码、定点修改与传输代码；算法：配方变化必定创建独立Provider，避免覆盖旧CLI和缓存。
export function dedaNativeRecipeKey(): string { return digest(JSON.stringify({ source: DEDA_NATIVE_SOURCE, script: STDIO_SCRIPT })) }

// 数据：固定模块原文；算法：只允许摘要一致且唯一的替换点，拒绝未知源码。
export function adaptedDedaSource(path: string, original: string): string {
  if (digest(original) !== DEDA_NATIVE_SOURCE.files[path as keyof typeof DEDA_NATIVE_SOURCE.files]) throw new Error('DEDA module differs from its fixed source: ' + path)
  let result = original
  const changes = DEDA_NATIVE_SOURCE.patches[path as keyof typeof DEDA_NATIVE_SOURCE.patches] ?? []
  for (const item of changes) {
    if (result.split(item.from).length !== 2) throw new Error('DEDA source adaptation is not unique: ' + path)
    result = result.replace(item.from, item.to)
  }
  return result
}

// 数据：受管根目录及相对路径；算法：逐段拒绝链接、缺失或错误文件类型。
async function regularFile(root: string, path: string): Promise<boolean> {
  let current = root
  const segments = path.split('/')
  for (let i = 0; i < segments.length; i++) {
    current = join(current, segments[i]!)
    const info = await lstat(current).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    })
    if (info === undefined) return false
    if (info.isSymbolicLink() || (i < segments.length - 1 ? !info.isDirectory() : !info.isFile())) throw new Error('Unsafe DEDA installed path: ' + path)
  }
  return true
}

// 数据：托管venv、41个原模块与6个适配模块；算法：先核对全部原文，再保存原文和账本；复用仅核对，不修补未知修改。
export async function dedaNativeLaunch(root: string): Promise<{ args: string[]; sourceEvidence: Record<string, string> }> {
  const versions = await readdir(join(root, 'venv', 'lib')).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [] as string[]
    throw error
  })
  const candidates = ['venv/Lib/site-packages', ...versions.filter(v => /^python3\.\d+$/.test(v)).map(v => `venv/lib/${v}/site-packages`)]
  const sites: string[] = []
  for (const site of candidates) if (await regularFile(root, site + '/drug_discovery_agent/interfaces/mcp/server.py')) sites.push(site)
  if (sites.length !== 1) throw new Error('DEDA native object must have one installed package')
  const site = sites[0]!, backupName = 'dsh-med-deda-originals.json', ledgerName = 'dsh-med-deda-adaptation.json'
  const hasLedger = await regularFile(root, ledgerName), hasBackup = await regularFile(root, backupName)
  if (hasBackup !== hasLedger) throw new Error('Incomplete DEDA source adaptation receipt')
  const originals: Record<string, string> = hasBackup ? JSON.parse(await readFile(join(root, backupName), 'utf8')) : {}
  if (hasBackup && (originals === null || Array.isArray(originals) || Object.keys(originals).sort().join('\0') !== Object.keys(DEDA_NATIVE_SOURCE.patches).sort().join('\0'))) throw new Error('DEDA source backup has unexpected modules')
  const pending: { path: string; content: string }[] = []
  const evidence: Record<string, string> = { 'pyproject.toml': DEDA_NATIVE_SOURCE.manifestSha256 }
  const records = []
  for (const [path, originalSha256] of Object.entries(DEDA_NATIVE_SOURCE.files)) {
    const file = site + '/drug_discovery_agent/' + path
    if (!await regularFile(root, file)) throw new Error('Missing DEDA installed module: ' + path)
    const installed = await readFile(join(root, file), 'utf8')
    const patched = Object.hasOwn(DEDA_NATIVE_SOURCE.patches, path)
    const original = hasLedger && patched ? originals[path] : installed
    if (typeof original !== 'string') throw new Error('Missing DEDA original source backup')
    const adapted = adaptedDedaSource(path, original), adaptedSha256 = digest(adapted)
    if (hasLedger && installed !== adapted) throw new Error('DEDA installed module changed after source adaptation: ' + path)
    if (!hasLedger && patched) { originals[path] = original; pending.push({ path: file, content: adapted }) }
    records.push({ path, originalSha256, adaptedSha256 })
    evidence['drug_discovery_agent/' + path] = originalSha256
    if (patched) evidence['drug_discovery_agent/' + path + ':adapted'] = adaptedSha256
  }
  const record = { schemaVersion: 1, recipe: dedaNativeRecipeKey(), modules: records }
  if (hasLedger) {
    if (JSON.stringify(JSON.parse(await readFile(join(root, ledgerName), 'utf8'))) !== JSON.stringify(record)) throw new Error('DEDA adaptation ledger differs from its recipe')
  } else {
    await writeFile(join(root, backupName), JSON.stringify(originals, null, 2) + '\n', { flag: 'wx' })
    for (const file of pending) await writeFile(join(root, file.path), file.content)
    await writeFile(join(root, ledgerName), JSON.stringify(record, null, 2) + '\n', { flag: 'wx' })
  }
  evidence['dsh-med-deda-native-recipe'] = dedaNativeRecipeKey()
  return { args: ['-I', '-B', '-X', 'utf8', '-c', STDIO_SCRIPT], sourceEvidence: evidence }
}
