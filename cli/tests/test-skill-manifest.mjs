// LOCKED: false

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { normalizeSkillManifest, readGeneratedSkillManifest } from '../../dist/core/installer/engine/skill-manifest.js'
import { repairPinnedSkillManifest } from '../../dist/core/installer/engine/skill-manifest-repairs.js'
import { installComponent } from '../../dist/core/installer/engine/orchestrate.js'
import { materializeGithubSkill } from '../../dist/core/installer/engine/skill.js'
import { reviewedSkillArchive } from '../../dist/core/installer/engine/skill-archives.js'
import { reviewedSkillTutorials } from '../../dist/core/installer/engine/skill-source-paths.js'
import { entryInstallRequest, findEntry, loadEntryIndex } from '../../dist/core/catalog/entry-index.js'
import { componentHome, resolveSkillImports, snapshotSkill } from '../../integrations/shusheng-qingnang/lib/creator/skill-imports.js'
import { createBundle, normalizeSpec, verifyBundle } from '../../integrations/shusheng-qingnang/lib/creator/bundles.js'
import { acceptsPreparationRevision, installationOperationId } from '../../integrations/shusheng-qingnang/lib/creator/installation-jobs.js'

test('a valid Skill declaration keeps its original bytes', () => {
  const content = '---\r\nname: "valid-skill"\r\ndescription: Example\r\n---\r\nOriginal body.\r\n'
  assert.deepEqual(normalizeSkillManifest(content, 'valid-skill'), { content, name: 'valid-skill' })
})

test('Data Analysis Skill installs offline from the reviewed MIT revision', async () => {
  const index = await loadEntryIndex()
  const legacyId = 'skill:mdbabumiamssm/llms-universal-life-science-and-clinical-skills-/mdbabumiamssm-llms-universal-life-science-and-clinical-skills--skills-re-55e36ff3'
  const canonical = findEntry(index, legacyId)
  assert.ok(canonical)
  assert.equal(canonical.trust, 'formal')
  const repository = 'https://github.com/mdbabumiamssm/LLMs-Universal-Life-Science-and-Clinical-Skills-'
  const selection = 'Skills/Research_Tools/Data_Analysis'
  const revision = 'cdf76d3b94fd3dfe5ea55283b733bf4513313cc0'
  const discovery = '9b94a3cde1d03e30639d2469d3d8672749898a8a'
  assert.equal(reviewedSkillArchive(repository, discovery, selection), undefined)
  const root = await mkdtemp(join(tmpdir(), 'sage-data-analysis-archive-'))
  try {
    const noNetwork = async () => { throw new Error('unexpected network or subprocess in an archived Skill installation') }
    const source = `github:mdbabumiamssm/LLMs-Universal-Life-Science-and-Clinical-Skills-?path=${encodeURIComponent(selection)}#${revision}`
    const result = await installComponent(source, {type: 'skill', entryTrust: 'formal',
      dshHome: root, verificationMode: 'installation', fetch: noNetwork, run: noNetwork})
    assert.equal(result.status, 'installed')
    assert.equal(result.plan.details.subpath, selection)
    assert.equal(result.plan.revision, revision)
    assert.equal(result.plan.requiresAllowUnreviewed, false)
    assert.equal(result.plan.details.skillRuntimeName, 'biomedical-data-analysis')
    const license = await readFile(join(result.installedPath, 'LICENSE'))
    assert.equal(createHash('sha1').update(`blob ${license.length}\0`).update(license).digest('hex'),
      'fd20ace0d7a1193c56d460b1f27ee18dbb6146ec')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the four archived MATLAB Skill Entries install from their exact revision offline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-archived-skills-'))
  try {
    const index = await loadEntryIndex()
    const repository = 'https://github.com/rrmaram2000/matlab-toolbox-skills'
    const revision = '81b41883296bb03ab746d39cea535a1e11296cca'
    const preparationRevision = 'matlab-archived-skills-reviewed'
    const entries = index.entries.filter(entry => entry.type === 'skill' && entry.source.repository === repository)
    assert.equal(entries.length, 4)
    const noNetwork = async () => { throw new Error('unexpected network or subprocess in an archived Skill installation') }
    for (const entry of entries) {
      assert.equal(entry.trust, 'formal')
      const request = entryInstallRequest(entry)
      const result = await installComponent(request.source, {type: 'skill', entryTrust: entry.trust,
        dshHome: root, verificationMode: 'installation', fetch: noNetwork, run: noNetwork})
      assert.equal(result.status, 'installed')
      assert.equal(result.plan.revision, revision)
      assert.equal(result.plan.requiresAllowUnreviewed, false)
      assert.ok(acceptsPreparationRevision(result.plan, preparationRevision))
      assert.equal(acceptsPreparationRevision({ ...result.plan, requiresAllowUnreviewed: true }, preparationRevision), false)
      const argv = ['metaharness', 'install', entry.id, '--json']
      assert.notEqual(installationOperationId(argv, preparationRevision), installationOperationId(argv))
      assert.ok(result.plan.details.skillSourceArchive?.endsWith(revision + '.zip'))
      assert.match(await readFile(join(result.installedPath, 'SKILL.md'), 'utf8'), /^---\r?\n/)
      assert.match(await readFile(join(result.installedPath, 'LICENSE'), 'utf8'), /Copyright \(c\) 2026 Ritish Maram/)
      assert.equal(reviewedSkillArchive(repository, 'a'.repeat(40), result.plan.details.subpath), undefined)
    }
    assert.equal(reviewedSkillArchive(repository, revision, 'skills/matlab-stats-ml-v2'), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the reviewed Data Analysis Skill keeps its tutorial index without fetching undeclared tutorial submodules', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-skill-tutorials-'))
  try {
    const owner = 'mdbabumiamssm'
    const repo = 'LLMs-Universal-Life-Science-and-Clinical-Skills-'
    const revision = '9b94a3cde1d03e30639d2469d3d8672749898a8a'
    const repositoryUrl = `https://github.com/${owner}/${repo}`
    const prefix = 'Skills/Research_Tools/Data_Analysis'
    const source = { owner, repo, revision, repositoryUrl }
    const files = new Map([
      [prefix + '/SKILL.md', '---\nname: data-analysis\ndescription: Example\n---\nSee tutorials/README.md.\n'],
      [prefix + '/tutorials/README.md', 'Original upstream links\n'],
    ])
    const omissions = reviewedSkillTutorials(repositoryUrl, revision, prefix)
    const tree = [...files].map(([path, content]) => ({
      path, type: 'blob', mode: '100644', sha: createHash('sha1').update(`blob ${Buffer.byteLength(content)}\0`).update(content).digest('hex'),
    })).concat(omissions.map(item => ({ path: item.path, type: 'commit', mode: '160000', sha: item.revision })))
    const fetch = async url => {
      if (url.hostname === 'api.github.com') return Response.json({ tree })
      const path = decodeURIComponent(url.pathname).split('/').slice(4).join('/')
      assert.ok(files.has(path), 'only Skill-owned files should be requested')
      return new Response(files.get(path))
    }
    const plan = { details: { subpath: prefix }, warnings: [] }
    await materializeGithubSkill(source, plan, root, fetch)
    assert.equal(omissions.length, 10)
    assert.deepEqual(plan.details.skillSourceMaterialization.omittedTutorials, omissions)
    assert.equal(await readFile(join(root, 'tutorials', 'README.md'), 'utf8'), files.get(prefix + '/tutorials/README.md'))
    tree.push({ path: prefix + '/unknown', type: 'commit', mode: '160000', sha: 'a'.repeat(40) })
    await assert.rejects(materializeGithubSkill(source, { details: { subpath: prefix }, warnings: [] }, root, fetch), /contains a submodule/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the pinned HTTPS Skill installer retains reference and asset files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-skill-attachments-'))
  try {
    const source = { owner: 'example', repo: 'reports', revision: 'b'.repeat(40), repositoryUrl: 'https://github.com/example/reports' }
    const files = new Map([
      ['reports/SKILL.md', Buffer.from('---\nname: reports\ndescription: Read reports\n---\nSee assets/preview.png.\n')],
      ['reports/assets/preview.png', Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x00])],
      ['reports/references/example.txt', Buffer.from('Original example.')],
    ])
    const blob = path => {
      const data = files.get(path)
      return { path, type: 'file', sha: createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex') }
    }
    const directories = new Map([
      ['reports', [blob('reports/SKILL.md'), ...['assets', 'references', 'datasets'].map(name => ({ path: 'reports/' + name, type: 'dir' }))]],
      ['reports/assets', [blob('reports/assets/preview.png')]],
      ['reports/references', [blob('reports/references/example.txt')]],
    ])
    const fetch = async url => {
      if (url.hostname === 'api.github.com') {
        assert.equal(url.searchParams.get('ref'), source.revision)
        const directory = decodeURIComponent(url.pathname).split('/').slice(5).join('/')
        assert.ok(directories.has(directory), 'only the selected Skill and its bundled asset directories should be listed')
        return Response.json(directories.get(directory))
      }
      const path = decodeURIComponent(url.pathname).split('/').slice(4).join('/')
      assert.ok(files.has(path), 'only the selected Skill and its bundled assets should be read')
      return new Response(files.get(path))
    }
    await materializeGithubSkill(source, { details: { subpath: 'reports' }, warnings: [] }, root, fetch)
    for (const [file, bytes] of files) assert.deepEqual(await readFile(join(root, file.slice('reports/'.length))), bytes)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('repairs preamble, run name and unquoted prose without widening invocation', () => {
  const original = '\uFEFF<!-- attribution -->\r\n---\r\nname: Bad_Name\r\ndescription: Reads reports: one at a time\r\ndisable-model-invocation: true\r\nuser-invocable: false\r\n---\r\nOriginal body.\r\n'
  const normalized = normalizeSkillManifest(original, 'reports')
  assert.equal(normalized.name, 'bad-name')
  assert.match(normalized.content, /^---\n/)
  assert.match(normalized.content, /description: "Reads reports: one at a time"/)
  assert.match(normalized.content, /disable-model-invocation: true/)
  assert.match(normalized.content, /user-invocable: false/)
  assert.ok(normalized.content.endsWith('<!-- attribution -->\r\nOriginal body.\r\n'))
  assert.deepEqual(normalizeSkillManifest(normalized.content, 'reports'), normalized)
})

test('preserves Markdown accidentally placed before the closing delimiter', () => {
  const yaml = '---\nname: reports\ndescription: Read reports\nmetadata:\n  owner: example\n'
  const misplaced = '### Usage\n- Read the report.\n'
  const normalized = normalizeSkillManifest(yaml + misplaced + '---\n\nOriginal body.\n', 'reports')
  assert.match(normalized.content, /metadata:\n  owner: example/)
  assert.ok(normalized.content.endsWith('---\n' + misplaced + '\nOriginal body.\n'))
  assert.throws(() => normalizeSkillManifest(yaml + misplaced + 'user-invocable: false\n---\n', 'reports'), /requires review/)
  assert.throws(() => normalizeSkillManifest(yaml + misplaced + 'disable-model-invocation : true\n---\n', 'reports'), /requires review/)
})

test('quotes descriptive text that starts with a bracketed label', () => {
  const source = '---\nname: reports\ndescription: Review reports\nwhen_to_use: [Reports] Review a saved result.\n---\nBody.\n'
  const normalized = normalizeSkillManifest(source, 'reports')
  assert.match(normalized.content, /when_to_use: "\[Reports\] Review a saved result\."/)
  assert.deepEqual(normalizeSkillManifest(normalized.content, 'reports'), normalized)
})

test('recovers a missing declaration from reviewed metadata', () => {
  const content = '# Read reports\n\nOriginal body.\n'
  assert.throws(() => normalizeSkillManifest(content, 'reports'), /no YAML frontmatter/)
  const normalized = normalizeSkillManifest(content, 'reports', { name: 'Read Reports', description: 'Review the reports.' })
  assert.equal(normalized.name, 'read-reports')
  assert.ok(normalized.content.endsWith('---\n' + content))
})

test('reports ambiguous metadata and invalid invocation', () => {
  assert.throws(() => normalizeSkillManifest('---\nname: one\nname: two\ndescription: Example\n---\n', 'reports'), /DUPLICATE_KEY/)
  assert.throws(() => normalizeSkillManifest('---\nname: one\ndescription: Example\nuser-invocable: unknown\n---\n', 'reports'), /Invalid Skill invocation setting/)
})

test('reviewed Skill repairs require both the pinned identity and its original bytes', async () => {
  const inventory = JSON.parse(await readFile(new URL('../../domain_resources/install/patches/skill-manifest-repairs.json', import.meta.url), 'utf8'))
  const { repository, revision, path } = inventory.repairs[0]
  const otherSource = '---\nname: unchanged\ndescription: Example\n---\nOriginal body.\n'
  assert.deepEqual(repairPinnedSkillManifest(otherSource, { repository, revision: '0'.repeat(40), path }), { content: otherSource })
  assert.deepEqual(repairPinnedSkillManifest(otherSource, { repository, revision, path: 'other/SKILL.md' }), { content: otherSource })
  assert.throws(() => repairPinnedSkillManifest(otherSource, { repository, revision, path }), /reviewed repair source digest/)
})

test('installs and snapshots the same normalized Skill over the normal installer entry point', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sage-skill-manifest-test-'))
  const entryId = 'skill:example/reports/reports'
  const skillHome = componentHome(root, entryId)
  try {
    const revision = 'a'.repeat(40)
    const catalog = join(root, 'catalog')
    await mkdir(catalog)
    const source = 'github:example/reports?path=reports#' + revision
    const skillBody = '<!-- attribution -->\n---\nname: Report_Writing\ndescription: Review reports\n---\nBody.\n'
    const image = Buffer.alloc(2 * 1024 * 1024 + 1)
    Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]).copy(image)
    const installed = await installComponent(source, {
      type: 'skill',
      allowUnreviewed: true,
      catalogDirectory: catalog,
      dshHome: skillHome,
      run: async argv => {
        if (argv.includes('checkout')) {
          const skill = join(argv[2], 'reports')
          await mkdir(skill)
          await writeFile(join(skill, 'skill.md'), skillBody)
          await writeFile(join(skill, 'note.txt'), 'Original attachment.')
          await writeFile(join(skill, '.DS_Store'), Uint8Array.of(0xFF))
          await writeFile(join(skill, '.gitignore'), '*.tmp\n')
          const references = join(skill, 'references')
          await mkdir(references)
          for (let i = 0; i < 101; i++) await writeFile(join(references, `note-${i}.txt`), 'Reviewed reference.')
          await writeFile(join(references, 'schema.sql'), 'SELECT 1;\n')
          await writeFile(join(references, '[preview].png'), image)
          await writeFile(join(references, '.npmignore'), '*.png\n')
          await writeFile(join(references, '.env'), '# fixture\n')
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      },
    })
    assert.equal(installed.status, 'installed')
    assert.equal(installed.plan.details.skillRuntimeName, 'report-writing')
    assert.ok((await readdir(installed.installedPath)).includes('SKILL.md'))
    assert.equal(await readFile(join(installed.installedPath, 'note.txt'), 'utf8'), 'Original attachment.')
    const snapshot = await snapshotSkill(root, entryId, installed)
    const manifest = snapshot.contents['SKILL.md'].toString('utf8')
    assert.match(manifest, /name: report-writing/)
    assert.ok(manifest.endsWith('<!-- attribution -->\nBody.\n'))
    assert.equal(Object.hasOwn(snapshot.contents, '.DS_Store'), false)
    assert.ok(Object.hasOwn(snapshot.contents, '.gitignore'))
    assert.deepEqual(snapshot.contents['references/[preview].png'], image)
    assert.equal(snapshot.files.length, 108)
    const operations = join(root, 'ecosystem-state')
    await mkdir(operations, { recursive: true })
    const operationId = 'a'.repeat(64)
    const { contents, ...record } = snapshot
    await writeFile(join(operations, operationId + '.json'), JSON.stringify({ status: 'completed', data: installed, skillSnapshot: record }))
    const spec = { name: 'Report review', instructions: 'Review a sample report.', tools: [],
      entries: [{ id: entryId }], skills: [{ entryId, operationId }] }
    const imagePath = `creator-skills/${snapshot.installationId}/references/[preview].png`
    assert.throws(() => normalizeSpec({ ...spec, files: { [imagePath]: 'model-generated bytes' } }), /unsupported file extension/)
    const bundle = await createBundle(root, {
      experimentId: 'large-skill-fixture', versionId: 'version-one', spec,
    })
    await verifyBundle(bundle)
    assert.equal(bundle.files.filter(file => file.path.startsWith('creator-skills/')).length, Object.keys(contents).length - 3)
    assert.ok(!bundle.files.some(file => /\/\.(?:gitignore|npmignore|env)$/.test(file.path)))
    assert.ok(bundle.files.some(file => file.path.endsWith('/references/schema.sql')))
    const packManifest = JSON.parse(await readFile(join(bundle.directory, 'package.json'), 'utf8'))
    assert.ok(packManifest.files.includes('creator-skills'))
    assert.deepEqual(await readFile(join(bundle.directory, imagePath)), image)
    await writeFile(join(bundle.directory, imagePath), Uint8Array.of(0xFF))
    await assert.rejects(verifyBundle(bundle), /bundle file content or inventory changed/)
    await writeFile(join(installed.installedPath, 'references', '[preview].png'), Uint8Array.of(0xFF))
    await assert.rejects(resolveSkillImports(root, [{ entryId, operationId }]), /installed Skill bytes changed/i)
    await writeFile(join(installed.installedPath, 'SKILL.md'), Uint8Array.of(0xFF))
    await assert.rejects(snapshotSkill(root, entryId, installed), /utf-8/i)
  } finally {
    await rm(skillHome, { recursive: true, force: true })
    await rm(root, { recursive: true, force: true })
  }
})

test('generated Skills are checked as emitted, including the DSH policy and the declared metadata', () => {
  const meta = {name:'review-table', description:'Review: "table" #1'}
  const file = ['---','name: review-table','description: '+JSON.stringify(meta.description),
    'user-invocable: true','disable-model-invocation: false','---','','# Instructions','Count the rows.',''].join('\n')
  assert.deepEqual(readGeneratedSkillManifest(file,meta),{...meta,body:'# Instructions\nCount the rows.'})
  for (const field of ['name','description']) {
    assert.throws(()=>readGeneratedSkillManifest(file,{...meta,[field]:'different'}),new RegExp(field))
  }
  for (const invalid of ['\n'+file,file.replace('review-table','review--table'),file.replace('review-table','true'),
    file.replace('review-table','x'.repeat(65)),file.replace('review-table','review-table\nname: duplicate'),
    file.replace('user-invocable','userInvocable'),file.replace('false','maybe'),file.split('# Instructions')[0],
    file.replace(JSON.stringify(meta.description),'"  "'),file.replace('\n---\n','\n---  \n')]) {
    assert.throws(()=>readGeneratedSkillManifest(invalid))
  }
})
