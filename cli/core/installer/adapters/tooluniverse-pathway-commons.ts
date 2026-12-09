import { catalogLocatorKey } from '../../catalog/catalog-locator.js'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'
import type { InstallPlan } from '../engine/types.js'

export const TOOLUNIVERSE_PATHWAY_COMMONS = {
  repository: 'https://github.com/mims-harvard/tooluniverse',
  revision: '80b9a9331bdb336319c7c69f365e892aec342691',
  target: 'github:mims-harvard/tooluniverse?mcp=mcp-pathway-commons',
  specifier: 'pypi:tooluniverse@1.5.1?entrypoint=tooluniverse-smcp-stdio',
  packageName: 'tooluniverse',
  entrypoint: 'tooluniverse-smcp-stdio',
  version: '1.5.1',
  integrity: 'sha256:c3879d3c304616045bfbaa2557abcc60897166bfa44f907881debf68152bcc18',
  serverName: 'tooluniverse-pathway-commons',
  requirement: 'mcp==1.30.0',
  module: 'tooluniverse/pathway_commons_tool.py',
  moduleSha256: '8457488f3d48dd4ddf2aec0980312398fdeb503114a79a0c74b695728e0d5117',
  tools: ['pc_get_interactions', 'pc_search_pathways'],
} as const

const pin = TOOLUNIVERSE_PATHWAY_COMMONS

export function isPathwayCommonsTool(name: string | undefined): boolean {
  return pin.tools.some(tool => tool === name)
}

export function isPathwayCommonsEntry(entry: CatalogUnitEntry): boolean {
  return entry.type === 'mcp' && entry.provider === 'mcp:mims-harvard/tooluniverse'
    && entry.install?.source === pin.target && entry.source.repository.toLowerCase() === pin.repository
    && entry.source.revision === pin.revision && isPathwayCommonsTool(entry.sourceName)
}

export function isPathwayCommonsDistribution(distribution: CatalogEntry | undefined): boolean {
  return distribution?.id === pin.target && distribution.type === 'mcp' && distribution.providerRef === 'mcp:mims-harvard/tooluniverse'
    && distribution.source.repository.toLowerCase() === pin.repository && distribution.source.revision === pin.revision
    && distribution.install.specifier === pin.specifier && distribution.install.serverName === pin.serverName
    && distribution.install.integrities?.['linux-x64'] === pin.integrity
    && JSON.stringify(distribution.install.pythonRequirements) === JSON.stringify([pin.requirement])
}

export function isPathwayCommonsPlan(plan: InstallPlan): boolean {
  const d = plan.details
  const target = catalogLocatorKey(plan.requestedSource)
  return plan.type === 'mcp' && [pin.target, pin.target + '#' + pin.revision].includes(target)
    && plan.revision === pin.revision && plan.resolvedSource === pin.specifier
    && d.providerKind === 'pypi' && d.transport === 'stdio' && d.serverName === pin.serverName
    && d.packageName === pin.packageName && d.entrypoint === pin.entrypoint && d.version === pin.version && d.integrity === pin.integrity
    && JSON.stringify(d.pythonRequirements) === JSON.stringify([pin.requirement])
    && d.args?.length === 0 && d.selectionAdapter === undefined
    && (d.expectedTool === undefined || isPathwayCommonsTool(d.expectedTool))
}

export const pathwayCommonsProgram = String.raw`import contextlib
import hashlib
import importlib.metadata
import json
from pathlib import Path
import re
import sys
from types import SimpleNamespace
from typing import Literal

package = importlib.metadata.distribution("tooluniverse")
module_file = Path(package.locate_file("${pin.module}"))
if package.version != "${pin.version}" or module_file.is_symlink() or not module_file.is_file():
    raise RuntimeError("Unexpected ToolUniverse Pathway Commons module")
if hashlib.sha256(module_file.read_bytes()).hexdigest() != "${pin.moduleSha256}":
    raise RuntimeError("ToolUniverse Pathway Commons module differs from the reviewed release")

with contextlib.redirect_stdout(sys.stderr):
    import requests
    from mcp.server.fastmcp import FastMCP

    legacy = importlib.import_module("tooluniverse.pathway_commons_tool")

if Path(legacy.__file__).resolve() != module_file.resolve():
    raise RuntimeError("Pathway Commons import differs from the verified module")

def public_get(url, *, params, timeout):
    media_type = {
        "https://www.pathwaycommons.org/pc2/search": "application/json",
        "https://www.pathwaycommons.org/pc2/graph": "text/plain",
    }.get(url)
    if media_type is None:
        raise ValueError("Unexpected Pathway Commons endpoint")
    data = bytearray()
    with requests.get(url, params=params, timeout=(10, timeout), stream=True, allow_redirects=False) as response:
        response.raise_for_status()
        content_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        if response.status_code != 200 or content_type != media_type:
            raise ValueError("Unexpected Pathway Commons response")
        for chunk in response.iter_content(chunk_size=65536):
            data.extend(chunk)
            if len(data) > 16 * 1024 * 1024:
                raise ValueError("Pathway Commons response exceeds 16 MiB")
    text = data.decode("utf-8")
    return SimpleNamespace(text=text, json=lambda: json.loads(text), raise_for_status=lambda: None)

# Preserve the original action dispatch and response formats. The bounded
# HTTP reader applies to this legacy module in the Pathway Commons process.
legacy.requests = SimpleNamespace(get=public_get)
tool = legacy.PathwayCommonsTool({"name": "Pathway Commons"})
server = FastMCP("ToolUniverse Pathway Commons")

@server.tool()
def pc_search_pathways(action: Literal["search_pathways"], keyword: str, datasource: str | None = None, limit: int = 10) -> dict:
    """Search the public Pathway Commons pathway catalogue."""
    if not keyword.strip() or len(keyword) > 4096 or limit < 0 or datasource is not None and len(datasource) > 256:
        raise ValueError("Invalid Pathway Commons search arguments")
    return tool.run({"action": action, "keyword": keyword, "datasource": datasource, "limit": limit})

@server.tool()
def pc_get_interactions(action: Literal["get_interaction_graph"], gene_list: list[str]) -> dict:
    """Retrieve the Pathway Commons neighbourhood as SIF interactions."""
    if not gene_list or len(gene_list) > 100 or not all(re.fullmatch(r"[A-Za-z0-9_.:-]{1,64}", gene) for gene in gene_list):
        raise ValueError("Expected a list of Pathway Commons gene symbols or identifiers")
    return tool.run({"action": action, "gene_list": gene_list})

server.run(transport="stdio")`

export function pathwayCommonsLaunch(command: string, plan: InstallPlan) {
  if (!isPathwayCommonsPlan(plan)) return undefined
  return { command, args: ['-B', '-I', '-X', 'utf8', '-c', pathwayCommonsProgram] }
}
