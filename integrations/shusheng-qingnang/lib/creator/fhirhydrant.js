// The only npm service currently approved to carry a fixed transport setting.
export function isFhirHydrantArtifact(details) {
  return details?.providerKind === 'npm' && details.packageName === 'fhirhydrant' && details.version === '0.17.3'
    && details.bin === 'fhirhydrant' && details.binEntrypoint === 'bin/server.js'
    && details.integrity === 'sha512-dHolSX7gDnmV0BxdQC/aJbMWjAmtCpjiv4TrWYnV+KpFym6V1BBlK+sbla4AVDEo5r/yi1k7JkGf9m/AgP2h+Q=='
}
