const queries = [
  {
    repository: 'longevity-genie/biothings-mcp',
    selector: 'mcp-metadata',
    revision: 'bbfb870f55ee18482200db8492915e59d70f5fe6',
    packageName: 'biothings-mcp',
    version: '0.1.6',
    integrity: 'sha256:3714ce79d19f70dfefcf0ef4cd71ffd04fc60ca54d99aac45af78564b6b8e807',
    serverName: 'biothings-metadata',
    tool: 'get_gene_metadata',
  },
  {
    repository: 'longevity-genie/gget-mcp',
    selector: 'mcp-drug-metadata',
    revision: 'f3c63125e29954c20b3a81d1d5df70405ddf5896',
    packageName: 'gget-mcp',
    version: '0.3.1',
    integrity: 'sha256:a7a4e28df2614d9e59940a269b36de9f4972a6c011c6b90090189219c6ff63bb',
    serverName: 'gget-drug-metadata',
    tool: 'gget_opentargets_drug_metadata',
  },
].map(query => ({
  ...query,
  id: `mcp:${query.repository}/${query.tool}`,
  target: `github:${query.repository}?mcp=${query.selector}`,
}))

export function reviewedLongevityMetadataEntry(entry) {
  if (entry?.type !== 'mcp' || entry.trust !== 'formal' || entry.install?.installability !== 'ready'
    || entry.install.verification !== 'runtime-tested' || entry.install.requiresAllowUnreviewed !== false) return undefined
  return queries.find(query => entry.id === query.id && entry.source?.revision === query.revision
    && entry.source.repository === `https://github.com/${query.repository}` && entry.sourceName === query.tool
    && entry.name === query.tool && entry.install.source === query.target && entry.install.serverName === query.serverName)
}

export function reviewedLongevityMetadataQuery(plan) {
  const query = queries.find(q => plan?.requestedSource === q.target || plan?.requestedSource === `${q.target}#${q.revision}`)
  const d = plan?.details
  if (query && plan.type === 'mcp' && plan.verification === 'catalog-reviewed' && plan.requiresAllowUnreviewed === false
    && plan.revision === query.revision && plan.resolvedSource === `pypi:${query.packageName}@${query.version}?entrypoint=stdio`
    && d?.providerKind === 'pypi' && d.transport === 'stdio' && d.serverName === query.serverName && d.entrypoint === 'stdio'
    && d.packageName === query.packageName && d.version === query.version && d.integrity === query.integrity
    && Array.isArray(d.args) && d.args.length === 0) return query
  return undefined
}
