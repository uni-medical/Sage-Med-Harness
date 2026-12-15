// LOCKED: false
import { loadCatalog } from '../../core/catalog/catalog.js'
import { loadEntryIndex } from '../../core/catalog/entry-index.js'
import { entryQaIdentity, loadEntryQaPolicy } from '../../core/catalog/entry-qa-policy.js'
import { PACKAGE_ROOT } from '../../core/shared/paths.js'
import { catalogHelp, catalogValidationHelp } from '../../bin/cli-routing.js'

/** 数据：catalog 维护子命令参数；算法：分发 validate / rebind / recover / promote。 */
export async function catalogCommand(args: string[]): Promise<void> {
  const [action, ...rest] = args
  if (!action || ['--help', '-h', '--help-all'].includes(action)) {
    process.stdout.write(catalogHelp)
    return
  }
  if (action === 'validate') {
    if (rest.length === 1 && ['--help', '-h'].includes(rest[0]!)) {
      process.stdout.write(catalogValidationHelp)
      return
    }
    let json = false
    for (const flag of rest) {
      if (flag === '--json') json = true
      else throw new Error('catalog validate only accepts --json')
    }
    const [installTargets, entryIndex, qaPolicy] = await Promise.all([loadCatalog(), loadEntryIndex(), loadEntryQaPolicy(PACKAGE_ROOT)])
    if (entryIndex.unmappedInstallTargets.length > 0) throw new Error(`Entry Index has ${entryIndex.unmappedInstallTargets.length} unmapped install targets`)
    if (installTargets.length !== entryIndex.counts.installTargets) throw new Error('Entry Index install-target count does not match the formal catalog')
    const qaIneligible = entryIndex.entries.filter(entry => entry.trust === 'formal' && qaPolicy.records[entryQaIdentity(entry)]?.eligible !== true).map(entry => entry.id)
    if (qaIneligible.length > 0) throw new Error(`Entry QA policy rejected ${qaIneligible.length} Formal entries (e.g. ${qaIneligible.slice(0, 3).join(', ')})`)
    let qaCredentialGatedFormal = 0
    for (const formalEntry of entryIndex.entries) {
      if (formalEntry.trust !== 'formal') continue
      const qaRecord = qaPolicy.records[entryQaIdentity(formalEntry)]
      if (qaRecord?.startup === 'requires-credentials') {
        if (!formalEntry.install?.requiredEnvRefs?.length || formalEntry.install.installability !== 'configure') {
          throw new Error(`Formal Entry ${formalEntry.id} uses requires-credentials QA without required_env_refs and configure installability`)
        }
        qaCredentialGatedFormal += 1
      }
    }
    const contract = { countingUnit: entryIndex.countingUnit, mcpUnit: entryIndex.mcpUnit, providerIsEntry: entryIndex.providerIsEntry, installTargetIsEntry: entryIndex.installTargetIsEntry }
    const qaSummary = { formalEntriesVerified: entryIndex.counts.formalEntries, credentialGatedFormal: qaCredentialGatedFormal, policyRecords: Object.keys(qaPolicy.records).length }
    const warnings = entryIndex.revisionMismatches.length === 0 ? [] : [`${entryIndex.revisionMismatches.length} component/catalog revision mismatches were isolated from Formal trust`]
    if (json) {
      process.stdout.write(`${JSON.stringify({ valid: true, contract, counts: entryIndex.counts, qaVerifiedFormal: entryIndex.counts.formalEntries, qaCredentialGatedFormal, provenance: entryIndex.provenance, specializedMcpInventories: entryIndex.specializedMcpInventories, revisionMismatches: entryIndex.revisionMismatches, qaPolicy: qaSummary, warnings }, null, 2)}\n`)
    } else {
      process.stdout.write(`catalog valid: ${entryIndex.counts.entries.toLocaleString('en-US')} Entries (${entryIndex.counts.formalEntries.toLocaleString('en-US')} formal / ${entryIndex.counts.candidateEntries.toLocaleString('en-US')} candidate); ${entryIndex.counts.installTargets.toLocaleString('en-US')} install targets; MCP ${entryIndex.counts.mcp.toolEntries.toLocaleString('en-US')} Tool Entries across ${entryIndex.counts.mcp.providers.toLocaleString('en-US')} Providers; ${entryIndex.counts.mcp.specializedProviders.toLocaleString('en-US')} specialized Providers; QA policy verified ${qaSummary.formalEntriesVerified.toLocaleString('en-US')} formal entries (${qaCredentialGatedFormal.toLocaleString('en-US')} credential-gated)\n`)
    }
    return
  }
  if (action === 'recover' && rest.includes('--scope')) {
    const values = [...rest], index = values.indexOf('--scope')
    if (values[index + 1] !== 'intake') throw new Error('catalog recover --scope must be intake; omit --scope for derived catalog recovery')
    values.splice(index, 2)
    if (values.length === 1 && ['--help', '-h'].includes(values[0]!)) {
      process.stdout.write('sagemed-cli-dev catalog recover --scope intake --workspace FILE --apply [--intake-cli FILE] [--json]\n')
      return
    }
    return (await import('../../commands/create/entry-edit-cli.js')).entryMaintenanceCommand(['recover', ...values])
  }
  if (action === 'rebind' || action === 'recover') {
    return (await import('./catalog-maintenance.js')).catalogMaintenanceCommand([action, ...rest])
  }
  throw new Error(`unknown catalog command: ${action}\n${catalogHelp}`)
}
