// LOCKED: false
// Separate source data from instructions, including tag-like text in PDF excerpts.
export function section(name: string, value: unknown) {
  const data = JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
  return '<' + name + '>\n' + data + '\n</' + name + '>'
}
