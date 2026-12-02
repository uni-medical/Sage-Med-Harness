import type { MechanismName } from '../../authoring/entry-harness.js'

export interface EcosystemPromptMaterial {
  immutableFields: unknown
  pinnedSource: unknown
  taxonomy: unknown
  entrySchema: unknown
  facts: unknown
  preprocessedInput?: unknown
  mechanismRole?: MechanismName
}
