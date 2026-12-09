import type { ComponentType } from '../../../../core/catalog/marketplace-types.js'
import { buildCliExtractionPrompt } from './cli.js'
import { buildDshPluginExtractionPrompt } from './dsh-plugin.js'
import { buildMcpExtractionPrompt } from './mcp.js'
import { buildSkillExtractionPrompt } from './skill.js'
import type { EcosystemPromptMaterial } from './types.js'

export function buildTypeSpecificEcosystemPrompt(type: ComponentType, material: EcosystemPromptMaterial): string {
  switch (type) {
    case 'mcp': return buildMcpExtractionPrompt(material)
    case 'skill': return buildSkillExtractionPrompt(material)
    case 'cli': return buildCliExtractionPrompt(material)
    case 'dsh-plugin': return buildDshPluginExtractionPrompt(material)
  }
}
