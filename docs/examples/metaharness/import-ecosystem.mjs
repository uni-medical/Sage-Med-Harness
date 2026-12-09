// LOCKED: false
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {entryAddQueryCommand} from '../../dist/authoring/entry-add-draft.js'
import {checkUserEntryInstallations} from '../../dist/authoring/user-entry-install-check.js'

/** 数据：仓库内已审的两个固定示例；算法：复用 add 导入、摘要采纳与实际准入，不请求模型或新增生态接口。 */
async function main() {
  const examples = [
    {name: 'medical-evidence-context', role: 'contextMemory', query: 'medical-evidence-context：在系统上下文加入证据来源、日期和未解决项要求', directory: 'context', independent: 'context/independent.mjs'},
    {name: 'ehr-cohort-audit', role: 'environment', query: 'ehr-cohort-audit：合成住院队列肌酐基线、三十天再入院和数据质量审计', directory: 'cohort/plugin', checks: 'cohort/conformance.test.mjs', independent: 'cohort/independent.mjs'},
  ]
  const results = []
  for (const example of examples) {
    const path = relative => fileURLToPath(new URL(relative, import.meta.url))
    const options = new Map([
      ['--paper', JSON.stringify([path(example.directory + '/method-note.md')])],
      ['--module', path(example.directory + '/index.mjs')], ['--tests', path(example.directory + '/tests.mjs')], ['--role', example.role],
      ...(example.checks ? [['--checks', path(example.checks)]] : []),
    ])
    const draft = await entryAddQueryCommand([example.query], options, false)
    assert(draft.review.phase === 'add' && draft.draft.paper?.module && draft.draft.paper.tests, 'sample import requires frozen local implementation')
    const accepted = await entryAddQueryCommand([], new Map([['--draft', draft.draft.draftId], ['--confirm', draft.review.digest]]), true)
    const entryIds = accepted.draft.localInventory?.entryIds
    assert(entryIds?.length, 'sample registration failed: ' + JSON.stringify({name: example.name, status: accepted.status, next: accepted.next}))
    const checks = await checkUserEntryInstallations(entryIds, undefined, undefined, {force: true, checks: await readFile(path(example.independent))})
    assert(checks.every(result => result.check.admissionVersion === 2 && result.check.status === 'passed'), 'sample admission failed: ' + JSON.stringify({name: example.name, checks}))
    results.push({name: example.name, role: example.role, entryIds, ready: true, checks})
  }
  process.stdout.write(JSON.stringify({modelCalls: 0, entries: results}, null, 2) + '\n')
}
await main()
