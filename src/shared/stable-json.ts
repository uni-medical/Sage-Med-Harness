/** Serialize JSON with recursively sorted object keys and one trailing newline. */
export function stableJson(value: unknown): string {
  return `${JSON.stringify(sort(value), null, 2)}\n`
}

/** Serialize one compact JSON value with recursively sorted object keys. */
export function stableJsonLine(value: unknown): string {
  return JSON.stringify(sort(value))
}

function sort(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sort)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, child]) => [key, sort(child)]))
  }
  return value
}
