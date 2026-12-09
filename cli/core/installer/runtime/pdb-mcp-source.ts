import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import {readIntakeFile} from '../../shared/fs-lock.js'
import { providerTreeIntegrity } from '../engine/shared.js'
import type { InstallPlan } from '../engine/types.js'
import { repoPath } from '../../shared/paths.js'

const repository = 'dogeplusplus/bio-agents-mcp'
const revision = 'dc5928a85de49cf34d1d9f97a5ddd9ea1cede3d1'
const pythonPath = 'protein_data_bank_mcp/src'

export const PDB_MCP = {
  repository: `https://github.com/${repository}`,
  revision,
  target: `github:${repository}?mcp=mcp-74a2f3b6e24b`,
  specifier: `github:${repository}?path=${encodeURIComponent(pythonPath)}&bin=mcp_server#${revision}`,
  serverName: 'protein-data-bank',
  pythonPath,
  module: 'protein_data_bank_mcp.server',
  object: 'mcp_server',
  sourceIntegrity: 'sha256:7ace6f20c09de29e08c3fcd9fbbaf14a164612bcf257ed5f3073451b52253529',
  installedSourceIntegrity: 'sha256:3f4e9c7767d03f4d596fdc82f08c851f0b325de6cfcaaa86b57c21efb018acf1',
} as const

export function isPdbMcpDistribution(entry: CatalogEntry): boolean {
  const pin = PDB_MCP
  return entry.type === 'mcp' && entry.id === pin.target && entry.providerRef === `mcp:${repository}`
    && entry.source.repository === pin.repository && entry.source.revision === pin.revision
    && entry.install.specifier === pin.specifier && entry.install.serverName === pin.serverName
    && entry.install.sourceIntegrity === pin.sourceIntegrity && entry.install.pythonPath === pin.pythonPath
    && entry.install.pythonModule === pin.module && entry.install.pythonObject === pin.object
}

/** Prepare the managed stdio copy. The installer has already verified the original Git tree. */
export async function preparePdbMcpSource(source: string, plan: InstallPlan): Promise<void> {
  const pin = PDB_MCP
  const details = plan.details
  if (plan.type !== 'mcp' || plan.resolvedSource !== pin.specifier || plan.revision !== pin.revision
    || details.repository !== pin.repository || details.providerKind !== 'github-python'
    || details.serverName !== pin.serverName || details.pythonPath !== pin.pythonPath
    || details.pythonModule !== pin.module || details.pythonObject !== pin.object
    || details.sourceIntegrity !== pin.sourceIntegrity || details.installedSourceIntegrity !== pin.installedSourceIntegrity) {
    throw new Error('Protein Data Bank MCP adaptation does not match the reviewed distribution')
  }
  const packageRoot = join(source, pin.pythonPath, 'protein_data_bank_mcp')
  const serverPath = join(packageRoot, 'server.py')
  const server = await readIntakeFile(serverPath, false, 16 * 1024)
  if (server === undefined) throw new Error('Protein Data Bank MCP server module is missing')
  const stdio = server.toString('utf8')
    .replace('import os\n', '')
    .replace('from dotenv import load_dotenv, find_dotenv\n', '')
    .replace('load_dotenv(find_dotenv())\n\nmcp_server = FastMCP(os.environ["PDB_MCP_HOST"],\n                     port=os.environ["PDB_MCP_PORT"])',
      'mcp_server = FastMCP("Protein Data Bank")')
    // Preserve the text MCP response of the legacy tools with the newer SDK.
    .replace('mcp_server.tool()(tool)', 'mcp_server.tool(structured_output=False)(tool)')
  await writeFile(serverPath, stdio)

  for (const [overlay, target] of [
    ['pdb_mcp_rest.py', 'rest_api/utils.py'],
    ['pdb_mcp_storage.py', 'pdb_store/storage.py'],
  ] as const) {
    const path = join(repoPath('installPythonOverlaysDir'), overlay)
    const bytes = await readIntakeFile(path, false, 32 * 1024)
    if (bytes === undefined) throw new Error(`Protein Data Bank MCP overlay is missing: ${overlay}`)
    await writeFile(join(packageRoot, target), bytes)
  }
  if (await providerTreeIntegrity(source) !== pin.installedSourceIntegrity) {
    throw new Error('Protein Data Bank MCP adapted tree does not match the reviewed bytes')
  }
}
