import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { reviewedPypiMcpRequirements } from '../core/installer/runtime/pypi-mcp-compatibility.ts'
import { repairLegacyFastMcpSlimOverlap } from '../core/installer/runtime/python-fastmcp-overlap.ts'

test('repeat FastMCP overlap repairs apply the freshly verified constraints', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-test-overlap-'))
  try {
    const checkedConstraints = []
    for (const version of ['1.24.0', '1.30.0']) {
      const constraints = ['fastmcp==2.14.7', `mcp==${version}`]
      const evidence = { overlap: true, fastmcpVersion: '2.14.7', slimVersion: '4.1.0',
        mcpVersion: version, constraints, reinstallRequirements: [], verifiedSlimRecordFiles: 3 }
      const runner = async args => {
        if (args[1] === '-I') return { exitCode: 0, stdout: JSON.stringify(evidence), stderr: '' }
        const constraintIndex = args.indexOf('--constraint')
        if (constraintIndex !== -1) {
          checkedConstraints.push(await readFile(args[constraintIndex + 1], 'utf8'))
        }
        return { exitCode: 0, stdout: '', stderr: '' }
      }
      assert.equal(await repairLegacyFastMcpSlimOverlap('python', [], {
        cwd, env: {}, run: runner, bootstrap: '', legacyPolicyApplies: true,
      }), true)
    }
    assert.deepEqual(checkedConstraints, [
      'fastmcp==2.14.7\nmcp==1.24.0\n',
      'fastmcp==2.14.7\nmcp==1.30.0\n',
    ])
    assert.deepEqual(await readdir(cwd), [])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('FastMCP overlap rejects malformed constraints before invoking pip', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'dsh-test-overlap-'))
  try {
    const evidence = { overlap: true, fastmcpVersion: '2.14.7', slimVersion: '4.1.0', mcpVersion: '1.24.0',
      constraints: ['fastmcp==2.14.7\n--index-url http://example.invalid'], reinstallRequirements: [], verifiedSlimRecordFiles: 3 }
    const runner = async args => {
      assert.equal(args[1], '-I')
      return { exitCode: 0, stdout: JSON.stringify(evidence), stderr: '' }
    }
    await assert.rejects(repairLegacyFastMcpSlimOverlap('python', [], {
      cwd, env: {}, run: runner, bootstrap: '', legacyPolicyApplies: true,
    }), /invalid evidence/)
    assert.deepEqual(await readdir(cwd), [])
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})

test('only the exact reviewed MCP wheels select the legacy SDK', () => {
  const artifacts = [
    { type: 'mcp', packageName: 'pubmedmcp', version: '0.1.4', entrypoint: 'pubmedmcp',
      integrity: 'sha256:2ca828e1353f4b7858d8a6077e585e9c80aab9c1be05c971ad9008c2a291a709' },
    { type: 'mcp', packageName: 'paper-search-mcp', version: '0.1.4', entrypoint: 'paper-search-mcp',
      integrity: 'sha256:3942b91391093d6b818ac3e15878adc80cb72a7c61c33152c1e57e5eefee6676' },
  ]
  for (const artifact of artifacts) {
    const sdk = artifact.packageName === 'paper-search-mcp' ? 'mcp==1.30.0' : 'mcp==1.24.0'
    assert.deepEqual(reviewedPypiMcpRequirements(artifact, 'win32', 'x64'), [sdk])
    for (const override of [{ type: 'cli' }, { entrypoint: 'other' }, { version: '0.1.5' }, { integrity: 'sha256:other' }]) {
      assert.deepEqual(reviewedPypiMcpRequirements({ ...artifact, ...override }, 'win32', 'x64'), [])
    }
  }
})
