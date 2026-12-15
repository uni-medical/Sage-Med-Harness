import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, stat, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {homedir} from 'node:os';
import {pathToFileURL} from 'node:url';

import { planCli } from './cli-policy.js';
import { ecosystemCliArgs } from './ecosystem-node.js';
import { snapshotSkill, resolveSkillImports } from './skill-imports.js';
import { componentHome, prepareComponentHome } from './component-home.js';
import { installationSupport, snapshotMcp, resolveMcpImports } from './mcp-imports.js';
import { cliCanPrepareBeforeRuntimeConfiguration, snapshotPreparedCli } from './cli-preparation.js';
import { acceptsPreparationRevision, createInstallationJobs, installationOperationId, planIdentity } from './installation-jobs.js';
import {resolveCliImports} from './cli-imports.js';
import {matchesComponentEntry} from './component-preflight.js';
import {createComponentConfiguration,configurationIdentity} from './component-configuration.js';
import {deepResearchEndpointEnv,isDeepResearchLoopbackPlan} from './deep-research-mcp.js';
import {loadEntryProtocol, entryEffects} from './entry-workflow.js';
import {cliSetupError} from '../cli-readiness.js';
import {inventoryScope,inventoryEnvironment} from '../inventory-scope.js';
import {cliDistFile} from '../cli-dist.js';
import {withPreparedBindings, createSearchPages, discoveryView, loadDiscoveryMarket, restoreLegacyInterface} from './discovery-view.js';

const execFileP = (file, args, options) => new Promise((resolve, reject) => {
  const {onOutput, onChild, ...nativeOptions} = options;
  const child = execFile(file, args, nativeOptions, (error, stdout, stderr) => error
    ? reject(Object.assign(error, {stdout, stderr})) : resolve({stdout, stderr}));
  onChild?.(child);
  child.stdout?.on('data', bytes => onOutput?.(String(bytes), 'stdout'));
  child.stderr?.on('data', bytes => onOutput?.(String(bytes), 'stderr'));
});
const MAX_OUTPUT = 4 * 1024 * 1024;
const STATIC_INTERFACE_FILES = ['dist/dsh-med.js', 'dist/cli/organized-directory-cli.js', 'dist/directory/directory-agent-tools.js',
  'data/entry-index.json', 'data/standardization/entries.jsonl', 'data/capabilities/index.json',
  'data/capabilities/interfaces.json', 'data/cli-entry-migrations.json', 'data/sources/dsh-native-runtime.json'];

async function staticInterfaceStamp(source, scope) {
  if (!source) return null;
  const mutableFiles = [
    join(scope.user, 'index.json'), join(scope.user, '.inventory-transaction.json'), join(scope.formal, 'index.json'),
    join(source, 'data/cli-catalog-rebinding.json'), join(source, 'data/entry-intake-publishing.json'),
  ];
  const info = file => lstat(file, {bigint:true}).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  try {
    // An active user inventory or publication needs the CLI's full validation.
    await Promise.all([source, scope.user, scope.formal].map(root => noLinks(root, true)));
    if ((await Promise.all(mutableFiles.map(info))).some(Boolean)) return null;
    const files = [...STATIC_INTERFACE_FILES.map(file => join(source, file)), scope.policy];
    const stamps = await Promise.all(files.map(async file => {
      await noLinks(file, true);
      const stat = await info(file);
      if (!stat) return 'absent';
      assert(stat.isFile(), 'Catalog input must be a regular file');
      return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs].join(':');
    }));
    return stamps.join('|');
  } catch {
    // Leave filesystem and catalog errors to the native command.
    return null;
  }
}
const installPhases = {resolve: 'resolving', prepare: 'installing', download: 'downloading', install: 'installing', verify: 'verifying'};

function installationOutput(exec) {
  let pending = '';
  return (text, stream) => {
    exec.onOutput?.(text);
    if (stream !== 'stderr') return;
    const lines = (pending + text).split('\n');
    pending = (lines.pop() ?? '').slice(-1024);
    for (const line of lines) {
      const match = /^\{"installProgress":"([a-z]+)"\}\r?$/.exec(line);
      if (match && Object.hasOwn(installPhases, match[1])) exec.onPhase?.(installPhases[match[1]]);
    }
  };
}
const OFFLINE_CONFIG = JSON.stringify({_locked: false, schemaVersion: 1, apis: {}}) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const methods = new Set(['search', 'inspect', 'neighbors', 'entryedit_add', 'draft']);
const sourceNotice = 'Directory claims and drafts are not installed tools or validated medical results.';

function object(value, keys, label) {
  assert(value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)), `invalid ${label}`);
  assert(Object.keys(value).every(key => keys.includes(key)), `${label} contains an unsupported field`);
}
function bounded(value, label, max = 1200) {
  assert(typeof value === 'string' && value.trim() && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) && !value.startsWith('-'), `invalid ${label}`);
  return value;
}
function within(root, path) {
  const rel = relative(root, path);
  return rel === '' || rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
async function noLinks(path, allowMissing = false) {
  let current = resolve(path);
  while (true) {
    const info = await lstat(current).catch(error => {if (error.code !== 'ENOENT') throw error;});
    assert(info || allowMissing, 'required ecosystem path is missing');
    assert(!info?.isSymbolicLink(), 'ecosystem paths cannot use symlinks or junctions');
    const parent = dirname(current); if (parent === current) break; current = parent;
  }
}
async function directory(path) {
  await noLinks(path, true); await mkdir(path, {recursive: true}); await noLinks(path);
  assert((await lstat(path)).isDirectory(), 'ecosystem directory is not a directory');
}
export async function scanLinks(root, {list=readdir,inspect=lstat,nativePackageCache} = {}) {
  let count = 0;
  async function visit(path, depth) {
    assert(depth <= 16, 'ecosystem storage nesting exceeds 16');
    for (const entry of await list(path, {withFileTypes: true})) {
      assert(++count <= 10000, 'ecosystem storage needs maintenance before continuing');
      const next = join(path, entry.name), info = await inspect(next).catch(error=>{
        // A concurrent atomic receipt write can rename its temp file after
        // readdir. Only that known temporary-file race is harmless.
        if(error.code==='ENOENT' && /\.json\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.tmp$/.test(entry.name))return null;
        throw error;
      });
      if(!info)continue;
      assert(!info.isSymbolicLink(), 'ecosystem storage cannot contain symlinks or junctions');
      if (next === nativePackageCache) {
        assert(info.isDirectory(), 'native package cache must be a real directory');
        continue;
      }
      if (info.isDirectory()) await visit(next, depth + 1);
      else assert(info.isFile() && info.nlink === 1, 'ecosystem storage cannot contain hard links or special files');
    }
  }
  await visit(root, 0);
}
async function atomic(path, value) {
  await noLinks(path, true); const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    for(let attempt=0;;attempt++) {
      try {await noLinks(path,true);await rename(temporary,path);break;}
      catch(error) {if(process.platform!=='win32'||!['EPERM','EACCES','EBUSY'].includes(error.code)||attempt>=5)throw error;await delay(20*2**attempt);}
    }
  }
  finally {await unlink(temporary).catch(error => {if (error.code !== 'ENOENT') throw error;});}
}
async function readOptional(path) {
  await noLinks(path, true);
  const info = await lstat(path).catch(error => {if (error.code !== 'ENOENT') throw error;});
  if (!info) return null;
  assert(info.isFile() && info.nlink === 1 && info.size <= MAX_OUTPUT, 'invalid ecosystem receipt');
  return JSON.parse(await readFile(path, 'utf8'));
}

// Early prerequisite checks only; DSH-Med remains the authoritative parser.
// Return field names, never configuration values or credentials.
// Configuration parsing is delegated to the native CLI, including timeoutMs=0.
// Generation does not require an installed rc.2 runtime. Admission reports that
// prerequisite separately in its own installationChecks.

function plan(args) {
  object(args, ['action', 'query', 'id', 'limit', 'research', 'section', 'mode', 'depth', 'cursor'], 'ecosystem arguments');
  assert(methods.has(args.action), 'unsupported ecosystem action');
  const mutation = args.action === 'entryedit_add';
  assert(args.research === undefined || mutation && typeof args.research === 'boolean', 'research is only supported for entryedit_add');
  if (args.action === 'draft') {
    assert(Object.keys(args).every(key => ['action', 'id'].includes(key)), 'draft accepts only an optional id');
    if (args.id !== undefined) assert(/^a-[a-f0-9]{20}$/.test(args.id), 'invalid add draft id');
    return planCli({args: ['create', 'history', ...(args.id ? [args.id] : [])]});
  }
  if (mutation) {
    assert(Object.keys(args).every(key => ['action', 'query', 'research'].includes(key)), 'entryedit_add accepts query and research only; apply and resume are not exposed');
    const query = bounded(args.query, 'query');
    return planCli({args: ['create', 'draft', query], ...(args.research === undefined ? {} : {research:args.research})});
  }
  assert(args.limit === undefined || Number.isSafeInteger(args.limit) && args.limit >= 1 && args.limit <= 30, 'limit must be 1..30');
  const action = {kind: args.action === 'inspect' ? 'inspect-entry' : args.action, limit: args.limit ?? 10, maxBytes: 32768};
  if (args.action === 'search') {
    assert(args.id === undefined && args.section === undefined && args.mode === undefined && args.depth === undefined, 'search accepts query, limit and cursor');
    action.query = bounded(args.query, 'query'); assert(action.query.trim().length >= 2, 'search query is too short');
  } else {
    action.entryId = bounded(args.id, 'Entry id', 500);
    assert(/^(?:mcp|skill|cli|dsh-plugin|entry):/.test(action.entryId), 'expected an explicit Entry id');
    if (args.query !== undefined) bounded(args.query, 'query');
    if (args.action === 'inspect') {
      assert(args.mode === undefined && args.depth === undefined, 'inspect does not accept neighbor controls');
      action.section = args.section ?? 'overview';
      assert(['overview', 'capabilities', 'interfaces', 'interface-sources', 'materials'].includes(action.section), 'unsupported inspect section');
    } else {
      assert(args.section === undefined, 'neighbors does not accept section');
      action.mode = args.mode ?? 'dependencies';
      assert(['dependencies', 'producers', 'consumers', 'alternatives', 'complements'].includes(action.mode), 'unsupported neighbor mode');
      if (args.depth !== undefined) assert(action.mode === 'dependencies' && Number.isSafeInteger(args.depth) && args.depth >= 1 && args.depth <= 3, 'invalid dependency depth');
      if (action.mode === 'dependencies') action.depth = args.depth ?? 1;
    }
  }
  if (args.cursor !== undefined) {
    object(args.cursor, ['offset', 'itemOffset', 'snapshotId'], 'cursor');
    assert(Number.isSafeInteger(args.cursor.offset) && args.cursor.offset >= 0 && Number.isSafeInteger(args.cursor.itemOffset) && args.cursor.itemOffset >= 0 && /^[a-f0-9]{64}$/.test(args.cursor.snapshotId), 'invalid cursor');
    Object.assign(action, args.cursor);
  }
  // Top-level `search` writes a record beside the installed CLI. `query --action`
  // is the supported read-only Agent interface and never calls saveSearchRecord.
  return {argv: ['query', args.query ?? args.id, '--action', JSON.stringify(action), '--json'], mutation: false};
}

function parseOutput(stdout, stderr) {
  try {return {parsed: true, data: JSON.parse(stdout)};} catch { /* Error JSON may be on stderr after structured logging. */ }
  for (const line of stderr.trim().split(/\r?\n/).reverse()) {
    try {const data = JSON.parse(line); if (data?.error) return {parsed: true, data};} catch { /* Ignore diagnostics. */ }
  }
  return {parsed: false, data: {stdout: stdout.slice(0, 4000), stderr: stderr.slice(-4000)}};
}

/** A bounded native CLI adapter, not a second Agent loop or an installer.
 * `runner` is an explicit test seam with the execFile(file, argv, options) contract.
 */
export function createEcosystem(cfg, {root, signal: hostSignal, approve, runner = execFileP, parseYaml, inspectProcesses, credentials, configurationAccess,configurationResolved, entryProtocol = loadEntryProtocol, market} = {}) {
  assert(cfg && typeof cfg === 'object', 'ecosystem configuration is required');
  bounded(root, 'root', 4000); assert(isAbsolute(root), 'ecosystem root must be absolute');
  const configuredSource = cfg.ecosystemDir || cfg.catalogDir;
  const source = typeof configuredSource === 'string' && configuredSource.trim() ? resolve(configuredSource) : null;
  const absoluteRoot = resolve(root), inventory = join(absoluteRoot, 'user-inventory');
  const scope=inventoryScope(inventory),formal=scope.formal;
  const configuration = createComponentConfiguration({root:absoluteRoot,provider:credentials});
  const state = join(absoluteRoot, 'ecosystem-state'), offlineApi = join(state, 'offline-apis.json');
  const cli = source ? join(source, 'dist', 'dsh-med.js') : null;
  assert(!source || !within(source, absoluteRoot), 'ecosystem writable root cannot be inside the source catalog');
  const timeout = cfg.ecosystemTimeoutMs ?? 300000;
  assert(Number.isSafeInteger(timeout) && timeout >= 1000 && timeout <= 300000, 'invalid ecosystem timeout');
  const installTimeout = cfg.ecosystemInstallTimeoutMs ?? 30 * 60_000;
  assert(Number.isSafeInteger(installTimeout) && installTimeout >= 1000 && installTimeout <= 60 * 60_000, 'invalid ecosystem install timeout (1000..3600000 ms)');
  let inventoryBusy = false;
  const activeInstallEntries = new Set();

  const missingCli = cause => Object.assign(cliSetupError(cause), {
    operationPerformed: false, runtimeVerified: false,
    required: ['ecosystemDir or catalogDir'],
    next: 'Set ecosystemDir (or catalogDir) in this plugin configuration to a built DSH-Med directory containing dist/dsh-med.js. Reload the plugin after changing configuration, then retry. The bundled component catalog remains available.',
  });

  async function preparedCliProtocol({entryId,operationId}, record) {
    assert(typeof entryId==='string'&&entryId.startsWith('cli:')&&/^[a-f0-9]{64}$/.test(operationId),'Invalid CLI preparation identity');
    record ??= await readOptional(join(state,operationId+'.json'));
    const plan=record?.data?.plan;
    if(record?.status!=='completed'||record.operationId!==operationId||record.cliSnapshot?.entryId!==entryId||record.data?.status!=='installed'||plan?.type!=='cli'||!plan.details)return undefined;
    const {cliProtocol:protocol,sourceEntrypointKind}=plan.details;
    if(protocol==='stdio-mcp'||protocol==='http-mcp')return protocol;
    if(sourceEntrypointKind==='stdio-server')return 'stdio-mcp';
    if(!source)return protocol;
    const classifier=cliDistFile(source,'install/cli.js');
    await noLinks(classifier,true);
    const info=await lstat(classifier).catch(error=>{if(!['ENOENT','ENOTDIR'].includes(error.code))throw error;});
    if(!info)return protocol;
    assert(info.isFile()&&info.size<=1024*1024,'Invalid CLI protocol classifier');
    const {cliProtocol}=await import(pathToFileURL(classifier).href);
    return typeof cliProtocol==='function'?cliProtocol(plan):protocol;
  }

  let offlineSetup
  async function ensureOfflineConfig() {
    try {await writeFile(offlineApi, OFFLINE_CONFIG, {flag: 'wx', mode: 0o600});}
    catch (error) {if (error.code !== 'EEXIST') throw error; assert(await readFile(offlineApi, 'utf8') === OFFLINE_CONFIG, 'offline API configuration changed');}
  }
  async function prepare({signal} = {}) {
    signal?.throwIfAborted();
    if (!cli) throw missingCli();
    const info = await lstat(cli).catch(error=>{if(['ENOENT','ENOTDIR'].includes(error.code))throw missingCli(error);throw error});
    await noLinks(cli); signal?.throwIfAborted();
    assert(info.isFile() && info.size <= 2 * 1024 * 1024, 'DSH-Med CLI must be a bounded regular file');
    signal?.throwIfAborted(); await directory(absoluteRoot); signal?.throwIfAborted(); await directory(inventory); signal?.throwIfAborted(); await directory(formal); signal?.throwIfAborted(); await directory(state);
    signal?.throwIfAborted(); await scanLinks(inventory); signal?.throwIfAborted(); await scanLinks(formal);
    // The native installer manages package trees, including virtualenv and npm
    // links. Each selected home and its launch artifacts are checked on access.
    signal?.throwIfAborted(); await scanLinks(state, {nativePackageCache:join(state,'component-homes')}); signal?.throwIfAborted();
    // Concurrent first readers must not observe a half-written offline file.
    // Share just the in-flight check and verify afresh on the next request.
    offlineSetup ??= ensureOfflineConfig().finally(()=>{offlineSetup=undefined})
    await offlineSetup
  }

  async function perform(request, args, exec = {}, preparationRevision) {
      const signals=[hostSignal,jobs.signal,exec.signal].filter(Boolean);
      exec={...exec,signal:signals.length>1?AbortSignal.any(signals):signals[0]};exec.signal?.throwIfAborted();
      const installMutationKey = request.mutation && request.install && !request.install.dryRun ? request.install.entryId : null;
      if (installMutationKey) {
        assert(!activeInstallEntries.has(installMutationKey), 'Installation for this component is already in progress');
        activeInstallEntries.add(installMutationKey);
      } else if (request.mutation) {
        assert(!inventoryBusy, 'ecosystem mutation already in progress');
        inventoryBusy = true;
      }
      try {
        await prepare(exec); exec.signal?.throwIfAborted();
        const paperWorkspace = join(state, 'paper-workspace');
        const operationId = installationOperationId(request.argv, preparationRevision);
        const receiptPath = join(state, operationId + '.json');
        const previous = request.mutation ? await readOptional(receiptPath) : null;
        if (request.install && previous?.status === 'completed' && previous.cliSnapshot) {
          const cliBinding = {entryId:request.install.entryId, operationId};
          const protocol = await preparedCliProtocol(cliBinding, previous);
          const {cliSnapshot} = previous;
          const cliProtocol = protocol!=='stdio-mcp' && protocol!=='http-mcp';
          if (cliSnapshot.publicTool && cliProtocol) {
            await resolveCliImports(absoluteRoot, [cliBinding]);
            return {status:'completed', reused:true, operationId, data:previous.data, cliSnapshot, cliBinding,
              executable:false, runtimeVerified:false, next:'Add cliBinding to spec.clis and the Entry to spec.entries. Verify the registered CLI tool after installing the bundle.'};
          }
          if (!cliSnapshot.publicTool && cliProtocol) {
            assert.deepEqual(await snapshotPreparedCli(absoluteRoot, request.install.entryId, previous.data), cliSnapshot,
              'Installed CLI launch files changed after preparation');
            return {status:'completed', reused:true, operationId, data:previous.data, cliSnapshot,
              executable:false, runtimeVerified:false, next:'Use cliSnapshot.launcherPath with the current Host command permissions.'};
          }
        }
        if (request.install && previous?.status === 'completed' && previous.mcpSnapshot) {
          await resolveMcpImports(absoluteRoot, [{entryId:request.install.entryId,operationId}],parseYaml);
          return {status:'completed',reused:true,operationId,data:previous.data,mcpBinding:{entryId:request.install.entryId,operationId},
            executable:false,runtimeVerified:false,next:'Add mcpBinding to spec.mcps and the Entry to spec.entries. In a task, use medical_mcp_connect to discover the selected tools, then verify a relevant business call. Prepare the local provider again on another machine. Preparation does not grant paid calls.'};
        }
        if (request.install && previous?.status === 'completed' && previous.skillSnapshot) {
          await resolveSkillImports(absoluteRoot, [{ entryId: request.install.entryId, operationId }]);
          return {status: 'completed', reused: true, operationId, data: previous.data,
            skillBinding: {entryId: request.install.entryId, operationId},
            executable: false, runtimeVerified: false,
            next: 'Add skillBinding to spec.skills and record its Entry in spec.entries. The bundle will copy the verified files and load them through native DSH skill services; preparation alone does not activate the Skill.'};
        }
        if (previous && ['started', 'outcome-unknown'].includes(previous.status)) {
          return {exitCode: null, status: 'outcome-unknown', automaticRetryAllowed: false, operationId, data: previous,
            next: request.install ? 'Inspect the native receipt and files in the isolated component home before reconciling this interrupted preparation. Do not delete files or blindly retry.' : 'Inspect draft history and reconcile the previous operation before any manual retry.', executable: false, runtimeVerified: false};
        }
        if (request.create) {
          const protocolFile = join(source, 'dist', 'authoring', 'create-cli.js');
          await noLinks(protocolFile, true);
          const info = await lstat(protocolFile).catch(error => {if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;});
          if (!info?.isFile()) return {status:'requires-cli-update', exitCode:null, operationPerformed:false, source,
            next:'Build or select a DSH-Med distribution with the current create subcommands.', executable:false, runtimeVerified:false};
          if (request.entry || request.modelGeneration) {
            for (const file of [cliDistFile(source, 'entry-add-draft.js'), join(source,'dist','metaharness','settings.js')]) await noLinks(file);
            const native = await entryProtocol(source);
            const blocked = await entryEffects(request, {inventory, native});
            if (blocked) return blocked;
            if (request.modelGeneration) {
              let configured = false;
              try {native.parseSettings(await readOptional(join(paperWorkspace, '_settings.json'))); configured = true;}
              catch (error) {if (!(error instanceof SyntaxError) && error.code !== 'ERR_ASSERTION' && !(error instanceof TypeError)) throw error;}
              if (!configured) return {status:'requires-configuration', exitCode:null, operationPerformed:false, paperWorkspace,
                required:['valid DSH-Med model settings (_settings.json)'], executable:false, runtimeVerified:false,
                next:'Configure the Creator DSH-Med model for paper generation, revision or repair. To import local code and tests, use create draft --paper FILE --module FILE --tests FILE.'};
            }
          }
        }
        const preparedInputs = [];
        let inputBytes = 0;
        for (const item of request.files ?? []) {
          assert(typeof exec.readMaterial === 'function', 'CLI input files require the parent Agent native filesystem');
          exec.signal?.throwIfAborted();
          const bytes = await exec.readMaterial(item.path, 32 * 1024 * 1024);
          assert((Buffer.isBuffer(bytes) || bytes instanceof Uint8Array) && bytes.byteLength <= 32 * 1024 * 1024, 'Invalid CLI input bytes');
          inputBytes += bytes.byteLength; assert(inputBytes <= 100 * 1024 * 1024, 'CLI inputs exceed 100 MiB limit');
          preparedInputs.push({item, bytes});
        }
        let grant = null;
        if (request.research || request.approvalReason) {
          assert(typeof approve === 'function' && exec.agent && typeof exec.callId === 'string', 'remote Entry research requires native approval');
          grant = await approve(exec, request.approvalReason ?? ('Research an Entry draft using the configured service for ' + (args.query ?? request.argv.slice(2).join(' ')) + '. This may use model credentials, download materials and incur cost.'));
          exec.signal?.throwIfAborted();
          assert(grant?.outcome === 'allowed-once', 'remote Entry research was not approved');
          exec.signal?.throwIfAborted();
        }
        const env = inventoryEnvironment(scope);
        delete env.SAGEMED_DIRECTORY_VIEW;
        if(request.compactDirectory)env.SAGEMED_DIRECTORY_VIEW='compact';
        if(process.versions.electron!==undefined)env.ELECTRON_RUN_AS_NODE='1';
        for (const key of Object.keys(env)) if (['NODE_OPTIONS', 'NODE_PATH', 'DSH_MED_METAHARNESS_HOME', 'DSH_MED_OFFLINE', ...(!request.research ? ['DSH_MED_API_CONFIG', 'DSH_MED_ENTRY_API_URL', 'DSH_MED_ENTRY_API_TOKEN_ENV'] : [])].includes(key.toUpperCase())) delete env[key];
        env.DSH_MED_METAHARNESS_HOME = join(state, 'paper-workspace');
        // pip verifies artifacts and owns its concurrent cache. Environments,
        // launchers and selected-tools files remain separate for each Entry.
        if (request.install) {
          const cache = join(homedir(), '.dsh-med-creator', 'c', hash(absoluteRoot).slice(0,16), 'pip-cache');
          await directory(cache); env.PIP_CACHE_DIR = cache;
        }
        if (!request.research) {
          env.DSH_MED_API_CONFIG = offlineApi;
          // Normal component discovery is local even if a future CLI or the
          // parent environment has optional cloud retrieval configured.
          env.DSH_MED_SEMANTIC_SEARCH = '0';
          // Without explicit research approval or approved paper/remote generation,
          // keep create draft/revise offline so localFallbackResearch cannot bypass approval.
          if (!request.modelGeneration && !request.entry?.externalPapers) env.DSH_MED_OFFLINE = '1';
        }
        let plannedComponent, preparingMcp = false, installOnlyCli = false;
        const hostDshEntry=()=>cfg.ecosystemDshEntry??process.argv.find(arg=>/[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/.test(arg));
        const installType = request.install?.entryId.split(':')[0];
        if (request.install || request.entryEffect === 'admit' || request.profileInstall) {
          // The legacy installer must never target Desktop's live Profile or a user home.
          for (const key of Object.keys(env)) if (['DSH_HOME', 'GITHUB_TOKEN', 'GH_TOKEN', 'GIT_ASKPASS', 'SSH_ASKPASS'].includes(key.toUpperCase()) || key.toUpperCase().startsWith('GIT_CONFIG')) delete env[key];
          // Public, pinned material downloads need no account credentials. Keep
          // the installer's git fallback noninteractive and without credential helpers.
          env.GIT_TERMINAL_PROMPT = '0'; env.GIT_CONFIG_NOSYSTEM = '1';
          env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
          env.GIT_CONFIG_COUNT = '1'; env.GIT_CONFIG_KEY_0 = 'credential.helper'; env.GIT_CONFIG_VALUE_0 = '';
        }
        if (request.install) {
          delete env[deepResearchEndpointEnv];
          env.DSH_HOME = installType === 'mcp' || installType === 'cli' && !request.install.dryRun
            ? await prepareComponentHome(absoluteRoot, request.install.entryId) : componentHome(absoluteRoot, request.install.entryId);
          if (installType === 'skill') {await directory(env.DSH_HOME); await scanLinks(env.DSH_HOME);}
          if (!request.install.dryRun) {
            exec.signal?.throwIfAborted();
            exec.onPhase?.('preflight');
            const preflight = async installOnly => {
              const planned = await runner(process.execPath, ecosystemCliArgs(cli, ['metaharness', 'install', request.install.entryId, '--dry-run', '--json',
                ...(installType === 'cli' ? ['--no-user-path'] : []), ...(installOnly ? ['--install-only'] : [])]),
              {cwd: absoluteRoot, env, timeout, maxBuffer: MAX_OUTPUT, windowsHide: true, shell: false, signal: exec.signal, encoding: 'utf8', onOutput: exec.onOutput, onChild: exec.onChild});
              return parseOutput(String(planned.stdout ?? ''), String(planned.stderr ?? ''));
            };
            let parsed = await preflight(installType === 'mcp');
            if (installType === 'cli' && cliCanPrepareBeforeRuntimeConfiguration(parsed.data?.plan)) {
              installOnlyCli = true;
              parsed = await preflight(true);
            }
            assert(parsed.parsed && parsed.data.status === 'planned', 'Installer preflight did not return a plan');
            assert(matchesComponentEntry(parsed.data, request.install.entryId), 'Installer preflight does not match the selected Entry');
            const plan = parsed.data.plan;
            assert(plan && typeof plan.type === 'string', 'Installer preflight has no component type');
            assert(plan.type === installType, 'Installer preflight type differs from the selected Entry');
            assert(acceptsPreparationRevision(plan, preparationRevision), 'Installer preflight no longer matches the reviewed preparation revision');
            let support=installationSupport(plan,{entryId:request.install.entryId});
            if(support.status==='requires-configuration' && support.configurable) {
              const configured=await configuration.describe(request.install.entryId,plan);
              const localDeepResearch=isDeepResearchLoopbackPlan(plan);
              const endpoint=localDeepResearch && configured.writable && configured.ready ? await configuration.deepResearchEndpoint(request.install.entryId,plan) : undefined;
              if(!configured.writable || !configured.ready || localDeepResearch && endpoint===undefined)return {status:'requires-configuration',operationPerformed:false,data:parsed.data,adapter:support,configuration:configured,executable:false,runtimeVerified:false,next:'Fill in the required fields in the component settings to continue preparation. Paid calls require separate authorization.'};
              if(endpoint!==undefined)env[deepResearchEndpointEnv]=endpoint;
              support=installationSupport(plan,{allowCredentialReferences:true});
            }
            if(!support.supported)return {status:support.status,operationPerformed:false,data:parsed.data,adapter:support,executable:false,runtimeVerified:false,next:support.reason};
            if (plan.requiresAllowUnreviewed || plan.installability && plan.installability !== 'ready') return {status: 'requires-configuration', operationPerformed: false, data: parsed.data, executable: false, runtimeVerified: false};
            if(plan.type==='mcp') {
              preparingMcp=true;
              assert(resolve(plan.destination)===join(env.DSH_HOME,'cordis.patch.yml'),'MCP plan escaped its isolated home');
              const entry=hostDshEntry();
              if(!entry||!isAbsolute(entry))return {status:'requires-configuration',operationPerformed:false,data:parsed.data,adapter:support,required:['ecosystemDshEntry (current Harness JavaScript CLI entry for isolated configuration validation)'],executable:false,runtimeVerified:false};
              // Electron's ASAR-backed CLI is a supported read-only entry too.
              assert((await stat(entry)).isFile(),'Configured Harness CLI is missing');
              env.DSH_FORGE_DSH_ENTRY=entry;
            } else if (plan.type === 'skill') {
              assert(/^[a-f0-9]{40}$/i.test(plan.revision), 'Skill preflight requires a pinned revision');
              assert(typeof plan.destination === 'string' && within(join(env.DSH_HOME, 'skills'), resolve(plan.destination)), 'Skill preflight destination escaped the isolated home');
            }
            plannedComponent = plan;
          }
        }
        const effectiveArgv = [...request.argv];
        if (installType === 'cli') effectiveArgv.push('--no-user-path');
        if (request.profileInstall) {
          effectiveArgv.push('--home', join(state, 'paper-profile-home'));
          const entry=hostDshEntry();
          if (entry !== undefined) {
            assert(isAbsolute(entry) && (await stat(entry)).isFile(), 'Configured Harness CLI is missing');
            env.DSH_FORGE_DSH_ENTRY=entry;
          }
        }
        if(preparingMcp || installOnlyCli || request.install?.dryRun && request.install.entryId.startsWith('mcp:'))effectiveArgv.push('--install-only'); // Keep service startup separate from dependency preparation.
        const inputs = [];
        if (preparedInputs.length) {
          const inputsDir = join(state, 'inputs', randomUUID()); await directory(inputsDir);
          for (const {item, bytes} of preparedInputs) {
            exec.signal?.throwIfAborted();
            const extension = extname(item.path).toLowerCase();
            const target = join(inputsDir, 'input-' + item.index + (['.pdf', '.md', '.txt', '.js', '.mjs'].includes(extension) ? extension : '.txt'));
            await noLinks(target, true); await writeFile(target, bytes, {flag: 'wx', mode: 0o600});
            effectiveArgv[item.index] = target; inputs.push({source: item.path, target, sha256: hash(bytes), size: bytes.byteLength});
          }
        }
        // Keep the canonical receipt key for earlier runs, including unknown outcomes.
        if (effectiveArgv[0] === 'metaharness' && effectiveArgv[1] === 'edit' && effectiveArgv[2] === 'add') {
          effectiveArgv.splice(0, 3, 'create');
        }
        const realInstall = request.install && !request.install.dryRun;
        const commandTimeout = realInstall || request.entryEffect === 'admit' ? installTimeout : timeout;
        const cleanupGrace = realInstall ? 15_000 : 0;
        if (realInstall) {
          // The CLI owns the work deadline; the parent waits briefly for cleanup and the receipt.
          env.SAGEMED_INSTALL_BUDGET_MS = String(commandTimeout);
          env.SAGEMED_INSTALL_PROGRESS = '1';
        }
        if (request.compactDirectory && effectiveArgv[0] === 'neighbors' && !effectiveArgv.includes('--max-bytes')) {
          effectiveArgv.push('--max-bytes', '8192');
        }
        const observation = {operationId, ...(preparationRevision === undefined ? {} : {preparationRevision}), action: args.action ?? 'med_cli', argv: request.argv, effectiveArgv, inputs, source, startedAt: new Date().toISOString(), status: 'started', timeoutMs: commandTimeout, ...(plannedComponent ? {plan: plannedComponent} : {}), research: !!request.research, ...(grant ? {approval: {outcome: grant.outcome, callId: exec.callId}} : {})};
        if (request.mutation) await atomic(receiptPath, observation);
        let result, error;
        exec.signal?.throwIfAborted(); exec.onPhase?.(request.install ? 'installing' : 'running');
        const deadline = performance.now() + commandTimeout;
        const runnerOptions = {cwd: absoluteRoot, env, timeout: commandTimeout + cleanupGrace, maxBuffer: MAX_OUTPUT, windowsHide: true, shell: false, signal: exec.signal, encoding: 'utf8', onOutput: realInstall ? installationOutput(exec) : exec.onOutput, onChild: exec.onChild};
        try {exec.signal?.throwIfAborted(); result = await runner(process.execPath, ecosystemCliArgs(cli, effectiveArgv), runnerOptions);}
        catch (caught) {error = caught; result = caught;}
        const stdout = String(result?.stdout ?? ''), stderr = String(result?.stderr ?? '');
        assert(Buffer.byteLength(stdout) <= MAX_OUTPUT && Buffer.byteLength(stderr) <= MAX_OUTPUT, 'ecosystem output exceeds limit');
        const exitCode = error ? Number.isInteger(error.code) ? error.code : null : Number.isInteger(result?.exitCode) ? result.exitCode : 0;
        const interrupted = !!(error && (error.killed || error.signal || error.name === 'AbortError' || ['ABORT_ERR', 'ETIMEDOUT', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code)));
        const parsed = request.help && !error ? {parsed: true, data: {help: stdout}} : parseOutput(stdout, stderr);
        const unknown = interrupted || request.mutation && (exitCode === null || !parsed.parsed);
        let status = unknown ? 'outcome-unknown' : !parsed.parsed ? 'invalid-response' : exitCode === 2 ? 'pending' : exitCode === 0 ? 'completed' : 'failed';
        if (status === 'completed' && request.restoreLegacyInterface && parsed.data.context?.view !== 'compact' &&
            parsed.data.items?.[0]?.kind === 'json-fragment') {
          try {
            const digestPath = cliDistFile(source, 'snapshot-digest.js');
            await noLinks(digestPath);
            const {snapshotDigest} = await import(pathToFileURL(digestPath).href);
            const position = effectiveArgv.indexOf('--max-bytes');
            const argv = [...effectiveArgv];
            if (position < 0) argv.push('--max-bytes','32768');
            else argv[position + 1] = '32768';
            parsed.data = await restoreLegacyInterface(parsed.data, request.inspectEntry, async cursor => {
              exec.signal?.throwIfAborted();
              const remaining = Math.floor(deadline - performance.now());
              assert(remaining > 0, 'Interface inspection deadline elapsed');
              const continuation = ecosystemCliArgs(cli, [...argv, '--next', JSON.stringify(cursor)]);
              const answer = await runner(process.execPath, continuation, {...runnerOptions,timeout:remaining,onOutput:undefined});
              assert(!answer.exitCode, 'Interface continuation failed');
              return JSON.parse(String(answer.stdout));
            }, snapshotDigest);
          } catch {
            exec.signal?.throwIfAborted();
            return {status:'interface-unavailable', entryId:request.inspectEntry, executable:false,runtimeVerified:false,
              next:'A complete static interface could not be verified. Inspect the mounted tool’s live contract or request the native evidence with view=full.'};
          }
        }
        if (request.draft && !unknown && [0,2].includes(exitCode) && typeof parsed.data.status === 'string') status = parsed.data.status;
        if (request.draft && !unknown && exitCode === 1 && parsed.data.status === 'recovery-required') status = 'recovery-required';
        let skillSnapshot, mcpSnapshot, cliSnapshot, bindingError;
        if (request.install && status === 'completed') {
          status = parsed.data.status === 'configure' ? 'requires-configuration'
            : parsed.data.status === (request.install.dryRun ? 'planned' : 'installed') ? 'completed' : 'invalid-response';
          if (request.install.dryRun && !matchesComponentEntry(parsed.data, request.install.entryId)) status = 'invalid-response';
          if (!request.install.dryRun && status === 'completed') {
            try {
              exec.onPhase?.('binding');
              const installedPlan = parsed.data.plan;
              assert(matchesComponentEntry(parsed.data, request.install.entryId), 'Installed component differs from the selected Entry');
              assert.deepEqual(planIdentity(installedPlan), planIdentity(plannedComponent), 'Installed component differs from the preflight plan; reconcile its receipt');
              assert(installedPlan?.revision === plannedComponent.revision && installedPlan?.resolvedSource === plannedComponent.resolvedSource &&
                installedPlan?.destination === plannedComponent.destination &&
                parsed.data.installedPath === (installType === 'cli' ? installedPlan?.details?.targetPath : plannedComponent.destination),
                'Installed component differs from the preflight plan');
              if (preparingMcp) {
                const actual=parsed.data.plan?.details;
                const expected=plannedComponent.details;
                assert((actual?.expectedTool??actual?.selectedTool)===(expected?.expectedTool??expected?.selectedTool), 'Installed MCP Entry Tool differs from preflight');
                assert(actual?.integrity===expected?.integrity, 'Installed MCP artifact differs from preflight');
                assert(actual?.sourceIntegrity===expected?.sourceIntegrity, 'Installed MCP source differs from preflight');
                if(expected.providerKind==='github-npm')assert(actual?.providerKind===expected.providerKind &&
                  actual.providerPath===expected.providerPath && actual.packageName===expected.packageName && actual.version===expected.version &&
                  Object.entries(expected.sourceEvidence).every(([path,digest])=>actual.sourceEvidence?.[path]===digest),
                'Installed GitHub Node MCP differs from its preflight source evidence');
                mcpSnapshot=await snapshotMcp(absoluteRoot,request.install.entryId,parsed.data,parseYaml);
              } else if (installType === 'cli') {
                cliSnapshot = await snapshotPreparedCli(absoluteRoot, request.install.entryId, parsed.data);
              } else {
                const {contents, ...snapshot} = await snapshotSkill(absoluteRoot, request.install.entryId, parsed.data);
                skillSnapshot = snapshot;
              }
            } catch(error) {status='binding-failed';bindingError={phase:'binding',message:String(error.message).slice(0,1000),nativeInstallationCompleted:true};}
          }
        }
        const validInstallPlan = request.install && ['completed','requires-configuration'].includes(status) &&
          matchesComponentEntry(parsed.data, request.install.entryId);
        const adapter = validInstallPlan ? installationSupport(parsed.data.plan, {allowCredentialReferences:!!mcpSnapshot?.credentials,entryId:request.install.entryId}) : undefined;
        const output = {exitCode, status, data: parsed.data, ...(stderr ? {diagnostic: stderr.slice(-4000)} : {}), operationId,
          automaticRetryAllowed: false, executable: false, runtimeVerified: false, notice: sourceNotice,
          source, argv: request.argv, inputs, cliSha256: hash(await readFile(cli)), ...(bindingError?{bindingError}:{}),
          ...(request.install ? {componentHome: env.DSH_HOME, timeoutMs: commandTimeout, operationPerformed: !request.install.dryRun,
            adapter,
            ...(skillSnapshot ? {skillBinding: {entryId: request.install.entryId, operationId}, skillSnapshot} : {}),
            ...(mcpSnapshot?{mcpBinding:{entryId:request.install.entryId,operationId},mcpSnapshot}:{}),
            ...(cliSnapshot?{cliSnapshot,...(cliSnapshot.publicTool?{cliBinding:{entryId:request.install.entryId,operationId}}:{})}:{}),
            next: bindingError ? 'Native isolated installation completed, but Creator binding verification failed. No binding or loaded capability was issued. Inspect bindingError and the native receipt before any explicit retry; do not re-download or claim a business result automatically.' : mcpSnapshot ? 'Add mcpBinding to spec.mcps and the Entry to spec.entries. In a task, use medical_mcp_connect to discover the selected tools, then verify a relevant business call. Prepare the local provider again on another machine. Preparation does not grant paid calls.' : skillSnapshot ? 'Add skillBinding to spec.skills and its Entry to spec.entries. Creator copies the verified files into the bundle and mounts native DSH Skill discovery/loading. Scripts and business dependencies are not executed or validated by file installation.' : 'This is an installation plan or configuration result, not a loaded Agent capability. The adapter field states supported scope and the concrete next action; do not offer unsupported installation as a user choice.'} : {}),
          ...(request.searchRecord ? {searchRecords: join(source, 'runs', 'search', 'queries')} : {}),
          ...(request.draft ? {inventory, paperWorkspace, entryEffect:request.entryEffect,
            ...(typeof parsed.data.status === 'string' ? {nativeStatus:parsed.data.status} : {}),
            ...(typeof parsed.data.ready === 'boolean' ? {entryReady:parsed.data.ready} : {}),
            next: unknown ? 'Inspect native history and reconcile the interrupted operation; do not replay automatically.' : parsed.data.next ?? 'Follow the native review.phase, current review.digest and nextActions. Component admission is separate from DSH Preset activation and the human Save decision. Only add history is read-only; resume can research or retry admission.'} : {})};
        if(cliSnapshot)output.next=cliSnapshot.publicTool?'Add cliBinding to spec.clis and the Entry to spec.entries. After bundle installation call the registered cli_<name>_<hash> tool with argv as a string array and verify its task result.':'Use cliSnapshot.launcherPath with the current Host command permissions.';
        if(request.install?.dryRun) {
          if(adapter?.reason)output.next=adapter.reason;
          else if(!adapter)output.next=status==='invalid-response' ? 'The native installer response could not be verified for the selected Entry.'
            : 'The native installer did not return a plan. Inspect the diagnostic before retrying.';
        }
        if (request.mutation) await atomic(receiptPath, {...observation, status, completedAt: new Date().toISOString(), exitCode, data: parsed.data, ...(bindingError?{bindingError}:{}), ...(skillSnapshot ? {skillSnapshot} : {}), ...(mcpSnapshot?{mcpSnapshot}:{}), ...(cliSnapshot?{cliSnapshot}:{}), automaticRetryAllowed: false});
        return output;
      } finally {
        if (installMutationKey) activeInstallEntries.delete(installMutationKey);
        else if (request.mutation) inventoryBusy = false;
      }
  }
  const jobs = createInstallationJobs({root: absoluteRoot, prepare, readOptional, atomic, parseYaml,
    run: (args, exec, revision) => perform(planCli(args), args, exec, revision),
    plan: async (entryId, exec = {}) => {
      const result = await perform(planCli({args:['metaharness','install',entryId,'--dry-run','--json']}), {}, exec);
      assert(result.status==='completed', 'Recovery preflight did not verify the selected Entry');
      return result.data;
    }, inspectProcesses});
  const configurationRequests = new Map(),credentialWrites=new Set();
  const searchPages = createSearchPages();
  const interfaceReceipts = new Map();
  let disposal;
  function dispose(){
    if(disposal)return disposal;
    searchPages.clear();
    interfaceReceipts.clear();
    const stopped=jobs.dispose();
    disposal=Promise.allSettled([stopped,...credentialWrites]).then(results=>{
      const errors=results.filter(result=>result.status==='rejected').map(result=>result.reason);
      if(errors.length)throw new AggregateError(errors,'Component cleanup finished with cancellation or configuration persistence errors');
    });
    return disposal;
  }
  const assertConfigurationOpen=()=>{hostSignal?.throwIfAborted();jobs.signal.throwIfAborted();};
  const configurationClosed=()=>hostSignal?.aborted||jobs.signal.aborted;
  function interruptedConfiguration(input,saved,preparationStarted=false){
    const message=saved===true?'Component configuration was saved, but its Host closed before continuation.':
      'Component configuration write had started when its Host closed; its save outcome is unknown.';
    return Object.assign(new Error(message+(preparationStarted?' Inspect the preparation receipt before retrying; preparation may already have started.':' No preparation retry or Creator continuation was started. Reopen configuration in the current Host to verify it.')),
      {code:'CONFIGURATION_HOST_CLOSED',status:409,configurationSaved:saved,configurationCleared:saved===true&&input.clear===true,continuationExecuted:preparationStarted?null:false,preparationMayHaveStarted:preparationStarted,outcomeUnknown:saved!==true});
  }
  function configurationOwner(job, sessionId) {
    if(sessionId===undefined)return null;
    assert(typeof sessionId==='string'&&sessionId.length>0&&sessionId.length<=300,'Invalid component configuration conversation');
    const access=configurationAccess?.(job,sessionId);
    assert(job.ownerSessionId===sessionId||access,'Resume the owning conversation before configuring this component');
    return access;
  }
  async function configurationPlan(id, sessionId) {
    assertConfigurationOpen();
    const job=await jobs.control({action:'status',id});
    assertConfigurationOpen();
    const access=configurationOwner(job,sessionId);
    assert(job.status!=='running','Wait for preparation before changing component configuration');
    const result=await perform(planCli({args:['metaharness','install',job.entryId,'--dry-run','--json']}),{},{});
    assertConfigurationOpen();
    const plan=result.data?.plan;
    assert(result.status==='completed' && result.adapter?.configurable,'This component has no verified API configuration form');
    if(access?.expectedConfigurationDigest)assert(configurationIdentity(absoluteRoot,job.entryId,plan).digest===access.expectedConfigurationDigest,'The saved component configuration identity changed; migrate or prepare the component again before configuring it');
    return {job,plan,access};
  }
  return {
    jobs,
    dispose,
    preparedCliProtocol: selection => preparedCliProtocol(selection),
    configuration: {
      describe: async (id, sessionId) => {const {job,plan,access}=await configurationPlan(id,sessionId);const described=await configuration.describe(job.entryId,plan);assertConfigurationOpen();return {id,ownerSessionId:sessionId??job.ownerSessionId,sourceOwnerSessionId:job.ownerSessionId,...described,...(access?.runId?{runId:access.runId,experimentId:access.experimentId,versionId:access.versionId}:{})};},
      save: async input => {
        assertConfigurationOpen();
        assert(input && Object.keys(input).every(k=>['id','digest','values','clear','resume','sessionId','requestId'].includes(k)),'Invalid component configuration request');
        assert(input.resume===undefined || typeof input.resume==='boolean','Invalid resume decision');
        if(input.requestId!==undefined)assert(typeof input.requestId==='string' && /^[A-Za-z0-9_-]{8,120}$/.test(input.requestId),'Invalid configuration request identity');
        // Keep only a hash and promise: neither retries nor UI correlation may
        // retain submitted secret values or repeat preparation after a timeout.
        const identity=input.requestId ? `${input.sessionId ?? ''}:${input.id}:${input.requestId}` : null;
        const fingerprint=hash(JSON.stringify(input));
        const previous=identity && configurationRequests.get(identity);
        if(previous){assert(previous.fingerprint===fingerprint,'Configuration request identity was reused for a different action');return previous.promise;}
        const apply=async()=>{
          const {job,plan,access}=await configurationPlan(input.id,input.sessionId);
          assertConfigurationOpen();
          let result,preparationStarted=false;
          const writing=configuration.save(job.entryId,plan,input);credentialWrites.add(writing);
          try{result=await writing;}
          catch(error){if(configurationClosed())throw interruptedConfiguration(input,null);throw error;}
          finally{credentialWrites.delete(writing);}
          if(configurationClosed())throw interruptedConfiguration(input,true);
          try{
          const current=await jobs.control({action:'status',id:input.id});
          assertConfigurationOpen();
          configurationOwner(current,input.sessionId);
          const resume=input.resume && !input.clear && result.ready && current.status==='requires-configuration';
          let resumed=null;
          if(resume){assertConfigurationOpen();preparationStarted=true;resumed=await jobs.control({action:'retry',id:input.id});}
          assertConfigurationOpen();
          if(result.ready&&!input.clear)configurationResolved?.(job,input.sessionId,access);
          return {configuration:{id:input.id,ownerSessionId:input.sessionId??job.ownerSessionId,sourceOwnerSessionId:job.ownerSessionId,...result},...(resumed?{job:resumed}:{}),
            continuation:{status:input.clear?'configuration-cleared':resumed?'preparation-resumed':result.ready?'ready':'requires-configuration',jobId:input.id,ownerSessionId:input.sessionId??job.ownerSessionId,sourceOwnerSessionId:job.ownerSessionId,requestId:input.requestId ?? null,...(access?.runId?{runId:access.runId,experimentId:access.experimentId,versionId:access.versionId}:{}),businessVerified:false,paidUseAuthorized:false}};
          }catch(error){if(configurationClosed())throw interruptedConfiguration(input,true,preparationStarted);throw error;}
        };
        const promise=apply();
        if(identity){configurationRequests.set(identity,{fingerprint,promise});if(configurationRequests.size>1000)configurationRequests.delete(configurationRequests.keys().next().value);}
        return promise;
      },
    },
    // Harness has one deadline per tool. Installation runs a separate preflight
    // before the installer, then snapshots artifacts and persists its receipt.
    cliToolTimeoutMs: timeout + installTimeout + 60_000,
    execute: async (args, exec) => perform(plan(args), args, exec),
    executeCli: async (args, exec) => {
      const request = planCli(args);
      assert(!request.searchCursor, 'Search cursors are scoped to med_cli conversations');
      return perform(request, args, exec);
    },
    executeTool: async (args, exec = {}) => {
      if (args.job) {assert(Object.keys(args).length === 1, 'Job controls must be sent separately from CLI arguments'); return jobs.control(args.job, exec);}
      const request = planCli(args);
      if (request.install && !request.install.dryRun) return jobs.start(args, exec);
      const owner = exec.agent?.session?.id;
      if (request.searchCursor) {
        assertConfigurationOpen();
        exec.signal?.throwIfAborted();
        return withPreparedBindings(searchPages.next(request.searchCursor, owner), jobs, exec.signal);
      }
      const interfaceKey = request.defaultInterfaceInspection && owner ? JSON.stringify([owner,request.inspectEntry]) : null;
      let interfaceStamp;
      if (interfaceKey && !inventoryBusy) {
        assertConfigurationOpen();
        exec.signal?.throwIfAborted();
        interfaceStamp = await staticInterfaceStamp(source, scope);
        assertConfigurationOpen();
        exec.signal?.throwIfAborted();
        const previous = interfaceReceipts.get(interfaceKey);
        if (interfaceStamp && !inventoryBusy && previous?.stamp === interfaceStamp) {
          return withPreparedBindings({...structuredClone(previous.result), reusedInterfaceReceipt:true}, jobs, exec.signal, request);
        }
        interfaceReceipts.delete(interfaceKey);
      }
      let result = await perform(request, args, exec);
      if (request.install?.dryRun && result.status==='completed' && result.adapter?.status==='requires-configuration' && result.adapter.configurable) {
        let observed;
        try {
          const {ready,writable,fields}=await configuration.describe(request.install.entryId,result.data.plan);
          observed={ready,writable,fields};
        } catch {
          observed={status:'unavailable'};
        }
        assertConfigurationOpen();
        exec.signal?.throwIfAborted();
        const ready=observed.ready && observed.writable;
        const adapter=ready ? installationSupport(result.data.plan,{allowCredentialReferences:true}) : result.adapter;
        const next=ready ? 'Required fields are present. Collect the isolated preparation receipt before mounting or using the tool.'
          : observed.writable ? 'If proceeding with this Entry, start its preparation job to open the native configuration form for the missing fields.'
          : 'Native configuration status is unavailable. Check the returned fields and the credential provider before preparing this Entry.';
        result={...result,adapter,configuration:observed,next};
      }
      if (request.searchRecord) {
        assertConfigurationOpen();
        exec.signal?.throwIfAborted();
        const auditMarket = result.status === 'completed' && result.data?.entries?.length ? await loadDiscoveryMarket(market) : undefined;
        return withPreparedBindings(searchPages.start(result, owner, auditMarket), jobs, exec.signal);
      }
      const currentMarket = request.install?.dryRun || request.inspectEntry ? await loadDiscoveryMarket(market) : undefined;
      const view=discoveryView(result, request, {market:()=>currentMarket});
      if (interfaceStamp && !inventoryBusy && view.status === 'completed' && view.data?.protocol === 'dsh-med-directory-action-v1' &&
          view.data.next === null && (view.interfaceStatus === 'no-static-contract' || view.data.items?.some(item => item.kind === 'record')) &&
          interfaceStamp === await staticInterfaceStamp(source, scope)) {
        assertConfigurationOpen();
        exec.signal?.throwIfAborted();
        if (interfaceReceipts.size >= 32) interfaceReceipts.delete(interfaceReceipts.keys().next().value);
        interfaceReceipts.set(interfaceKey, {stamp:interfaceStamp,result:structuredClone(view)});
      }
      return withPreparedBindings(view, jobs, exec.signal, request);
    },
  };
}
