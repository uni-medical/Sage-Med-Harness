// LOCKED: false

import { LineCounter, isMap, parse, parseDocument, stringify } from 'yaml'

const DSH_SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TEXT_FIELD = /^((?:name|description|whenToUse|when_to_use):[ \t]+)(.+?)(\r?)$/

interface ReviewedSkillMetadata {
  name?: string
  description?: string
}

/** Quote descriptive fields where YAML mistakes an unquoted colon for another mapping. */
function parseSkillYaml(source: string) {
  const lineCounter = new LineCounter()
  let document = parseDocument(source, { lineCounter, prettyErrors: false })
  const proseLines = new Set(document.errors.filter(error => ['BLOCK_AS_IMPLICIT_KEY', 'UNEXPECTED_TOKEN'].includes(error.code))
    .map(error => lineCounter.linePos(error.pos[0]).line))
  let repaired = false
  if (proseLines.size > 0) {
    const lines = source.split('\n')
    for (const line of proseLines) {
      const match = TEXT_FIELD.exec(lines[line - 1] ?? '')
      if (match === null) continue
      const key = match[1]!
      const scalar = match[2]!
      const newline = match[3]!
      const comment = scalar.search(/[ \t]+#/)
      const value = (comment < 0 ? scalar : scalar.slice(0, comment)).trimEnd()
      const taggedProse = /^\[[^\[\]]+\][ \t]+\S/.test(value)
      const plainProse = /:[ \t]/.test(value) && !/^["'|>{[\]&*!%@\x60#]|^[-?:](?:[ \t]|$)/.test(value)
      if (!taggedProse && !plainProse) continue
      lines[line - 1] = key + JSON.stringify(value) + (comment < 0 ? '' : scalar.slice(comment)) + newline
      repaired = true
    }
    if (repaired) document = parseDocument(lines.join('\n'), { prettyErrors: false })
  }
  return { document, repaired }
}

/** Keep a Markdown section accidentally placed inside the closing YAML delimiter. */
function readSkillHeader(source: string): { metadata: Record<string, unknown>; markdown: string; repaired: boolean } {
  let { document, repaired } = parseSkillYaml(source)
  let markdown = ''
  if (document.errors.length > 0) {
    const section = /^#{1,6}[ \t]+\S/m.exec(source)
    if (section !== null) {
      const suffix = source.slice(section.index)
      // Other mapping keys after the heading make the boundary ambiguous.
      if (!/^[ \t]*(?:["']?[a-zA-Z_][a-zA-Z0-9_-]*["']?[ \t]*:|\?[ \t])/m.test(suffix)) {
        const candidate = parseSkillYaml(source.slice(0, section.index)).document
        if (candidate.errors.length === 0 && isMap(candidate.contents)) {
          document = candidate
          markdown = suffix
          repaired = true
        }
      }
    }
  }
  if (document.errors.length > 0 || document.contents !== null && !isMap(document.contents)) {
    throw new Error('Skill YAML frontmatter requires review: ' + (document.errors[0]?.code ?? 'expected a mapping'))
  }
  const metadata = document.contents === null ? {} : document.toJS({ maxAliasCount: 100 }) as Record<string, unknown>
  return { metadata, markdown, repaired }
}

/** Check the invocation flags understood by the DSH filesystem Skill provider. */
function validateSkillInvocation(metadata: Record<string, unknown>): void {
  if (['disableModelInvocation', 'modelInvocable', 'userInvocable'].some(key => Object.hasOwn(metadata, key))) {
    throw new Error('Skill invocation policy must use disable-model-invocation and user-invocable')
  }
  for (const key of ['disable-model-invocation', 'user-invocable']) {
    if (!Object.hasOwn(metadata, key)) continue
    const value = metadata[key]
    if (typeof value === 'boolean' || value === 0 || value === 1) continue
    if (typeof value === 'string' && /^(?:true|false|yes|no|on|off|0|1)$/i.test(value)) continue
    throw new Error('Invalid Skill invocation setting: ' + key)
  }
}

/** Emitted Skill bytes must load as written. Only pinned imports may need normalization. */
export function readGeneratedSkillManifest(source: string, expected?: ReviewedSkillMetadata) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  if (!match) throw new Error('SKILL.md requires valid name/description frontmatter between two --- lines')
  const metadata = parse(match[1]!) as Record<string, unknown>
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) throw new Error('SKILL.md requires a YAML mapping')
  validateSkillInvocation(metadata)
  const { name, description } = metadata
  if (typeof name !== 'string' || !DSH_SKILL_NAME.test(name) || name.length > 64) {
    throw new Error('invalid generated Skill name. Use a kebab-case string of at most 64 characters')
  }
  if (typeof description !== 'string' || !description.trim() || description.length > 4000) throw new Error('invalid generated Skill description')
  if (expected?.name !== undefined && expected.name !== name) throw new Error('SKILL.md name must match the declared Skill name')
  if (expected?.description !== undefined && expected.description !== description) throw new Error('SKILL.md description must match the declared Skill description')
  const body = source.slice(match[0].length).trim()
  if (!body) throw new Error('empty Skill instructions')
  return { name, description, body }
}

/** DSH names consist of alphanumeric segments joined by single hyphens. */
function skillRuntimeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** Normalize a pinned manifest without rewriting its body or inferring invocation policy. */
export function normalizeSkillManifest(
  source: string,
  directoryName: string,
  reviewed?: ReviewedSkillMetadata,
): { content: string; name: string } {
  const text = source.replace(/^\uFEFF/, '')
  const preamble = /^(?:[ \t]*\r?\n|[ \t]*<!--[\s\S]*?-->[ \t]*\r?\n)*/.exec(text)![0]
  const rest = text.slice(preamble.length)
  const opening = /^---[ \t]*\r?\n/.exec(rest)
  let metadata: Record<string, unknown> = {}
  let body = text
  let unchanged = false
  if (opening !== null) {
    const afterOpening = rest.slice(opening[0].length)
    const closing = /^---[ \t]*\r?$/m.exec(afterOpening)
    if (closing === null) throw new Error('Skill YAML frontmatter is missing its closing delimiter')
    const parsed = readSkillHeader(afterOpening.slice(0, closing.index))
    metadata = parsed.metadata
    body = preamble + parsed.markdown + afterOpening.slice(closing.index + closing[0].length).replace(/^\n/, '')
    unchanged = source === text && preamble === '' && !parsed.repaired
      && /^---\r?\n$/.test(opening[0]) && /^---\r?$/.test(closing[0])
  } else {
    if (/^(?:---|["']?(?:name|description|disable-model-invocation|user-invocable|allowed-tools)["']?[ \t]*:)/.test(rest)) {
      throw new Error('Skill frontmatter has ambiguous delimiters and requires review')
    }
    if (reviewed === undefined) throw new Error('Skill has no YAML frontmatter or reviewed metadata')
  }

  validateSkillInvocation(metadata)
  const originalName = typeof metadata.name === 'string' && metadata.name.trim() !== '' ? metadata.name : reviewed?.name
  const name = originalName === undefined ? '' : skillRuntimeName(originalName) || skillRuntimeName(directoryName)
  if (!DSH_SKILL_NAME.test(name)) throw new Error('Skill has no valid DSH runtime name')
  const description = typeof metadata.description === 'string' && metadata.description.length > 0
    ? metadata.description : reviewed?.description?.trim()
  if (!description) throw new Error('Skill description is missing and has no reviewed value')
  if (unchanged && name === metadata.name && description === metadata.description) return { content: source, name }

  const header = stringify({ ...metadata, name, description }, { lineWidth: 0, sortMapEntries: true }).trimEnd()
  return { content: '---\n' + header + '\n---\n' + body, name }
}
