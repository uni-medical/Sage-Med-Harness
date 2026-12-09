// LOCKED: false
import {isFormalAdmission} from '../../catalog/formal-inventory.js'
import type {UserEntry} from '../../catalog/user-inventory.js'

/** Project a mechanism domain for existing unclassified claims, preserving the task and interface evidence. */
export function paperMechanismAdmission(row: UserEntry): string | undefined {
  if (row.origin === 'paper' && row.entry.type === 'dsh-plugin' && row.entry.harness && row.entry.harness.role !== 'environment' &&
      row.entry.source.repository === 'user-inventory:' + row.id.split('/').at(-1) && row.entry.source.revision === row.version &&
      row.entry.install?.source.startsWith('user-plugin:') && isFormalAdmission(row)) {
    return row.installationCheck!.reportSha256
  }
}

export function paperMechanismCapability(row: UserEntry, claim: UserEntry['capabilities'][number], admission: string | undefined): UserEntry['capabilities'][number] {
  return admission && claim.domain === 'unclassified' && claim.subdomain === 'unclassified'
    ? {...claim, domain: 'agent-harness', subdomain: row.entry.harness!.role}
    : claim
}
