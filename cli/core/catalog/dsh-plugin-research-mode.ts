// LOCKED: false
import { parse, stringify } from 'yaml'
import type { ReviewedPluginSourceRecipe } from './dsh-plugin-compatibility.js'

const namespace = 'dsh-research-mode'
const presetMetadata = 'presets/research/preset.yml'
const presetComposition = 'presets/research/agent.cordis.yml'

export const creaitResearchModeSource: ReviewedPluginSourceRecipe = {
  inputs: {
    'cordis.patch.yml': 'd4a0e6135f8d270f225334aeab3b5aa7bf908f74016c0ecc9dedb5af79bab560',
    'lib/config.js': 'a33a91d60aa3a6f8458d3f06acb353cd3655e87f269aeed86510359871d114d4',
    'lib/index.js': 'e650ae16a387c17324dd091aaf583ad18ad683c6cfff74cb2a1df318b7602b96',
    [presetMetadata]: '25c8774e7fc40b8774157447d7cdb38168185cde0f537d47810c13d4fcc2fd8b',
    [presetComposition]: '3e0f42e30c8bfce1a5452b5d8cd4e03b57e2c2b0de6e4e5e1dbc676520be9df5',
  },
  adapt(sources) {
    const metadata = parse(sources.get(presetMetadata)!) as { name?: unknown; description?: unknown; order?: unknown } | null
    if (typeof metadata?.name !== 'string' || typeof metadata.description !== 'string' || typeof metadata.order !== 'number') {
      throw new Error('reviewed Research Mode preset metadata is invalid')
    }
    const composition = sources.get(presetComposition)!
      .replace('    text: >-', '    prefix: >-')
      .replace('- id: workflow-worker-thread', '- id: workflow-ptc')
      .replace("'@deepseek-ai/dsh-workflow-worker-thread'", "'@deepseek-ai/dsh-workflow-ptc'")
    const plugins: unknown = parse(composition)
    if (!Array.isArray(plugins)) throw new Error('reviewed Research Mode preset must contain a list of Cordis entries')

    const config = sources.get('lib/config.js')!
      .replace("import { settingsNamespace } from '@deepseek-ai/dsh-settings';\n", '')
      .replace(`settingsNamespace('${namespace}')`, `'${namespace}'`)
      .replace('.default(WIDTH_AUTO)', '.default(WIDTH_AUTO).volatile()')
    const roster = sources.get('lib/index.js')!
      .replace("import { installSettingsSection } from '@deepseek-ai/dsh-settings';\n", '')
      .replace("import { installPresets } from './preset-install.js';\n", '')
      .replace("import { Config, RESEARCH_SETTINGS_NAMESPACE } from './config.js';\n", '')
      .replace(/export function apply\(ctx, config\) \{[\s\S]+?(?=\n\t\/\/ The control's read\/write path\.)/u, 'export function apply(ctx) {\n')

    // The native registry composes the preset, and Settings Forms binds to the roster entry ID.
    const patch = [{ insert: [
      { id: namespace, name: '@creait/dsh-research-mode' },
      {
        id: 'preset-research', name: '@deepseek-ai/dsh-agent-preset',
        config: { id: 'research', name: metadata.name, description: metadata.description, order: metadata.order, plugins },
      },
    ] }]
    return { 'cordis.patch.yml': stringify(patch, { lineWidth: 0 }), 'lib/config.js': config, 'lib/index.js': roster }
  },
}
