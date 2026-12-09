import type { SourceFallbackPin } from '../installer/engine/source-fallback.js'

/** Two reviewed CLI source corrections; do not reuse a different publisher's wheel. */
const policies = [
  {
    "caseId": "candidate-c0024",
    "repository": "open-medica/open-medical-skills",
    "revision": "0275541192e5875baa17085483586dd76b26c84e",
    "package": "@medikode/mcp-server",
    "version": "1.2.9",
    "manifest": "plugins/medikode-medical-coding-platform/package.json",
    "distributionKind": "npm-cli",
    "command": "medikode-mcp-server",
    "target": "mcp-server-stdio.js",
    "originalSubmission": "npm:@medikode/mcp-server",
    "source": "github:open-medica/open-medical-skills?path=plugins/medikode-medical-coding-platform&bin=medikode-mcp-server#0275541192e5875baa17085483586dd76b26c84e",
    "installability": "unsupported",
    "channelReason": "incomplete-fixed-source-command",
    "role": {
      "kind": "incomplete-source-command",
      "repository": "open-medica/open-medical-skills",
      "revision": "0275541192e5875baa17085483586dd76b26c84e",
      "package": "@medikode/mcp-server",
      "version": "1.2.9",
      "manifest": "plugins/medikode-medical-coding-platform/package.json",
      "package_directory": "plugins/medikode-medical-coding-platform",
      "console_entrypoint": {
        "name": "medikode-mcp-server",
        "target": "mcp-server-stdio.js"
      },
      "source_entrypoint": "mcp-server-stdio.js",
      "basis": "immutable-source-review",
      "evidence": [
        {
          "path": "plugins/medikode-medical-coding-platform/package.json",
          "sha256": "188e0ff5dde67ad3c36f378776ec1f3330e3f2f4916a6d6ba97bdfbb3f3f4c01"
        }
      ],
      "source_tree_complete": true,
      "missing_source_files": [
        "plugins/medikode-medical-coding-platform/mcp-server-stdio.js",
        "plugins/medikode-medical-coding-platform/index.js"
      ]
    }
  },
  {
    "caseId": "candidate-c0026",
    "repository": "the-momentum/apple-health-mcp-server",
    "revision": "638e05a2451a6fb6e5e619e9f49a3052e0e99985",
    "package": "apple-health-mcp-server",
    "version": "0.1.0",
    "manifest": "pyproject.toml",
    "distributionKind": "python-cli",
    "command": "start",
    "target": "start:main",
    "originalSubmission": "pypi:apple-health-mcp-server",
    "source": "github:the-momentum/apple-health-mcp-server?bin=start#638e05a2451a6fb6e5e619e9f49a3052e0e99985",
    "installability": "inspect",
    "channelReason": "registry-package-source-owner-mismatch",
    "role": {
      "kind": "python-source-workflow",
      "repository": "the-momentum/apple-health-mcp-server",
      "revision": "638e05a2451a6fb6e5e619e9f49a3052e0e99985",
      "package": "apple-health-mcp-server",
      "version": "0.1.0",
      "manifest": "pyproject.toml",
      "package_directory": ".",
      "console_entrypoint": {
        "name": "start",
        "target": "start:main"
      },
      "source_entrypoint": "start.py",
      "basis": "immutable-source-review",
      "evidence": [
        {
          "path": "pyproject.toml",
          "sha256": "bfdddd38e5c7f4d935d61cb26019b555d9cdcb840da9756a03c355f479a16fd5"
        },
        {
          "path": "start.py",
          "sha256": "841b12c2022cce6eb9dbf0b8001a263d6f2e1f81300a70622dec930568f54a62"
        },
        {
          "path": "app/main.py",
          "sha256": "b7b3b4dd731be6713290b6c92667b693710f9df74c74ea4596dd6d83e3d79b74"
        }
      ],
      "requires_python": ">=3.13",
      "original_runner": "uv",
      "original_workflow": [
        "uv",
        "run",
        "--directory",
        "<original-source-directory>",
        "fastmcp",
        "run",
        "app/main.py"
      ],
      "build_backend": "uv_build",
      "packaged_module": "app",
      "runtime_requirements": [
        "chdb>=3.5.0",
        "cryptography>=45",
        "duckdb>=1.3.2",
        "elasticsearch>=9.0",
        "fastmcp>=2.10",
        "greenlet>=3.2",
        "httpx>=0.28",
        "pandas>=2.3.2",
        "passlib>=1.7",
        "polars>=1.34.0",
        "pydantic>=2.11",
        "pydantic-settings>=2.10",
        "testcontainers>=4.10",
        "testcontainers-postgres>=0.0.1rc1"
      ]
    }
  }
] as const
function record(value: unknown): Record<string,unknown> | undefined {
  return value !== null && typeof value==='object' && !Array.isArray(value) ? value as Record<string,unknown> : undefined
}
function sameRole(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) return Array.isArray(actual) && actual.length===expected.length && expected.every((v,i)=>sameRole(actual[i],v))
  const wanted=record(expected)
  if (wanted !== undefined) {const role=record(actual);return role !== undefined && Object.keys(role).length===Object.keys(wanted).length && Object.entries(wanted).every(([k,v])=>sameRole(role[k],v))}
  return actual===expected
}
function matching(repository: string,revision: string,facts: Record<string,unknown>): typeof policies[number] | undefined {
  const command=record(facts.entrypoint) ?? (Array.isArray(facts.entrypoints) ? record(facts.entrypoints[0]) : undefined)
  return policies.find(policy=>repository.toLowerCase()===policy.repository && revision===policy.revision
    && facts.kind==='cli' && (facts.distribution ?? facts.package)===policy.package && facts.version===policy.version
    && facts.distribution_kind===policy.distributionKind && command?.name===policy.command && command?.target===policy.target
    && sameRole(facts.execution_role,policy.role))
}
export function reviewedCandidateCliChannelFacts(repository: string,revision: string,installation: Record<string,unknown>): Record<string,unknown> {
  const policy=matching(repository,revision,installation)
  return policy === undefined ? {} : {execution_role:structuredClone(policy.role)}
}
export function reviewedCandidateCliSourceChannel(repository: string,revision: string,component: Record<string,unknown>): {source:string;installability:'inspect'|'unsupported'} | undefined {
  const facts=record(component.install_facts),submission=record(component.source_submission)
  if (component.type!=='cli' || facts === undefined || submission?.kind!=='cli') return undefined
  const policy=matching(repository,revision,facts)
  if (policy === undefined || !Array.isArray(component.evidence) || !component.evidence.includes(policy.manifest)) return undefined
  const source=submission.source
  if (source!==policy.originalSubmission && source!=='https://github.com/'+policy.repository
      && source!==`github:${policy.repository}#${policy.revision}` && source!==policy.source) return undefined
  return {source:policy.source,installability:policy.installability}
}

/** Fixed source facts may stop installation only after its actual manifest matches. */
export function reviewedCandidateCliSourceFailure(pin: SourceFallbackPin): { kind: 'incomplete-source-command'; diagnostic: string; missingSourceFiles: string[] } | undefined {
  const repository = pin.repository.replace(/^https:\/\/github\.com\//i, '').replace(/\.git$/i, '').toLowerCase()
  const policy = policies.find(row => row.installability === 'unsupported' && repository === row.repository
    && pin.revision === row.revision && pin.kind === 'npm' && pin.directory === row.role.package_directory
    && pin.packageName === row.package && pin.version === row.version && pin.bin === row.command)
  if (policy === undefined || policy.installability !== 'unsupported') return undefined
  if (pin.sourceManifest !== policy.manifest || pin.sourceEvidence?.[policy.manifest] !== policy.role.evidence[0].sha256) {
    throw new Error('reviewed incomplete CLI source manifest differs from its fixed source')
  }
  return {
    kind: policy.role.kind,
    diagnostic: `unsupported-source-missing-entrypoint: ${policy.repository}@${policy.revision} declares ${policy.command}, but its complete fixed source tree lacks ${policy.role.missing_source_files.join(' and ')}. No package installation or activation was attempted.`,
    missingSourceFiles: [...policy.role.missing_source_files],
  }
}
