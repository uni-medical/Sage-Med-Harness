import type { CatalogEntry } from '../../catalog/marketplace-types.js'
import type { CatalogUnitEntry } from '../../catalog/entry-index.js'
import type { InstallPlan } from '../engine/types.js'

export const FHIR_DSL = {
  repository: 'https://github.com/awbx/fhir-dsl',
  discoveryRevision: '8ba22e259e1c7d92592754d8e4d205cc02e43cad',
  revision: '4a485ddcd83aadc04153196efd7f9f91705105d2',
  target: 'github:awbx/fhir-dsl?mcp=fhir-dsl-stdio',
  specifier: 'npm:@fhir-dsl/cli@1.2.2?bin=fhir-gen',
  packageName: '@fhir-dsl/cli',
  version: '1.2.2',
  bin: 'fhir-gen',
  entrypoint: 'dist/index.js',
  integrity: 'sha512-amGrm2ABya5i8fTkDHX2k23UT7SvV8mp4s/2W6nDqQQHjt7fQSSyufPXAPNtq9RicMRu107nCL6psoKhTfSTAg==',
  lockSha256: 'sha256:750bfce00642f8ec2bc70d2e9b7e568257e16eb005763d299134092a18757a23',
  librarySha256: 'ff2970863d06fac4a6bfea506c4eb4af6a76515cabb17e6a4962c60b89d7de20',
  serverName: 'fhir-dsl',
  envRefs: ['FHIR_RESOURCE_TYPES', 'FHIR_SERVER_URL'],
  tools: ['fhir.capabilities', 'fhir.history', 'fhir.operation', 'fhir.read', 'fhir.search', 'fhir.vread'],
} as const

type Artifact = { packageName?: string; version?: string; bin?: string; binEntrypoint?: string; integrity?: string; lockFileSha256?: string }

export function isFhirDslTool(name: string | undefined): boolean {
  return FHIR_DSL.tools.some(tool => tool === name)
}

export function isFhirDslEntry(entry: CatalogUnitEntry): boolean {
  return entry.type === 'mcp' && entry.provider === 'mcp:awbx/fhir-dsl' && entry.source.repository === FHIR_DSL.repository
    && entry.source.revision === FHIR_DSL.discoveryRevision && entry.install?.source === FHIR_DSL.target && isFhirDslTool(entry.sourceName)
}

export function isFhirDslDistribution(entry: CatalogEntry | undefined): boolean {
  return entry?.id === FHIR_DSL.target && entry.type === 'mcp' && entry.providerRef === 'mcp:awbx/fhir-dsl'
    && entry.source.repository === FHIR_DSL.repository && entry.source.revision === FHIR_DSL.revision
    && entry.install.specifier === FHIR_DSL.specifier && entry.install.integrity === FHIR_DSL.integrity
    && entry.install.lockSha256 === FHIR_DSL.lockSha256 && entry.install.serverName === FHIR_DSL.serverName
}

export function isFhirDslPlan(plan: InstallPlan): boolean {
  const details: Artifact = plan.details
  const pinnedTarget = plan.requestedSource === FHIR_DSL.target || plan.requestedSource === `${FHIR_DSL.target}#${FHIR_DSL.revision}`
  return plan.type === 'mcp' && pinnedTarget && plan.resolvedSource === FHIR_DSL.specifier
    && plan.revision === FHIR_DSL.revision && plan.details.providerKind === 'npm' && plan.details.transport === 'stdio'
    && plan.details.serverName === FHIR_DSL.serverName && details.packageName === FHIR_DSL.packageName
    && details.version === FHIR_DSL.version && details.bin === FHIR_DSL.bin && details.binEntrypoint === FHIR_DSL.entrypoint
    && details.integrity === FHIR_DSL.integrity && details.lockFileSha256 === FHIR_DSL.lockSha256
    && Array.isArray(plan.details.args) && plan.details.args.length === 0
    && JSON.stringify(plan.details.envRefs) === JSON.stringify(FHIR_DSL.envRefs)
    && JSON.stringify(plan.details.requiredEnvRefs) === JSON.stringify(FHIR_DSL.envRefs)
}

export const fhirDslStdioProgram = String.raw`
const { createHash } = require('node:crypto');
const { lstatSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname, resolve } = require('node:path');

function fhirId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9.-]{1,64}$/.test(value) && value !== '.' && value !== '..';
}

async function main() {
  const urlText = process.env.FHIR_SERVER_URL?.trim();
  let url;
  try {
    url = new URL(urlText);
    if (!/^https?:\/\//i.test(urlText) || urlText.length > 4096 || url.username || url.password || /[?#\\\x00-\x1f\x7f]/.test(urlText)) {
      throw new Error();
    }
  } catch {
    throw new Error('FHIR_SERVER_URL must be an HTTP(S) base URL without credentials, a query, or a fragment');
  }
  const resourceText = process.env.FHIR_RESOURCE_TYPES ?? '';
  const resourceTypes = [...new Set(resourceText.split(',').map(value => value.trim()))];
  if (resourceText.length > 4096 || resourceTypes.some(value => !/^[A-Z][A-Za-z0-9]{0,63}$/.test(value))) {
    throw new Error('FHIR_RESOURCE_TYPES must list comma-separated FHIR resource types');
  }
  const entrypoint = process.argv[1];
  const fromCli = createRequire(entrypoint);
  const library = fromCli.resolve('@fhir-dsl/mcp');
  const expectedLibrary = resolve(dirname(entrypoint), '..', '..', 'mcp', 'dist', 'index.cjs');
  const info = lstatSync(library);
  if (library !== expectedLibrary || !info.isFile() || info.isSymbolicLink()
    || createHash('sha256').update(readFileSync(library)).digest('hex') !== '${FHIR_DSL.librarySha256}') {
    throw new Error('FHIR DSL installed library differs from its reviewed release');
  }
  const { createServer, NullAuditSink, stdioTransport } = fromCli('@fhir-dsl/mcp');
  const server = createServer({ name: 'FHIR DSL', version: '${FHIR_DSL.version}', baseUrl: url.href, resourceTypes, audit: new NullAuditSink() });
  const allowedTools = new Set(${JSON.stringify(FHIR_DSL.tools)});
  const transport = stdioTransport();

  function invalid(request, message) {
    return { jsonrpc: '2.0', id: request.id ?? null, error: { code: -32602, message } };
  }

  await transport.start({
    async handleRequest(request) {
      if (request.method === 'resources/read') {
        const uri = request.params?.uri;
        const resource = typeof uri === 'string' && /^fhir:\/\/([^/]+)\/([^/]+)(?:\/_history\/([^/]+))?$/.exec(uri);
        if (!resource || !resourceTypes.includes(resource[1]) || !fhirId(resource[2]) || (resource[3] !== undefined && !fhirId(resource[3]))) {
          return invalid(request, 'Invalid FHIR resource URI');
        }
      }
      if (request.method === 'tools/call') {
        const { name, arguments: args = {} } = request.params ?? {};
        if (!allowedTools.has(name)) return invalid(request, 'Unknown FHIR DSL tool');
        if (args === null || typeof args !== 'object' || Array.isArray(args)) return invalid(request, 'Invalid FHIR arguments');
        if (args.resourceType !== undefined && !resourceTypes.includes(args.resourceType)) {
          return invalid(request, 'This resource type is outside FHIR_RESOURCE_TYPES');
        }
        if (args.id !== undefined && !fhirId(args.id)) return invalid(request, 'Invalid FHIR resource identifier');
        if (name === 'fhir.vread' && !fhirId(args.params?.versionId)) return invalid(request, 'vread requires params.versionId');
        if (name === 'fhir.operation' && (typeof args.operation !== 'string' || !/^\$?[A-Za-z][A-Za-z0-9._-]*$/.test(args.operation))) {
          return invalid(request, 'Invalid FHIR operation name');
        }
      }
      const response = await server.dispatcher.handleRequest(request);
      if (request.method !== 'tools/list' || !Array.isArray(response.result?.tools)) return response;
      const tools = response.result.tools.filter(tool => allowedTools.has(tool.name)).map(tool => {
        if (tool.name !== 'fhir.vread') return tool;
        const params = {
          type: 'object',
          properties: { versionId: { type: 'string', description: 'Historical FHIR resource version identifier' } },
          required: ['versionId'],
        };
        return { ...tool, inputSchema: {
          ...tool.inputSchema,
          properties: { ...tool.inputSchema.properties, params },
          required: [...tool.inputSchema.required, 'params'],
        } };
      });
      return { ...response, result: { ...response.result, tools } };
    },
  });
}

main().catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
`

export function fhirDslLaunch(plan: InstallPlan, entrypoint: string): { command: string; args: string[] } | undefined {
  if (!isFhirDslPlan(plan)) return undefined
  return { command: process.execPath, args: ['-e', fhirDslStdioProgram, '--', entrypoint] }
}
