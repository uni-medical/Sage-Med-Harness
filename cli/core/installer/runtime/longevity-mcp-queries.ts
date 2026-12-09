// LOCKED: false
import { catalogLocatorKey } from '../../catalog/catalog-locator.js'
import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { InstallPlan } from '../engine/types.js'

export const BIOTHINGS_METADATA = {
  repository: 'https://github.com/longevity-genie/biothings-mcp',
  revision: 'bbfb870f55ee18482200db8492915e59d70f5fe6',
  packageName: 'biothings-mcp',
  version: '0.1.6',
  integrity: 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807',
  target: 'github:longevity-genie/biothings-mcp?mcp=mcp-metadata',
  serverName: 'biothings-metadata',
  tool: 'get_gene_metadata',
} as const

export const GGET_DRUG_METADATA = {
  repository: 'https://github.com/longevity-genie/gget-mcp',
  revision: 'f3c63125e29954c20b3a81d1d5df70405ddf5896',
  packageName: 'gget-mcp',
  version: '0.3.1',
  integrity: 'sha256:a7a4e28df2614d9e59940a269b36de9f4972a6c011c6b90090189219c6ff63bb',
  target: 'github:longevity-genie/gget-mcp?mcp=mcp-drug-metadata',
  serverName: 'gget-drug-metadata',
  tool: 'gget_opentargets_drug_metadata',
} as const

type MetadataQuery = typeof BIOTHINGS_METADATA | typeof GGET_DRUG_METADATA
const metadataQueries = [BIOTHINGS_METADATA, GGET_DRUG_METADATA]
const wheelSpecifier = (query: MetadataQuery) => `pypi:${query.packageName}@${query.version}?entrypoint=stdio`

export function longevityMetadataTarget(id: string | undefined): MetadataQuery | undefined {
  return metadataQueries.find(query => id === query.target)
}

export function reviewedLongevityMetadataDistribution(entry: CatalogEntry): MetadataQuery | undefined {
  const query = longevityMetadataTarget(entry.id)
  if (query !== undefined && entry.type === 'mcp' && entry.source.repository === query.repository
    && entry.source.revision === query.revision && entry.install.specifier === wheelSpecifier(query)
    && entry.install.serverName === query.serverName && entry.install.integrities?.['linux-x64'] === query.integrity
    && (entry.install.args?.length ?? 0) === 0) return query
  return undefined
}

export function reviewedLongevityMetadataPlan(plan: InstallPlan): MetadataQuery | undefined {
  const target = catalogLocatorKey(plan.requestedSource)
  const query = metadataQueries.find(pin => target === pin.target || target === `${pin.target}#${pin.revision}`)
  const d = plan.details
  if (query !== undefined && plan.type === 'mcp' && plan.verification === 'catalog-reviewed' && !plan.requiresAllowUnreviewed
    && plan.revision === query.revision && plan.resolvedSource === wheelSpecifier(query)
    && d.providerKind === 'pypi' && d.transport === 'stdio' && d.serverName === query.serverName && d.entrypoint === 'stdio'
    && d.packageName === query.packageName && d.version === query.version && d.integrity === query.integrity
    && (d.args?.length ?? 0) === 0) return query
  return undefined
}

const biothingsLauncher = `import contextlib
import sys

with contextlib.redirect_stdout(sys.stderr):
    from fastmcp import FastMCP
    from biothings_mcp.biothings_api import GeneTools

    app = FastMCP('BioThings database metadata')
    queries = GeneTools(app)

@app.tool
async def get_gene_metadata() -> dict:
    """Read the public MyGene.info database statistics and metadata."""
    result = await queries.get_gene_metadata()
    return result if isinstance(result, dict) else result.model_dump(mode='json')

app.run(transport='stdio')`

const ggetLauncher = `import contextlib
import json
import re
import sys

with contextlib.redirect_stdout(sys.stderr):
    import gget
    from fastmcp import FastMCP

    app = FastMCP('Open Targets drug metadata')

@app.tool
def gget_opentargets_drug_metadata(ensembl_id: str, limit: int = 4) -> dict:
    """Read public Open Targets drug associations for a human Ensembl gene."""
    if not re.fullmatch(r'ENSG[0-9]{11}', ensembl_id) or not 1 <= limit <= 10:
        raise ValueError('Expected a human Ensembl gene ID and a limit in 1..10')
    table = gget.opentargets(ensembl_id, resource='drugs', limit=limit, verbose=False)
    return {'records': json.loads(table.to_json(orient='records'))}

app.run(transport='stdio')`

/** Launch one reviewed metadata operation from the pinned wheel over native stdio. */
export function longevityMetadataLaunch(command: string, plan: InstallPlan) {
  const query = reviewedLongevityMetadataPlan(plan)
  if (query === undefined) return undefined
  const script = query === BIOTHINGS_METADATA ? biothingsLauncher : ggetLauncher
  return { command, args: ['-B', '-I', '-X', 'utf8', '-c', script] }
}
