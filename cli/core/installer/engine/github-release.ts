import type { BinaryPlatform, ForgeSpec } from '../../../dev-commands/forge/types.js'
import { parseForgeSpec } from '../../../dev-commands/forge/spec.js'

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SHA256 = /^[a-f0-9]{64}$/
const PLATFORMS = new Set<BinaryPlatform>(['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'])

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}.${key} is not supported`)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} must be a non-empty string`)
  return value
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} must be a positive safe integer`)
  return value as number
}

interface AssetMapping {
  platform: BinaryPlatform
  name: string
  executable: string
  sha256?: string
}

interface ParsedRecipe {
  repository: string
  tag: string
  allowPrerelease: boolean
  runtime: Record<string, unknown> & { kind: 'binary-cli' | 'archive-cli'; assets: AssetMapping[] }
  forge: Record<string, unknown>
}

function parseRecipe(value: unknown): ParsedRecipe {
  const recipe = record(value, 'recipe')
  exactKeys(recipe, ['schemaVersion', 'repository', 'tag', 'allowPrerelease', 'runtime', 'forge'], 'recipe')
  if (recipe.schemaVersion !== 1) throw new Error('recipe.schemaVersion must be 1')
  const repository = text(recipe.repository, 'recipe.repository')
  if (!REPOSITORY.test(repository) || repository.endsWith('.git')) throw new Error('recipe.repository must be an owner/repository pair')
  const tag = text(recipe.tag, 'recipe.tag')
  if (!TAG.test(tag)) throw new Error('recipe.tag must be an explicit tag without path separators')
  if (recipe.allowPrerelease !== undefined && recipe.allowPrerelease !== true) throw new Error('recipe.allowPrerelease must be true when present')

  const runtime = record(recipe.runtime, 'recipe.runtime')
  const kind = text(runtime.kind, 'recipe.runtime.kind')
  if (kind === 'binary-cli') exactKeys(runtime, ['kind', 'maxBytes', 'downloadTimeoutMs', 'prefixArgs', 'assets'], 'recipe.runtime')
  else if (kind === 'archive-cli') exactKeys(runtime, ['kind', 'format', 'maxArchiveBytes', 'maxExtractedBytes', 'downloadTimeoutMs', 'stripComponents', 'prefixArgs', 'assets'], 'recipe.runtime')
  else throw new Error('recipe.runtime.kind must be binary-cli or archive-cli')
  if (!Array.isArray(runtime.assets) || runtime.assets.length === 0) throw new Error('recipe.runtime.assets must be a non-empty array')
  const assets = runtime.assets.map((value, index): AssetMapping => {
    const label = `recipe.runtime.assets[${index}]`
    const asset = record(value, label)
    exactKeys(asset, ['platform', 'name', 'executable', 'sha256'], label)
    const platform = text(asset.platform, `${label}.platform`)
    if (!PLATFORMS.has(platform as BinaryPlatform)) throw new Error(`${label}.platform is not supported`)
    const mapping: AssetMapping = {
      platform: platform as BinaryPlatform,
      name: text(asset.name, `${label}.name`),
      executable: text(asset.executable, `${label}.executable`),
    }
    if (asset.sha256 !== undefined) {
      const sha256 = text(asset.sha256, `${label}.sha256`)
      if (!SHA256.test(sha256)) throw new Error(`${label}.sha256 must be a lowercase SHA-256 digest`)
      mapping.sha256 = sha256
    }
    return mapping
  })
  if (new Set(assets.map(asset => asset.platform)).size !== assets.length) throw new Error('recipe.runtime.assets contains duplicate platforms')
  if (new Set(assets.map(asset => asset.name)).size !== assets.length) throw new Error('recipe.runtime.assets contains duplicate asset names')

  return {
    repository,
    tag,
    allowPrerelease: recipe.allowPrerelease === true,
    runtime: { ...runtime, kind, assets } as ParsedRecipe['runtime'],
    forge: record(recipe.forge, 'recipe.forge'),
  }
}

function releaseDigest(value: unknown, label: string): string | undefined {
  if (value === null || value === undefined) return undefined
  const digest = text(value, label)
  if (!digest.startsWith('sha256:') || !SHA256.test(digest.slice(7))) throw new Error(`${label} must be a sha256 digest`)
  return digest.slice(7)
}

/** Return the public GitHub API endpoint for the exact release pinned by a recipe. */
export function githubReleaseApiUrl(recipeValue: unknown): string {
  const recipe = parseRecipe(recipeValue)
  return `https://api.github.com/repos/${recipe.repository}/releases/tags/${recipe.tag}`
}

/** Resolve a fixed GitHub Release snapshot into an existing binary or archive Forge spec. */
export function resolveGithubRelease(recipeValue: unknown, releaseValue: unknown): { spec: ForgeSpec; source: Record<string, unknown> } {
  const recipe = parseRecipe(recipeValue)
  const release = record(releaseValue, 'release')
  if (release.tag_name !== recipe.tag) throw new Error(`release.tag_name does not match pinned tag ${recipe.tag}`)
  if (release.draft !== false) throw new Error('release must be published and not a draft')
  if (release.prerelease === true && !recipe.allowPrerelease) throw new Error('release is a prerelease but recipe.allowPrerelease is not true')
  if (release.prerelease !== true && release.prerelease !== false) throw new Error('release.prerelease must be boolean')
  const releaseId = positiveInteger(release.id, 'release.id')
  const publishedAt = text(release.published_at, 'release.published_at')
  const releaseAssets = release.assets
  if (!Array.isArray(releaseAssets)) throw new Error('release.assets must be an array')

  const byteLimit = recipe.runtime.kind === 'binary-cli'
    ? positiveInteger(recipe.runtime.maxBytes, 'recipe.runtime.maxBytes')
    : positiveInteger(recipe.runtime.maxArchiveBytes, 'recipe.runtime.maxArchiveBytes')
  const resolvedAssets = recipe.runtime.assets.map((mapping, index) => {
    const matches = releaseAssets.filter(value => record(value, 'release asset').name === mapping.name)
    if (matches.length !== 1) throw new Error(`release asset ${mapping.name} must occur exactly once`)
    const asset = record(matches[0], `release.assets[${index}]`)
    if (asset.state !== 'uploaded') throw new Error(`release asset ${mapping.name} is not uploaded`)
    const size = positiveInteger(asset.size, `release asset ${mapping.name}.size`)
    if (size > byteLimit) throw new Error(`release asset ${mapping.name} exceeds the configured byte limit`)
    const expectedUrl = `https://github.com/${recipe.repository}/releases/download/${recipe.tag}/${encodeURIComponent(mapping.name)}`
    if (asset.browser_download_url !== expectedUrl) throw new Error(`release asset ${mapping.name} has an unexpected download URL`)
    const apiDigest = releaseDigest(asset.digest, `release asset ${mapping.name}.digest`)
    if (apiDigest !== undefined && mapping.sha256 !== undefined && apiDigest !== mapping.sha256) throw new Error(`release asset ${mapping.name} digest does not match the recipe`)
    const sha256 = apiDigest ?? mapping.sha256
    if (sha256 === undefined) throw new Error(`release asset ${mapping.name} has no SHA-256 digest`)
    return {
      platform: mapping.platform,
      executable: mapping.executable,
      source: { kind: 'url' as const, url: expectedUrl, sha256 },
      evidence: { id: positiveInteger(asset.id, `release asset ${mapping.name}.id`), name: mapping.name, size, url: expectedUrl, sha256 },
    }
  })

  const { assets: _assets, ...runtimeDefaults } = recipe.runtime
  const runtime = {
    ...runtimeDefaults,
    artifacts: resolvedAssets.map(({ evidence: _evidence, ...artifact }) => artifact),
  }
  const forge = recipe.forge
  exactKeys(forge, ['package', 'provider', 'verification'], 'recipe.forge')
  const provider = record(forge.provider, 'recipe.forge.provider')
  exactKeys(provider, ['id', 'tools'], 'recipe.forge.provider')
  const spec = parseForgeSpec({
    schemaVersion: 1,
    package: forge.package,
    provider: { ...provider, runtime },
    verification: forge.verification,
  })
  return {
    spec,
    source: {
      schemaVersion: 1,
      kind: 'github-release',
      repository: recipe.repository,
      tag: recipe.tag,
      apiUrl: githubReleaseApiUrl(recipeValue),
      releaseId,
      publishedAt,
      immutable: release.immutable === true,
      assets: resolvedAssets.map(asset => asset.evidence),
    },
  }
}
