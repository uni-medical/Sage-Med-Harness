const repository = 'dogeplusplus/bio-agents-mcp'
const commit = 'dc5928a85de49cf34d1d9f97a5ddd9ea1cede3d1'
const tools = new Set([
  'aggregation_group_provenance', 'branched_entity', 'branched_entity_instance',
  'chemical_component', 'drugbank_annotations', 'get_residue_chains', 'non_polymer_entity',
  'non_polymer_entity_instance', 'pairwise_polymeric_interface_description',
  'pdb_cluster_data_aggregation', 'pdb_cluster_data_aggregation_method', 'polymer_entity',
  'polymer_entity_instance', 'pubmed_annotations', 'structural_assembly_description', 'structure',
  'uniprot_annotations',
])

export const pdbStdioRevision = 'protein-data-bank-stdio'

function isPdbToolPlan(plan) {
  return plan?.type === 'mcp' && plan.revision === commit
    && plan.details?.repository === `https://github.com/${repository}` && tools.has(plan.details.expectedTool)
}

export function isLegacyPdbPlan(plan) {
  return isPdbToolPlan(plan) && plan.verification === 'provider-metadata' && plan.requiresAllowUnreviewed === true
    && plan.resolvedSource === `github:${repository}?path=protein_data_bank_mcp#${commit}`
    && plan.details.providerKind === 'github-pypi' && plan.details.transport === 'http'
    && plan.details.packageName === 'protein_data_bank_mcp' && plan.details.version === '0.1.0'
    && plan.details.bin === 'mcp' && plan.details.serverName === 'mcp-74a2f3b6'
    && JSON.stringify(plan.details.envRefs) === '["PDB_MCP_HOST","PDB_MCP_PORT"]'
    && JSON.stringify(plan.details.requiredArgs) === '["endpoint_url"]'
}

export function isReviewedPdbPlan(plan) {
  return isPdbToolPlan(plan) && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.resolvedSource === `github:${repository}?path=protein_data_bank_mcp%2Fsrc&bin=mcp_server#${commit}`
    && plan.details.providerKind === 'github-python' && plan.details.transport === 'stdio'
    && plan.details.serverName === 'protein-data-bank' && plan.details.pythonModule === 'protein_data_bank_mcp.server'
    && plan.details.pythonObject === 'mcp_server' && plan.details.envRefs === undefined && plan.details.requiredEnvRefs === undefined
    && plan.details.sourceIntegrity === 'sha256:7ace6f20c09de29e08c3fcd9fbbaf14a164612bcf257ed5f3073451b52253529'
    && Array.isArray(plan.details.pythonRequirements) && plan.details.pythonRequirements.includes('mcp==1.30.0')
    && plan.details.installedSourceIntegrity === 'sha256:3f4e9c7767d03f4d596fdc82f08c851f0b325de6cfcaaa86b57c21efb018acf1'
}
