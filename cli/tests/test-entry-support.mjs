// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {test} from 'node:test'
import {Ajv2020} from 'ajv/dist/2020.js'
import {parseEntryIndex} from '../core/catalog/entry-index.ts'
import {parseEntrySupportReferences, parsePackageInstallationObservation} from '../core/catalog/entry-support.ts'
import {PACKAGE_ROOT, REPO_PATHS} from '../core/shared/paths.ts'

const bytes = path => readFileSync(resolve(PACKAGE_ROOT, path))
const json = path => JSON.parse(bytes(path))
const sha = data => createHash('sha256').update(data).digest('hex')
const {support} = json(REPO_PATHS.devOverrides)
const schemas = ['entry-index', 'entry', 'entry-support'].map(name => json('docs/schemas/' + name + '.schema.json'))
const ajv = new Ajv2020({strictTypes: false, ownProperties: true, keywords: ['_locked']})
const [indexSchema, semanticSchema, supportSchema] = schemas

function validate(check, data, label) {
  if (!check(data)) assert.fail(label + ': ' + ajv.errorsText(check.errors))
}

test('the published catalog, semantic rows and policy resolve the same pinned support files', () => {
  validate(ajv.compile(supportSchema), support, 'overrides.support')
  const refs = new Map()
  for (const binding of support.bindings) {
    const r = parseEntrySupportReferences(binding.references)
    for (const id of binding.entryIds) {
      assert.ok(!refs.has(id), id)
      refs.set(id, r)
    }
    assert.equal(sha(bytes(r.configuration)), r.configurationSha256)
    assert.equal(sha(bytes(r.installationObservation)), r.installationObservationSha256)
    const observation = parsePackageInstallationObservation(json(r.installationObservation))
    for (const proof of observation.evidence) assert.equal(sha(bytes(proof.path)), proof.sha256)
  }
  const index = json(REPO_PATHS.entryIndex)
  validate(ajv.compile(indexSchema), index, 'entry index')
  const product = parseEntryIndex(index)
  for (const entry of product.entries) if (entry.support) assert.deepEqual(entry.support, refs.get(entry.id), entry.id)

  const manifest = json(REPO_PATHS.semanticsManifest)
  const semantics = bytes(REPO_PATHS.semanticsEntriesJsonl)
  assert.equal(manifest.entries_file, REPO_PATHS.semanticsEntriesJsonl)
  assert.equal(sha(semantics), manifest.entries_sha256)
  const check = ajv.compile(semanticSchema)
  const lines = semantics.toString('utf8').trimEnd().split('\n')
  assert.equal(lines.length, manifest.entry_count)
  for (const line of lines) {
    const entry = JSON.parse(line)
    validate(check, entry, entry.id)
    if (entry.support) assert.deepEqual(entry.support, refs.get(entry.id), entry.id)
  }
})

test('all three support schemas and the CLI reject obsolete prefixes and misplaced references', () => {
  const rules = [indexSchema.$defs.entry.properties.support, semanticSchema.properties.support, supportSchema.$defs.references]
  const valid = support.bindings[0].references
  const checks = rules.map(rule => ajv.compile(rule))
  for (const check of checks) validate(check, valid, 'valid references')
  for (const key of ['configuration', 'installationObservation']) {
    const filename = valid[key].split('/').at(-1)
    for (const value of [
      valid[key].replace(REPO_PATHS.devEvidenceDir, 'data/sources'),
      valid[key].replace(filename, '../' + filename),
      valid[key === 'configuration' ? 'installationObservation' : 'configuration'],
    ]) {
      const bad = {...valid, [key]: value}
      for (const check of checks) assert.equal(check(bad), false, value)
      assert.throws(() => parseEntrySupportReferences(bad), /documented directory/)
    }
  }
  const observation = json(valid.installationObservation)
  const proof = observation.evidence[0]
  proof.path = proof.path.replace(REPO_PATHS.devEvidenceDir, 'data/sources')
  assert.throws(() => parsePackageInstallationObservation(observation), /documented directory/)
})
