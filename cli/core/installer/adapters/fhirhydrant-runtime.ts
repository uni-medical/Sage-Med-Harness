// LOCKED: false

const integrity = 'sha512-dHolSX7gDnmV0BxdQC/aJbMWjAmtCpjiv4TrWYnV+KpFym6V1BBlK+sbla4AVDEo5r/yi1k7JkGf9m/AgP2h+Q=='

const configurationRefs = [
  'FHIR_AUTH', 'FHIR_SERVER_URL', 'FHIR_BASE_URL', 'FHIR_VERSION',
  'FHIR_CLIENT_ID', 'FHIR_ACTIVE_KEY', 'FHIR_RETIRED_KEYS', 'FHIR_TOKEN_URL', 'FHIR_JWKS_URL',
  'FHIR_TERMINOLOGY_BASE_URL', 'FHIR_BUNDLE_CAPABILITIES', 'FHIR_METADATA_MODE',
  'FHIR_OPERATIONS', 'FHIR_PAGINATION_PATHS',
]

const toolConfiguration = new Map([
  ['bundle', 'FHIR_BUNDLE_CAPABILITIES'],
  ['code_search', 'FHIR_TERMINOLOGY_BASE_URL'],
  ['terminology_lookup', 'FHIR_TERMINOLOGY_BASE_URL'],
])

type Artifact = { packageName?: string; version?: string; integrity?: string; bin?: string; binEntrypoint?: string }

/** The exact published package defaults to HTTP. Its native DSH route uses stdio. */
export function reviewedFhirHydrantArtifact(artifact: Artifact): boolean {
  return artifact.packageName === 'fhirhydrant' && artifact.version === '0.17.3'
    && artifact.bin === 'fhirhydrant' && artifact.binEntrypoint === 'bin/server.js'
    && artifact.integrity === integrity
}

export function reviewedFhirHydrantSpecifier(install: { specifier: string; integrity?: string } | undefined): boolean {
  return install?.specifier === 'npm:fhirhydrant@0.17.3?bin=fhirhydrant' && install.integrity === integrity
}

export function fhirHydrantConfiguration(environment: NodeJS.ProcessEnv, tool?: string, prepareMcp = false): { envRefs: string[]; requiredEnvRefs: string[] } {
  // The direct service URL takes precedence over the upstream base URL fallback.
  const url = prepareMcp || environment.FHIR_SERVER_URL?.trim() || !environment.FHIR_BASE_URL?.trim() ? 'FHIR_SERVER_URL' : 'FHIR_BASE_URL'
  // Isolated MCP preparation never reads service values. Ask the user to
  // select the auth mode and let the upstream launcher validate SMART settings.
  const auth = prepareMcp ? ['FHIR_AUTH'] : environment.FHIR_AUTH?.trim().toLowerCase() === 'none' ? [] : ['FHIR_CLIENT_ID', 'FHIR_ACTIVE_KEY']
  const toolRef = tool === undefined ? undefined : toolConfiguration.get(tool)
  return {
    envRefs: [...configurationRefs],
    requiredEnvRefs: [url, ...auth, ...(toolRef === undefined ? [] : [toolRef])],
  }
}
