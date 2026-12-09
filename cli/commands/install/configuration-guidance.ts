import type { EntryConfiguration } from '../../core/catalog/entry-support.js'

/** Print configuration names and ownership, never values from the user's environment. */
export function configurationGuidance(configuration: EntryConfiguration): string[] {
  const lines = ['configuration: package installation, service connection and business verification are separate.']
  for (const requirement of configuration.requirements) {
    const condition = requirement.condition === undefined ? '' : ` when ${requirement.condition}`
    lines.push(`  ${requirement.scope}: ${requirement.name} (${requirement.required ? 'required' : 'optional'}${condition}) - ${requirement.description}`)
  }
  if (configuration.kind === 'library') {
    lines.push('next: integrate the library into a real MCP server; an API key cannot supply the missing application entrypoint.')
  } else {
    lines.push('next: use an existing deployed service or follow the upstream deployment guide; dependency installation does not deploy it.')
    if (configuration.transport === 'streamable-http') {
      lines.push('connect: dsh-med install "mcp+https://<public-host>/<actual-mcp-path>" --type mcp --server-name <name> --allow-unreviewed')
      lines.push('authentication: if this service uses a static header credential, add --header-env "Authorization=YOUR_TOKEN_ENV" --header-prefix "Authorization=Bearer "; set that environment variable in the Agent runtime.')
    } else {
      lines.push('connect: this source serves SSE; configure its actual /sse URL in a client supporting SSE. A Streamable HTTP registration command is not an SSE adapter.')
    }
    if (configuration.requirements.some(requirement => requirement.kind === 'oauth')) {
      lines.push('oauth: authorize using an OAuth-capable MCP client; this source-package install does not initiate browser login or token refresh. Smithery OAuth support remains a separate existing connection path.')
    }
  }
  lines.push('Only names and environment-variable references belong in catalog/configuration output. Server secrets are configured by the service deployer.')
  return lines
}
