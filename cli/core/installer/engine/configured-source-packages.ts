// LOCKED: false
import type { InstallPlan } from './index.js'

/** Fixed-source package checks do not create an MCP server or endpoint. */
export interface ConfiguredSourcePackagePolicy {
  manager: 'pnpm-workspace' | 'pnpm' | 'bun' | 'npm' | 'python'
  manifest: string
  evidence: Record<string, string>
  build?: boolean
}

const policies = [
  ['https://github.com/dogeplusplus/bio-agents-mcp', 'dc5928a85de49cf34d1d9f97a5ddd9ea1cede3d1', 'protein_data_bank_mcp', '0.1.0', 'protein_data_bank_mcp', {
    manager: 'python', manifest: 'protein_data_bank_mcp/pyproject.toml', evidence: {
      'protein_data_bank_mcp/pyproject.toml': '85c9b5980796a64861fb3211743d6563fb9a8f9cdffe441905c1a18446cbfbe2',
      'protein_data_bank_mcp/src/protein_data_bank_mcp/main.py': '5e7e08e4b35d7d283db8c547dd8d5d731ce115b10ee9c5147e0abaf41f256ddb',
      'protein_data_bank_mcp/src/protein_data_bank_mcp/server.py': 'ed862deaf721e72eb4c66abbbb998d0a2da784afbba5db099b8564c2db96ba3a',
    },
  }],
  ['https://github.com/healthymind-tech/taiwan-health-mcp', '18935bebcce96dca729efa771b79fa224a347b48', 'taiwan-health-node-server', '0.1.0', 'node-server', {
    manager: 'npm', manifest: 'node-server/package.json', build: true,
    evidence: {
      'node-server/package.json': '78e861a845008398781b67ee12483646394f6301aa983d6884f7ff9a0b83ba8e',
      'node-server/package-lock.json': '2aa3fde7bc53168405c98f5ca10d54bfde40b6453c9be23552776e4ce669ba80',
      'node-server/tsconfig.json': '8f0bf8490bca5044c3aef2e32102cae0a731df2c09be33cf3c41178920ce9865',
    },
  }],
  ['https://github.com/awbx/fhir-dsl', '8ba22e259e1c7d92592754d8e4d205cc02e43cad', '@fhir-dsl/mcp', '1.2.2', 'packages/mcp', {
    manager: 'pnpm-workspace', manifest: 'packages/mcp/package.json', build: true,
    evidence: {
      'packages/mcp/package.json': 'c5d344856003db2b941bc157dbf4a535e426426938f5727a5e922445a8147f47',
      'package.json': 'ce69add6fd2892ce8b649833d7ecc9ba24f2649d14ebeb3948f771c70a4fc477',
      'pnpm-workspace.yaml': 'af261372097773546d4000a74b771c8c09c4114ca5e9dd715c95018b44e1fbe3',
      'pnpm-lock.yaml': '550f90450e079aa281a815af959c904bd1753a8ee2681381c07bbb923ebaf5c1',
    },
  }],
  ['https://github.com/u14app/deep-research', '4a211edd9face54d0786ecf73e69ce5257627e20', 'deep-research', '0.11.1', '.', {
    manager: 'pnpm', manifest: 'package.json', evidence: {
      'package.json': '4bb8a71f68f5e234c5b702215ad9440f1b7589382d371ad76d750777b9d3dc0a',
      'pnpm-lock.yaml': '1c3ec380cea7aad178db6ab697803f8ecd0441a99b5ebf8167f12f945bc35697',
    },
  }],
  ['https://github.com/akutishevsky/withings-mcp', 'a7f78f52dec8231b1d7ef92d023c98679b98114a', 'withings-mcp', '2.1.0', '.', {
    manager: 'bun', manifest: 'package.json', evidence: {
      'package.json': '2d6168d7d2a7093ebf881db7773d1ee468271a6c9d0e39c8dc8a0e77cbb43768',
      'bun.lock': '29de236a26365137090267a4908785bbf3ebe9d56f4e0f1aa1d40d7f4ce81c73',
    },
  }],
  ['https://github.com/drug-discovery-ai/deda-drug-evaluation-and-discovery-agent', '5efde180de1e0e8311a0415a9d64ccadbb3dde12', 'drug-discovery-agent', '0.1.0', '.', {
    manager: 'python', manifest: 'pyproject.toml', evidence: {
      'pyproject.toml': '54a40fd6fb0df14efda554073a71878bc8e83f43277d8901d83bd9757400b260',
    },
  }],
] as const

export function configuredSourcePackagePolicy(plan: InstallPlan): ConfiguredSourcePackagePolicy | undefined {
  if (plan.type !== 'mcp' || plan.installability !== 'configure') return undefined
  const match = policies.find(([repository, revision, name, version, directory, policy]) =>
    plan.details.repository?.toLowerCase() === repository && plan.revision === revision
    && plan.details.packageName === name && plan.details.version === version
    && (plan.details.subpath ?? '.') === directory
    && plan.details.providerKind === (policy.manager === 'python' ? 'github-pypi' : 'github-npm'))
  return match === undefined ? undefined : structuredClone(match[5]) as ConfiguredSourcePackagePolicy
}
