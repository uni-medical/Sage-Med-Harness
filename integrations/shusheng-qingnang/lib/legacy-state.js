import fs from 'node:fs'

export const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

export function legacyStateUnavailable(kind) {
  return Object.assign(new Error(`Legacy ${kind} state unavailable; original data preserved`), {
    code: 'LEGACY_STATE_UNAVAILABLE', status: 503,
  })
}

/** An existing unreadable or unsupported store is never an empty store. */
export function loadLegacyState(file, kind, initialState, validate) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // A dangling link can report ENOENT while the store itself still exists.
      // Initialize only when the path itself is missing, without touching it.
      try { fs.lstatSync(file) }
      catch (missing) { if (missing?.code === 'ENOENT') return initialState() }
    }
    throw legacyStateUnavailable(kind)
  }
  try {
    const state = JSON.parse(text)
    if (!validate(state)) throw new Error('Unsupported legacy state')
    return state
  } catch {
    // Neither filesystem details nor source bytes belong in a public error.
    throw legacyStateUnavailable(kind)
  }
}
