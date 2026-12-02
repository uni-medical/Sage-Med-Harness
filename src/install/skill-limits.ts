// LOCKED: false

/** Shared limits used both while publishing and while installing a reviewed Skill. */
// These are acquisition/install guardrails, not a quality judgement. Biomedical
// Skills often carry reference databases or model assets. Keep the limits
// finite, but do not make a large optional dataset prevent the Skill itself
// from entering the catalog.
export const SKILL_MAX_FILES = 8192
export const SKILL_MAX_FILE_BYTES = 256 * 1024 * 1024
export const SKILL_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024
export const SKILL_LARGE_ASSET_BYTES = 32 * 1024 * 1024
export const SKILL_IGNORED_DIRECTORIES = new Set(['.git', '.hg', '.svn', 'node_modules'])

// Skills may include references, examples, scripts and small datasets. Keep
// generous but finite bounds so a malformed source cannot consume unbounded
// memory or disk during installation.
export const SKILL_HTTP_TIMEOUT_MS = 600_000
export const SKILL_TREE_MAX_RESPONSE_BYTES = 64 * 1024 * 1024

/** Paths which conventionally contain optional data rather than Skill code. */
export function isLikelySkillAsset(path: string): boolean {
  const normalized = path.replaceAll('\\', '/').toLowerCase()
  return /^(?:assets?|data|datasets?|models?|references?)(?:\/|$)/.test(normalized)
}
