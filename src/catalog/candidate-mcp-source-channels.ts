/** Fixed source channel policy. Facts and byte guards are preserved in execution_role.
 * Selecting a new request never promotes Candidate trust or validates a registry release. */
interface ChannelPolicy {
  caseId: string; repository: string; revision: string; package: string; version: string; manifest: string
  originalSubmission: string; submissionKind: string; factsKind: string
  source: string; installability: 'inspect' | 'configure'
  role: Record<string, unknown>
}
const policies: readonly ChannelPolicy[] = [
{
  "caseId": "candidate-m0001",
  "repository": "aks129/healthclawguardrails",
  "revision": "4f9e7f0ad2d35e3e7470d6b5a13a08cc377fd4c1",
  "package": "fhir-mcp-guardrails",
  "version": "1.10.0",
  "manifest": "services/agent-orchestrator/package.json",
  "originalSubmission": "npm:fhir-mcp-guardrails",
  "submissionKind": "npm-mcp",
  "factsKind": "npm",
  "source": "github:aks129/healthclawguardrails?path=services%2Fagent-orchestrator#4f9e7f0ad2d35e3e7470d6b5a13a08cc377fd4c1",
  "installability": "inspect",
  "role": {
    "kind": "source-stdio-service",
    "repository": "aks129/healthclawguardrails",
    "revision": "4f9e7f0ad2d35e3e7470d6b5a13a08cc377fd4c1",
    "package": "fhir-mcp-guardrails",
    "version": "1.10.0",
    "manifest": "services/agent-orchestrator/package.json",
    "source_entrypoint": "services/agent-orchestrator/src/stdio.ts",
    "standalone_stdio_service": true,
    "requires_deployment": false,
    "requires_endpoint_url": false,
    "transports": [
      "stdio"
    ],
    "endpoint_paths": [],
    "package_private": false,
    "registry_publication_basis": "manifest-declaration-only",
    "basis": "immutable-source-review",
    "upstream_npm_bin_declared": false,
    "requires_source_build": true,
    "source_build": {
      "kind": "locked-typescript",
      "policy": "healthclaw-locked-stdio-v1",
      "project_directory": "services/agent-orchestrator",
      "lock_file": "package-lock.json",
      "compiler_config": "tsconfig.json",
      "compiler_version": "5.9.3",
      "output_entrypoint": "dist/stdio.js"
    },
    "evidence": [
      {
        "path": "package.json",
        "sha256": "4bcfa57cb9c7cfa1360a4b0584725220cf12756863265a7433984a92783ef8aa"
      },
      {
        "path": "services/agent-orchestrator/package.json",
        "sha256": "99c8ba26726b08b3b25f6604219545f7a8c652966d7617ba01bc3d57c7c076d8"
      },
      {
        "path": "services/agent-orchestrator/src/stdio.ts",
        "sha256": "4af2921a8d563b8d151ccf53d1e3e43588d4770471f92d5580deb79bd917ced5"
      },
      {
        "path": "services/agent-orchestrator/tsconfig.json",
        "sha256": "bce6686b3ea6d94d1fd2639b32247e7dbabc1e300c7794a222c8ea07c11d84ec"
      },
      {
        "path": "services/agent-orchestrator/package-lock.json",
        "sha256": "73558f1a21d648231069e52532af42541a9d5eebccca208242677226107a2d8a"
      },
      {
        "path": "services/agent-orchestrator/src/tools.ts",
        "sha256": "148c402083a3bf1364b105d1c49f1c60019b1b05b308b3025725899b0c333a0d"
      },
      {
        "path": "services/agent-orchestrator/src/mcp-tool-result.ts",
        "sha256": "afbd0ce42a01fb73888f5e19a1a2845b1076da68ec3386cde9fa9cb3eeac4021"
      }
    ],
    "diagnostic": "The fixed child fhir-mcp-guardrails 1.10.0 contains a real StdioServerTransport bootstrap in src/stdio.ts. Its npm start/main select the separate HTTP service and no upstream npm bin is declared. Source installation must retain the original npm lock, install declared dev dependencies with lifecycle scripts disabled, compile the original TypeScript project, and select only dist/stdio.js. A managed launcher is generated; this source review does not prove npm publication, actual installation, startup, or FHIR business validity."
  }
},
  {
    "caseId": "candidate-m0002",
    "repository": "akutishevsky/withings-mcp",
    "revision": "a7f78f52dec8231b1d7ef92d023c98679b98114a",
    "package": "withings-mcp",
    "version": "2.1.0",
    "manifest": "package.json",
    "originalSubmission": "npm:withings-mcp",
    "submissionKind": "npm-mcp",
    "factsKind": "npm",
    "source": "github:akutishevsky/withings-mcp#a7f78f52dec8231b1d7ef92d023c98679b98114a",
    "installability": "configure",
    "role": {
      "kind": "deployed-http-service",
      "repository": "akutishevsky/withings-mcp",
      "revision": "a7f78f52dec8231b1d7ef92d023c98679b98114a",
      "package": "withings-mcp",
      "version": "2.1.0",
      "manifest": "package.json",
      "source_entrypoint": "src/index.ts",
      "standalone_stdio_service": false,
      "requires_deployment": true,
      "requires_endpoint_url": true,
      "transports": [
        "streamable-http"
      ],
      "endpoint_paths": [
        "/mcp"
      ],
      "package_private": false,
      "registry_publication_basis": "manifest-declaration-only",
      "basis": "immutable-source-review",
      "evidence": [
        {
          "path": "package.json",
          "sha256": "2d6168d7d2a7093ebf881db7773d1ee468271a6c9d0e39c8dc8a0e77cbb43768"
        },
        {
          "path": "src/index.ts",
          "sha256": "d64fe3350c63cf11ec47aaf2a184097eafe97d273e5f1501c2dd248b8043a97b"
        }
      ],
      "diagnostic": "The fixed Bun HTTP application requires Supabase, Withings OAuth configuration and its actual deployed MCP endpoint. package.json name/version does not prove an npm publication; no npm bin or stdio bootstrap is declared."
    }
  },
  {
    "caseId": "candidate-m0004",
    "repository": "dbcls/togomcp",
    "revision": "29ec6f8c0101259dd58047cd473f1d3674f81142",
    "package": "togo-mcp",
    "version": "2.20.0",
    "manifest": "pyproject.toml",
    "originalSubmission": "pypi:togo-mcp",
    "submissionKind": "python-mcp",
    "factsKind": "python",
    "source": "github:dbcls/togomcp?bin=togo-mcp-local#29ec6f8c0101259dd58047cd473f1d3674f81142",
    "installability": "inspect",
    "role": {
      "kind": "source-stdio-service",
      "repository": "dbcls/togomcp",
      "revision": "29ec6f8c0101259dd58047cd473f1d3674f81142",
      "package": "togo-mcp",
      "version": "2.20.0",
      "manifest": "pyproject.toml",
      "source_entrypoint": "togo_mcp/main.py",
      "standalone_stdio_service": true,
      "requires_deployment": false,
      "requires_endpoint_url": false,
      "transports": [
        "stdio",
        "streamable-http"
      ],
      "endpoint_paths": [],
      "package_private": false,
      "registry_publication_basis": "manifest-declaration-only",
      "basis": "immutable-source-review",
      "evidence": [
        {
          "path": "pyproject.toml",
          "sha256": "cebf6e02439318417c7cbbebdc970e74e4769ea2cb10eb793672cb3eb9bfdf5f"
        },
        {
          "path": "togo_mcp/main.py",
          "sha256": "bf4585df2377d7d0e73a8e2586443e66a6f7b1e055d66a262bbb06d697244519"
        }
      ],
      "diagnostic": "The fixed togo-mcp-local console script starts the real stdio service; togo-mcp-server starts HTTP. KEGG tools require an explicit local opt-in at runtime. The package declaration does not prove a PyPI publication; source package installation is a separate new request.",
      "console_entrypoint": {
        "name": "togo-mcp-local",
        "target": "togo_mcp.main:run_local"
      }
    }
  },
  {
    "caseId": "candidate-m0005",
    "repository": "drug-discovery-ai/deda-drug-evaluation-and-discovery-agent",
    "revision": "5efde180de1e0e8311a0415a9d64ccadbb3dde12",
    "package": "drug-discovery-agent",
    "version": "0.1.0",
    "manifest": "pyproject.toml",
    "originalSubmission": "pypi:drug-discovery-agent",
    "submissionKind": "python-mcp",
    "factsKind": "python",
    "source": "github:drug-discovery-ai/deda-drug-evaluation-and-discovery-agent?bin=mcp-server#5efde180de1e0e8311a0415a9d64ccadbb3dde12",
    "installability": "configure",
    "role": {
      "kind": "deployed-http-service",
      "repository": "drug-discovery-ai/deda-drug-evaluation-and-discovery-agent",
      "revision": "5efde180de1e0e8311a0415a9d64ccadbb3dde12",
      "package": "drug-discovery-agent",
      "version": "0.1.0",
      "manifest": "pyproject.toml",
      "source_entrypoint": "src/drug_discovery_agent/interfaces/mcp/server.py",
      "standalone_stdio_service": false,
      "requires_deployment": true,
      "requires_endpoint_url": true,
      "transports": [
        "sse"
      ],
      "endpoint_paths": [
        "/sse",
        "/messages/"
      ],
      "package_private": false,
      "registry_publication_basis": "manifest-declaration-only",
      "basis": "immutable-source-review",
      "evidence": [
        {
          "path": "pyproject.toml",
          "sha256": "54a40fd6fb0df14efda554073a71878bc8e83f43277d8901d83bd9757400b260"
        },
        {
          "path": "src/drug_discovery_agent/interfaces/mcp/server.py",
          "sha256": "712c0a3b80654419558dc3c9f98482c4e2619a866dc75d9e4b4284ce0171792c"
        }
      ],
      "diagnostic": "The fixed mcp-server console script starts Uvicorn with SSE /sse and /messages/ routes. It is a real HTTP application executable, not a stdio server. Source package installation and actual deployed endpoint configuration are separate requirements; the manifest does not prove a PyPI publication.",
      "console_entrypoint": {
        "name": "mcp-server",
        "target": "drug_discovery_agent.interfaces.mcp.server:main"
      }
    }
  },
  {
    "caseId": "candidate-m0008",
    "repository": "healthymind-tech/taiwan-health-mcp",
    "revision": "18935bebcce96dca729efa771b79fa224a347b48",
    "package": "taiwan-health-node-server",
    "version": "0.1.0",
    "manifest": "node-server/package.json",
    "originalSubmission": "npm:taiwan-health-node-server",
    "submissionKind": "npm-mcp",
    "factsKind": "npm",
    "source": "github:healthymind-tech/taiwan-health-mcp?path=node-server#18935bebcce96dca729efa771b79fa224a347b48",
    "installability": "configure",
    "role": {
      "kind": "deployed-http-service",
      "repository": "healthymind-tech/taiwan-health-mcp",
      "revision": "18935bebcce96dca729efa771b79fa224a347b48",
      "package": "taiwan-health-node-server",
      "version": "0.1.0",
      "manifest": "node-server/package.json",
      "source_entrypoint": "node-server/src/server.ts",
      "standalone_stdio_service": false,
      "requires_deployment": true,
      "requires_endpoint_url": true,
      "transports": [
        "streamable-http"
      ],
      "endpoint_paths": [
        "/mcp"
      ],
      "package_private": true,
      "registry_publication_basis": "manifest-declaration-only",
      "basis": "immutable-source-review",
      "evidence": [
        {
          "path": "node-server/package.json",
          "sha256": "78e861a845008398781b67ee12483646394f6301aa983d6884f7ff9a0b83ba8e"
        },
        {
          "path": "node-server/src/server.ts",
          "sha256": "f4a8bef6d3fdffe3741b9d1b83496194e782330ca984c29367cbfb3fe6f15860"
        }
      ],
      "diagnostic": "The fixed private node-server package starts an Express Streamable HTTP service. It declares no npm bin or stdio bootstrap. Source bytes can be fetched, but deployment dependencies and an actual MCP endpoint must be configured; private package name/version must not be treated as a public npm release."
    }
  }
]

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}
function sameRole(actual: unknown, expected: Record<string, unknown>): boolean {
  const role=record(actual)
  if (role === undefined || Object.keys(role).length !== Object.keys(expected).length) return false
  return Object.entries(expected).every(([key,value]) => JSON.stringify(role[key]) === JSON.stringify(value))
}
function matching(repository: string, revision: string, facts: Record<string, unknown>): ChannelPolicy | undefined {
  return policies.find(policy => repository.toLowerCase() === policy.repository && revision === policy.revision
    && facts.kind === policy.factsKind && facts.package === policy.package && facts.version === policy.version
    && sameRole(facts.execution_role,policy.role))
}

/** Preserve only the exact byte-bound annotation produced by the collector. */
export function reviewedCandidateMcpChannelFacts(repository: string, revision: string,
  installation: Record<string, unknown>): Record<string, unknown> {
  const policy=matching(repository,revision,installation)
  return policy === undefined ? {} : { execution_role: structuredClone(policy.role) }
}

/** A source request is derived only after an exact reviewed collection annotation.
 * The original registry attempt remains a separate failed observation. */
export function reviewedCandidateMcpSourceChannel(repository: string, revision: string,
  component: Record<string, unknown>): { source: string; installability: 'inspect' | 'configure' } | undefined {
  const facts=record(component.install_facts), submission=record(component.source_submission)
  if (component.type !== 'mcp' || facts === undefined || submission === undefined) return undefined
  const policy=matching(repository,revision,facts)
  if (policy === undefined || submission.kind !== policy.submissionKind || submission.source !== policy.originalSubmission
    || !Array.isArray(component.evidence) || !component.evidence.includes(policy.manifest)) return undefined
  const command=record(policy.role.console_entrypoint)
  if (command !== undefined && (!Array.isArray(facts.entrypoints)
      || !facts.entrypoints.some(item => {const row=record(item);return row?.name === command.name && row?.target === command.target}))) return undefined
  return {source:policy.source,installability:policy.installability}
}
