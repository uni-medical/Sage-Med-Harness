import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

assert(process.argv.length <= 3, 'Usage: node verify.mjs [extracted-release-directory]')
const root = path.resolve(process.argv[2] ?? path.dirname(fileURLToPath(import.meta.url)))
const expected = new Map()
for (const line of (await fs.readFile(path.join(root, 'SHA256SUMS'), 'utf8')).trimEnd().split('\n')) {
  const match = /^([a-f0-9]{64})  (.+)$/.exec(line)
  assert(match, 'Invalid SHA256SUMS line')
  const [, digest, name] = match
  assert(!path.isAbsolute(name) && !/[\\:]/.test(name) && name.split('/').every(part => part && part !== '.' && part !== '..'), `Unsafe checksum path: ${name}`)
  assert(!expected.has(name), `Duplicate checksum path: ${name}`)
  expected.set(name, digest)
}
async function check(directory, prefix = '') {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const name = prefix + entry.name
    assert(!entry.isSymbolicLink(), `Unexpected link: ${name}`)
    if (entry.isDirectory()) await check(path.join(directory, entry.name), name + '/')
    else {
      assert(entry.isFile(), `Unexpected special file: ${name}`)
      if (name === 'SHA256SUMS') continue
      assert(expected.has(name), `Unlisted file: ${name}`)
      const actual = createHash('sha256').update(await fs.readFile(path.join(root, name))).digest('hex')
      assert.equal(actual, expected.get(name), `Checksum mismatch: ${name}`)
      expected.delete(name)
    }
  }
}
const files = expected.size
await check(root)
assert.equal(expected.size, 0, `Missing files: ${[...expected.keys()].slice(0, 3).join(', ')}`)
console.log(JSON.stringify({ status: 'passed', files, scope: 'file integrity only; no Host, components, model or API executed' }))
