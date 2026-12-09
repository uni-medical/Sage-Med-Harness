// LOCKED: false

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolvePypi, smokeSourceCli } from '../../dist/core/installer/engine/cli.js'
import { githubSourcePackagePlan, pipInstallGithubPython } from '../../dist/core/installer/engine/github.js'
import { prepareAppleHealthClickHouseQueries } from '../../dist/core/installer/runtime/apple-health-clickhouse-queries.js'
import { reviewedAppleHealthWindowsManifest } from '../../dist/core/installer/runtime/apple-health-windows-packaging.js'
import { OMICSCLAW_INTERACTIVE_POLICY, reviewedPythonSourcePolicy } from '../../dist/core/installer/runtime/python-source-dependencies.js'
import { repairLegacyFastMcpSlimOverlap } from '../../dist/core/installer/runtime/python-fastmcp-overlap.js'
import { APPLE_HEALTH_CLICKHOUSE } from '../../dist/core/installer/adapters/apple-health-mcp-runtime.js'
import { diagnoseReviewedMultiomicsMissingR, diagnoseReviewedNativeWindowsPythonFailure, multiomicsRCompatibilityRequirements, reviewedMultiomicsRequiresR } from '../../dist/core/installer/runtime/python-platform-failure.js'
import { prepareVendoredScanpyBuildManifest, reviewedVendoredScanpyBuild } from '../../dist/core/installer/runtime/python-source-version-evidence.js'

const revision = '638e05a2451a6fb6e5e619e9f49a3052e0e99985'

test('FastMCP overlap repairs can reuse a working directory after success and failure', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'sage-fastmcp-test-'))
  try {
    const constraints = ['fastmcp==2.14.7', 'mcp==1.30.0']
    const evidence = { overlap: true, fastmcpVersion: '2.14.7', slimVersion: '4.0.0', mcpVersion: '1.30.0',
      constraints, reinstallRequirements: [], verifiedSlimRecordFiles: 3 }
    const seen = []
    let failInstall = false
    const run = async (argv, options) => {
      assert.equal(options.cwd, cwd)
      if (argv.includes('-c')) return { exitCode: 0, stderr: '', stdout: JSON.stringify(evidence) }
      if (argv.includes('--constraint')) {
        const path = argv[argv.indexOf('--constraint') + 1]
        assert.equal(await readFile(path, 'utf8'), constraints.join('\n') + '\n')
        seen.push(path)
        if (failInstall) return { exitCode: 1, stderr: 'pip installation failed', stdout: '' }
      }
      return { exitCode: 0, stderr: '', stdout: '' }
    }
    const options = { cwd, env: {}, run, bootstrap: '', legacyPolicyApplies: true }
    assert.equal(await repairLegacyFastMcpSlimOverlap('python', [], options), true)
    failInstall = true
    await assert.rejects(repairLegacyFastMcpSlimOverlap('python', [], options), /pip installation failed/)
    failInstall = false
    assert.equal(await repairLegacyFastMcpSlimOverlap('python', [], options), true)
    assert.equal(new Set(seen).size, 3)
    for (const path of seen) await assert.rejects(stat(path), { code: 'ENOENT' })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

const appleHealth = {
  type: 'mcp',
  revision,
  details: {
    providerKind: 'github-pypi',
    packageName: 'apple-health-mcp-server',
    version: '0.1.0',
    repository: 'https://github.com/the-momentum/apple-health-mcp-server',
    revision,
    sourceManifest: 'pyproject.toml',
    sourceEvidence: { 'pyproject.toml': 'bfdddd38e5c7f4d935d61cb26019b555d9cdcb840da9756a03c355f479a16fd5' },
  },
}

test('pins the vendored Scanpy build separately from the unknown source version', async () => {
  const directory = 'Skills/Genomics/Single_Cell/scverse_Ecosystem/scanpy/repo'
  const sourceManifest = `${directory}/pyproject.toml`
  const source = {
    repository: 'https://github.com/mdbabumiamssm/llms-universal-life-science-and-clinical-skills-',
    revision: '9b94a3cde1d03e30639d2469d3d8672749898a8a',
    directory,
    packageName: 'scanpy',
    version: '0.0.0-src',
    bin: 'scanpy',
    sourceManifest,
    sourceEvidence: { [sourceManifest]: '75b935dda933ef62c10bc6bcb6fe097c81d1c42168c2f0b0e8a1c0878304db3b' },
  }
  const plan = githubSourcePackagePlan('cli', 'scanpy', source, 'python', tmpdir(), undefined)
  assert.equal(plan.details.version, '1.13.0.dev18+vendored.g9b94a3cd')
  assert.equal(plan.requiresAllowUnreviewed, true)
  const unknown = githubSourcePackagePlan('cli', 'scanpy', { ...source, sourceEvidence: {} }, 'python', tmpdir(), undefined)
  assert.equal(unknown.details.version, '0.0.0-src')
  assert.notEqual(unknown.details.providerPath, plan.details.providerPath)
  for (const mismatched of [{ revision: '0'.repeat(40) }, { directory: '.' }, { bin: 'other' }, { version: '1.12' }]) {
    assert.equal(reviewedVendoredScanpyBuild('cli', { ...source, ...mismatched }), undefined)
  }
  assert.equal(reviewedVendoredScanpyBuild('mcp', source), undefined)
  await assert.rejects(prepareVendoredScanpyBuildManifest(tmpdir(), '[project]\nname = "scanpy"\n'), /differs from its pinned source/)
})

test('OmicsClaw keeps separate interactive dependencies and checks its console entry without starting a session', async () => {
  const home = join(tmpdir(), 'sage-omicsclaw-cli-plan')
  const source = {
    repository: 'https://github.com/tiangzlab/omicsclaw', revision: '6fbd79f262e3fd3552efe9f675574ffb165019ab',
    packageName: 'omicsclaw', version: '0.1.2',
  }
  const regular = githubSourcePackagePlan('cli', 'oc', { ...source, bin: 'oc' }, 'python', home)
  assert.equal(regular.details.sourceBuildPolicy, undefined)
  assert.equal(regular.details.previousProviderPath, undefined)
  for (const bin of ['oc-chat', 'omicsclaw-chat']) {
    const plan = githubSourcePackagePlan('cli', bin, { ...source, bin }, 'python', home)
    assert.equal(plan.details.sourceBuildPolicy, OMICSCLAW_INTERACTIVE_POLICY)
    assert.ok(plan.details.pythonRequirements.includes('rich==15.0.0'))
    assert.ok(plan.details.pythonRequirements.includes('httpx==0.28.1'))
    assert.notEqual(plan.details.providerPath, plan.details.previousProviderPath)
    await smokeSourceCli(plan, '/must-not-start-interactive-session', [], { run: async argv => {
      assert.deepEqual(argv.slice(1, 4), ['-I', '-B', '-c'])
      assert.equal(argv.at(-1), bin)
      assert.match(argv[4], /interactive\._HAS_PROMPT_TOOLKIT/)
      return { exitCode: 0, stdout: '', stderr: '' }
    } })
  }
  const other = githubSourcePackagePlan('cli', 'oc-chat', { ...source, bin: 'oc-chat', revision: 'a'.repeat(40) }, 'python', home)
  assert.equal(other.details.sourceBuildPolicy, undefined)
})

test('resolves source CLI extras together and preserves them on a local dependency retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sage-python-extras-'))
  try {
    const app = join(root, 'source-cli')
    const helper = join(root, 'local-helper')
    await mkdir(app)
    await mkdir(helper)
    await writeFile(join(app, 'pyproject.toml'), `[project]
name = "source-cli"
version = "1.0.0"
dependencies = ["base-dependency>=1"]

[project.optional-dependencies]
web = ["web-dependency>=1"]
cli = ["cli-dependency>=1"]
`)
    await writeFile(join(helper, 'pyproject.toml'), '[project]\nname = "local-helper"\nversion = "1.0.0"\n')
    const calls = []
    const run = async argv => {
      calls.push(argv)
      return calls.length === 2
        ? { exitCode: 1, stdout: '', stderr: 'No matching distribution found for local-helper' }
        : { exitCode: 0, stdout: '', stderr: '' }
    }
    await pipInstallGithubPython('python', app, root, 'source-cli', root, run, [], ['web'], [], ['compatibility>=1'])
    const target = `${app}[web,cli]`
    const constraints = ['--constraint', join(root, 'dsh-med-source-constraints.txt')]
    assert.deepEqual(calls.map(argv => argv.slice(argv.indexOf('--no-user') + 1)), [
      [...constraints, '--no-deps', target],
      [...constraints, 'compatibility>=1', target],
      [...constraints, 'compatibility>=1', helper, target],
    ])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reports the declared Multiomics R runtime only for the fixed non-Windows source', () => {
  const revision = '52394602b442f25808b5c6f96d7be1029d1cbf04'
  const subpath = 'servers/mcp-multiomics'
  const sourceManifest = `${subpath}/pyproject.toml`
  const plan = {type: 'mcp', revision, details: {
    providerKind: 'github-pypi', repository: 'https://github.com/lynnlangit/precision-medicine-mcp',
    revision, subpath, sourceManifest, packageName: 'mcp-multiomics', version: '0.1.0',
    sourceEvidence: { [sourceManifest]: '944bb845cfa0e8582835afcd9e448fc9345b583a999c8c90d9a54d25c1d36653' },
  }}
  const failure = new Error('R home found: None\nError: rpy2 in API mode cannot be built without R in the PATH or R_HOME defined.')
  assert.equal(reviewedMultiomicsRequiresR(plan, 'linux'), true)
  assert.equal(reviewedMultiomicsRequiresR(plan, 'win32'), false)
  assert.match(diagnoseReviewedMultiomicsMissingR(plan, failure, 'linux'), /^missing-local-r-runtime:/)
  assert.equal(diagnoseReviewedMultiomicsMissingR(plan, failure, 'win32'), undefined)
  assert.equal(diagnoseReviewedMultiomicsMissingR({...plan, details: {...plan.details, sourceEvidence: {}}}, failure, 'linux'), undefined)
  assert.equal(diagnoseReviewedMultiomicsMissingR(plan, new Error('dependency index request timed out'), 'linux'), undefined)
  assert.deepEqual(multiomicsRCompatibilityRequirements('4.2.2'), ['rpy2==3.5.17'])
  assert.deepEqual(multiomicsRCompatibilityRequirements('4.3.3'), ['rpy2==3.5.17'])
  assert.deepEqual(multiomicsRCompatibilityRequirements('4.5.0'), [])
  assert.deepEqual(multiomicsRCompatibilityRequirements(undefined), [])
})

test('classifies an unavailable chDB artifact for the pinned Apple Health installers', () => {
  const resolverFailure = new Error('no matching distributions available for your environment:\r\n    chdb-core\r\n')
  const cliPlan = { ...appleHealth, type: 'cli', details: { ...appleHealth.details, bin: 'start', entrypoint: 'start' } }
  const directFailure = new Error('ERROR: No matching distribution found for chdb>=3.5.0')
  const clickHouse = { ...appleHealth, revision: APPLE_HEALTH_CLICKHOUSE.revision,
    details: { ...appleHealth.details, revision: APPLE_HEALTH_CLICKHOUSE.revision,
      sourceEvidence: { 'pyproject.toml': APPLE_HEALTH_CLICKHOUSE.manifestSha256 } } }

  assert.match(diagnoseReviewedNativeWindowsPythonFailure(appleHealth, resolverFailure, 'win32'), /^native-windows-missing-dependency-artifact:/)
  assert.match(diagnoseReviewedNativeWindowsPythonFailure(cliPlan, directFailure, 'win32'), /^native-windows-missing-dependency-artifact:/)
  assert.match(diagnoseReviewedNativeWindowsPythonFailure(clickHouse, resolverFailure, 'win32'), /^native-windows-missing-dependency-artifact:/)
})

test('preserves unrelated failures and does not preempt installation on Linux', () => {
  const failure = new Error('ERROR: No matching distribution found for chdb-core>=26.11.1')
  const otherRepository = { ...appleHealth, details: { ...appleHealth.details, repository: 'https://github.com/example/apple-health-mcp-server' } }

  assert.equal(diagnoseReviewedNativeWindowsPythonFailure(otherRepository, failure, 'win32'), undefined)
  assert.equal(diagnoseReviewedNativeWindowsPythonFailure(appleHealth, failure, 'linux'), undefined)
  assert.equal(diagnoseReviewedNativeWindowsPythonFailure(appleHealth, new Error('HTTPS connection to the package index timed out'), 'win32'), undefined)
})

test('the Apple Health Windows manifest repair requires the default router revision and its original manifest', async () => {
  const { repository, packageName } = appleHealth.details
  const readSource = async () => assert.fail('must check the host, exact revision and manifest before accessing the router')
  assert.equal(await reviewedAppleHealthWindowsManifest(repository, revision, packageName, '', readSource, 'linux'), undefined)
  assert.equal(await reviewedAppleHealthWindowsManifest(repository, APPLE_HEALTH_CLICKHOUSE.revision, packageName, '', readSource, 'win32'), undefined)
  await assert.rejects(reviewedAppleHealthWindowsManifest(repository, revision, packageName, '', readSource, 'win32'), /pinned source: pyproject.toml/)
})

test('Apple Health binds the query repair and chDB API to the historical source', async () => {
  const { repository, packageName } = appleHealth.details
  const policy = reviewedPythonSourcePolicy(repository, APPLE_HEALTH_CLICKHOUSE.revision, packageName)
  assert.match(policy.name, /^apple-health-clickhouse-bound-queries-[a-f0-9]{64}$/)
  assert.equal(policy.manifestSha256, APPLE_HEALTH_CLICKHOUSE.manifestSha256)
  assert.deepEqual(policy.constraints, ['chdb==4.5.1', 'chdb-core==26.11.1'])
  assert.equal(reviewedPythonSourcePolicy(repository, revision, packageName), undefined)

  const root = await mkdtemp(join(tmpdir(), 'sage-apple-queries-'))
  try {
    const directory = join(root, 'app', 'services', 'health')
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'clickhouse.py'), '# mismatched fixture\n')
    await assert.rejects(prepareAppleHealthClickHouseQueries(root), /differ from their fixed source/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('PyPI version aliases use PEP 440 equality while different releases are rejected', async () => {
  const target = 'pypi:example@1.12.0?entrypoint=example'
  const identity = 'a'.repeat(64)
  const fetch = version => async url => {
    assert.equal(String(url), 'https://pypi.org/pypi/example/1.12.0/json')
    return Response.json({ info: {version}, urls: [{
      filename: `example-${version}-py3-none-any.whl`, url: `https://files.pythonhosted.org/example-${version}-py3-none-any.whl`,
      packagetype: 'bdist_wheel', digests: { sha256: identity },
    }] })
  }
  const runner = (version, equivalent) => async argv => {
    const last = argv.at(-1)
    if (last === '--version') return { exitCode: 0, stdout: 'Python 3.13.7', stderr: '' }
    if (last?.includes('sys.executable')) return { exitCode: 0, stdout: process.execPath, stderr: '' }
    if (last?.includes('sys_tags')) return { exitCode: 0, stdout: '["py3-none-any"]', stderr: '' }
    assert.deepEqual(argv.slice(-2), ['1.12.0', version])
    assert.match(argv.at(-3), /packaging.version/)
    return { exitCode: 0, stdout: JSON.stringify({ valid: true, equivalent, parser: 'packaging.version' }), stderr: '' }
  }

  const result = await resolvePypi(target, fetch('1.12'), undefined, {run: runner('1.12', true)})
  assert.equal(result.version, '1.12')
  assert.equal(result.integrity, `sha256:${identity}`)
  await assert.rejects(resolvePypi(target, fetch('1.13'), undefined, {run: runner('1.13', false)}), /different version than requested/)
})
