#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { convertGithubRelease, defaultGithubOutput } from './forge/convert.js'
import { buildEcosystemSearchIndex, defaultEcosystemDirectory, defaultTaxonomyPath, ecosystemEntryJson, loadEcosystemEntries, loadEcosystemTaxonomy, searchEcosystemDocuments, writeEcosystemSearchIndex } from './ecosystem/ecosystem-entry.js'
import { buildEcosystemExtractionPrompt, ecosystemUnitInventoryJson, loadEcosystemEntrySchema, loadEcosystemUnitInventory, parseEcosystemExtractionResponse } from './ecosystem/ecosystem-extract.js'
import { enrichEcosystemInventoryFromCheckout } from './ecosystem/ecosystem-context-enrichment.js'
import { writeMcpToolInventories } from './ecosystem/ecosystem-mcp-adapter.js'
import { writeSkillInventory } from './ecosystem/ecosystem-skill-adapter.js'
import { loadSpec } from './forge/spec.js'
import { stableJson } from './shared/stable-json.js'
import { verifyBundle, reportPassed } from './forge/verify.js'
import { writeBundle } from './forge/writer.js'

function usage(): never {
  throw new Error('usage: biomed-forge github <recipe.json> [--install] [--out <directory>] [--release <release.json>] | biomed-forge build <spec.json> --out <directory> | biomed-forge verify <bundle-directory> [--runtime] [--install] | biomed-forge ecosystem validate [--entries <directory>] [--taxonomy <file>] [--json] | biomed-forge ecosystem index --out <file> [--entries <directory>] [--taxonomy <file>] | biomed-forge ecosystem search --query <text> [--entries <directory>] [--taxonomy <file>] [--json] | biomed-forge ecosystem mcp-inventory --source <tools-list.json> --provider <mcp:owner/provider> --out <directory> | biomed-forge ecosystem skill-inventory --source <snapshot.json> --provider <skill:owner/provider> --out <file> | biomed-forge ecosystem enrich-inventory --inventory <file> --source <clean-checkout> --out <file> | biomed-forge ecosystem prompt --inventory <file> --out <file> [--taxonomy <file>] | biomed-forge ecosystem extract --inventory <file> --response <file> --out <file> [--taxonomy <file>]')
}

function optionValue(args: string[], option: string): string | undefined {
  const index = args.indexOf(option)
  if (index === -1) return undefined
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error(`${option} requires a value`)
  return value
}

function assertKnownOptions(args: string[], valueOptions: readonly string[], flagOptions: readonly string[]): void {
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    if (option !== undefined && flagOptions.includes(option)) continue
    if (option !== undefined && valueOptions.includes(option)) {
      if (args[index + 1] === undefined || args[index + 1]?.startsWith('--') === true) throw new Error(`${option} requires a value`)
      index += 1
      continue
    }
    throw new Error(`unknown option: ${option}`)
  }
  for (const option of [...valueOptions, ...flagOptions]) {
    if (args.filter(item => item === option).length > 1) throw new Error(`${option} may only be specified once`)
  }
}

async function main(): Promise<void> {
  const [, , command, target, ...args] = process.argv
  if (command === undefined || target === undefined) usage()
  if (command === 'build') {
    const output = optionValue(args, '--out')
    if (output === undefined) usage()
    const { spec, specDirectory } = await loadSpec(resolve(target))
    const plan = await writeBundle(spec, specDirectory, resolve(output))
    process.stdout.write(`built ${spec.package.name} (${plan.providerId}/${plan.runtimeHash}) at ${resolve(output)}\n`)
    return
  }
  if (command === 'verify') {
    const options = { install: args.includes('--install'), runtime: args.includes('--runtime') }
    const unknown = args.filter(arg => arg !== '--install' && arg !== '--runtime')
    if (unknown.length > 0) throw new Error(`unknown verify option: ${unknown[0]}`)
    const report = await verifyBundle(resolve(target), options)
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
    if (!reportPassed(report, options)) process.exitCode = 1
    return
  }
  if (command === 'github') {
    const releasePath = optionValue(args, '--release')
    const output = optionValue(args, '--out') ?? defaultGithubOutput(target)
    const install = args.includes('--install')
    for (let index = 0; index < args.length; index += 1) {
      const option = args[index]
      if (option === '--install') continue
      if (option === '--release' || option === '--out') {
        if (args[index + 1] === undefined) throw new Error(`${option} requires a value`)
        index += 1
        continue
      }
      throw new Error(`unknown github option: ${option}`)
    }
    const converted = await convertGithubRelease({
      recipePath: resolve(target),
      outputDirectory: resolve(output),
      ...(releasePath === undefined ? {} : { releasePath: resolve(releasePath) }),
      install,
    })
    process.stdout.write(`built and verified ${converted.report.bundle} at ${converted.bundle}\n`)
    return
  }
  if (command === 'ecosystem') {
    assertKnownOptions(args, ['--entries', '--taxonomy', '--inventory', '--response', '--source', '--provider', '--query', '--out'], ['--json'])
    const taxonomyPath = optionValue(args, '--taxonomy')
    if (target === 'mcp-inventory') {
      if (args.includes('--entries') || args.includes('--taxonomy') || args.includes('--inventory') || args.includes('--response') || args.includes('--query') || args.includes('--json')) throw new Error('ecosystem mcp-inventory only accepts --source, --provider and --out')
      const source = optionValue(args, '--source')
      const provider = optionValue(args, '--provider')
      const output = optionValue(args, '--out')
      if (source === undefined || provider === undefined || output === undefined) throw new Error('ecosystem mcp-inventory requires --source, --provider and --out')
      const written = await writeMcpToolInventories(source, provider, output)
      process.stdout.write(`wrote ${written.length} MCP Tool inventories at ${resolve(output)}\n`)
      return
    }
    if (target === 'skill-inventory') {
      if (args.includes('--entries') || args.includes('--taxonomy') || args.includes('--inventory') || args.includes('--response') || args.includes('--query') || args.includes('--json')) throw new Error('ecosystem skill-inventory only accepts --source, --provider and --out')
      const source = optionValue(args, '--source')
      const provider = optionValue(args, '--provider')
      const output = optionValue(args, '--out')
      if (source === undefined || provider === undefined || output === undefined) throw new Error('ecosystem skill-inventory requires --source, --provider and --out')
      await writeSkillInventory(source, provider, output)
      process.stdout.write(`wrote Skill inventory at ${resolve(output)}\n`)
      return
    }
    if (target === 'enrich-inventory') {
      if (args.includes('--entries') || args.includes('--taxonomy') || args.includes('--provider') || args.includes('--response') || args.includes('--query') || args.includes('--json')) throw new Error('ecosystem enrich-inventory only accepts --inventory, --source and --out')
      const inventoryPath = optionValue(args, '--inventory')
      const source = optionValue(args, '--source')
      const output = optionValue(args, '--out')
      if (inventoryPath === undefined || source === undefined || output === undefined) throw new Error('ecosystem enrich-inventory requires --inventory, --source and --out')
      const enriched = await enrichEcosystemInventoryFromCheckout(await loadEcosystemUnitInventory(resolve(inventoryPath)), source)
      const resolvedOutput = resolve(output)
      await mkdir(dirname(resolvedOutput), { recursive: true })
      await writeFile(resolvedOutput, stableJson(ecosystemUnitInventoryJson(enriched)), 'utf8')
      process.stdout.write(`wrote enriched Inventory with ${enriched.facts.length} facts at ${resolvedOutput}\n`)
      return
    }
    if (target === 'prompt' || target === 'extract') {
      if (args.includes('--entries') || args.includes('--source') || args.includes('--provider') || args.includes('--query') || args.includes('--json')) throw new Error(`ecosystem ${target} only accepts --inventory, --response, --out and --taxonomy`)
      const inventoryPath = optionValue(args, '--inventory')
      const output = optionValue(args, '--out')
      if (inventoryPath === undefined || output === undefined) throw new Error(`ecosystem ${target} requires --inventory and --out`)
      const inventory = await loadEcosystemUnitInventory(resolve(inventoryPath))
      const taxonomy = await loadEcosystemTaxonomy(taxonomyPath === undefined ? defaultTaxonomyPath() : resolve(taxonomyPath))
      let content: string
      if (target === 'prompt') {
        if (args.includes('--response')) throw new Error('ecosystem prompt does not accept --response')
        content = buildEcosystemExtractionPrompt(inventory, taxonomy, await loadEcosystemEntrySchema())
      } else {
        const response = optionValue(args, '--response')
        if (response === undefined) throw new Error('ecosystem extract requires --response')
        content = stableJson(ecosystemEntryJson(parseEcosystemExtractionResponse(await readFile(resolve(response), 'utf8'), inventory, taxonomy)))
      }
      const resolvedOutput = resolve(output)
      await mkdir(dirname(resolvedOutput), { recursive: true })
      await writeFile(resolvedOutput, content, 'utf8')
      process.stdout.write(`${target === 'prompt' ? 'wrote extraction prompt' : 'validated candidate Entry'} at ${resolvedOutput}\n`)
      return
    }
    const entriesPath = optionValue(args, '--entries')
    if (args.includes('--inventory') || args.includes('--response') || args.includes('--source') || args.includes('--provider')) throw new Error(`ecosystem ${target} does not accept extraction inputs`)
    const entries = await loadEcosystemEntries(
      entriesPath === undefined ? defaultEcosystemDirectory() : resolve(entriesPath),
      taxonomyPath === undefined ? defaultTaxonomyPath() : resolve(taxonomyPath),
    )
    if (target === 'validate') {
      if (args.includes('--out') || args.includes('--query')) throw new Error('ecosystem validate does not accept --out or --query')
      const result = { entries: entries.length, capabilities: entries.reduce((count, entry) => count + entry.capabilities.length, 0) }
      process.stdout.write(args.includes('--json') ? `${JSON.stringify(result)}\n` : `ecosystem valid: ${result.entries} entries, ${result.capabilities} capabilities\n`)
      return
    }
    if (target === 'index') {
      if (args.includes('--json') || args.includes('--query')) throw new Error('ecosystem index does not accept --json or --query')
      const output = optionValue(args, '--out')
      if (output === undefined) throw new Error('ecosystem index requires --out')
      await writeEcosystemSearchIndex(entries, output)
      process.stdout.write(`indexed ${buildEcosystemSearchIndex(entries).length} search documents at ${resolve(output)}\n`)
      return
    }
    if (target === 'search') {
      if (args.includes('--out')) throw new Error('ecosystem search does not accept --out')
      const query = optionValue(args, '--query')
      if (query === undefined) throw new Error('ecosystem search requires --query')
      const hits = searchEcosystemDocuments(buildEcosystemSearchIndex(entries), query)
      if (args.includes('--json')) process.stdout.write(`${JSON.stringify({ query, results: hits })}\n`)
      else for (const hit of hits) process.stdout.write(`${hit.score}\t${hit.document.id}\t${hit.document.task ?? '-'}\t${hit.document.inputs.join(',') || '-'} -> ${hit.document.outputs.join(',') || '-'}\n`)
      return
    }
    throw new Error(`unknown ecosystem command: ${target}`)
  }
  usage()
}

main().catch((error: unknown) => {
  process.stderr.write(`biomed-forge: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
