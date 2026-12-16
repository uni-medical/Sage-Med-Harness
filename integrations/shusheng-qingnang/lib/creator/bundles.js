import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { extname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { COMPATIBILITY_RANGE, COMPATIBILITY_TARGET, SOURCE_BASELINE } from './compatibility.js';
import { MAX_PORTABLE_FILES, resolveSkillImports } from './skill-imports.js';
import { resolveMcpImports, verifyMcpArtifacts, verifyMcpSourceTree, publicMcpName } from './mcp-imports.js';
import { resolveCliImports, verifyCliArtifacts } from './cli-imports.js';
import {connectConfiguredMcp} from './mcp-credentials-runtime.js';
import {deepResearchLoopbackUrl} from './deep-research-mcp.js';
import {connectSelectedMcp} from './mcp-selection-runtime.js';
import {createLazyMcpRuntime} from './mcp-lazy-runtime.js';
import { CONTEXT_MODULE } from './context-template.js';
import { TOOL_GUARD_MODULE } from './tool-guard-template.js';
import {normalizeComposition, normalizeRuntime, mapRows, flattenRows, createUsageBoundary} from './strategy.js';
import {applyRuntimePolicy} from './strategy-plugin.js';
import {normalizeExternalServices} from './external-services.js';

// Source baseline: installed alpha.2 dsh-web-app/presets/cordis.patch.yml.
// These are scoped contributions, not replacements for Host services.
const builtinTools = Object.freeze({
  files: '@deepseek-ai/dsh-tool-fs',
  'file-search': '@deepseek-ai/dsh-tool-fs-search',
  shell: process.platform === 'win32' ? '@deepseek-ai/dsh-tool-pwsh' : '@deepseek-ai/dsh-tool-bash',
  todo: '@deepseek-ai/dsh-tool-todo',
  web: '@deepseek-ai/dsh-tool-web',
  present: '@deepseek-ai/dsh-tool-present',
});
export const DEFAULT_BUILD_TOOLS = Object.freeze([builtinTools.files, builtinTools['file-search']]);
export const ALLOWED_NATIVE_PLUGINS = Object.freeze([
  '@deepseek-ai/dsh-agent-instructions', '@deepseek-ai/dsh-time-context',
  ...DEFAULT_BUILD_TOOLS,
  '@deepseek-ai/dsh-tool-bash', '@deepseek-ai/dsh-tool-pwsh',
  '@deepseek-ai/dsh-tool-web', '@deepseek-ai/dsh-tool-todo',
  '@deepseek-ai/dsh-tool-ask-user', '@deepseek-ai/dsh-tool-present',
  '@deepseek-ai/dsh-skill-filesystem', '@deepseek-ai/dsh-tool-skill',
]);
const extensions = new Set(['.js', '.mjs', '.json', '.md', '.yml', '.yaml', '.css', '.svg', '.html', '.txt', '.py', '.sh', '.toml', '.csv', '.ts']);
const skillAssetPath = /^creator-skills\/skill-[a-f0-9]{24}\//;
const reservedFiles = new Set(['package.json', 'cordis.patch.yml', 'creator-evidence.json', 'creator-runtime.mjs', 'creator-skills.mjs', 'creator-mcps.mjs', 'creator-mcp-credentials.mjs', 'creator-mcp-selection.mjs', 'creator-mcp-lazy.mjs', 'creator-context.mjs', 'creator-tool-guard.mjs', 'creator-agent-entry.mjs', 'creator-clis.mjs', 'creator-cli-runtime.mjs', 'creator-base-tools.mjs', 'creator-base-tools-runtime.mjs', 'creator-isolation.mjs']);
const forbiddenKeys = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_BYTES = 16 * 1024 * 1024;
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Saving a measured draft must reproduce its entire file inventory. Only
// known, bundled bytes can be restored. Never read code from a draft path.
async function lazyMcpSource(frozen) {
  const current='export '+createLazyMcpRuntime.toString()+'\n';
  if(!frozen || sha256(current)===frozen)return current;
  const legacy=await readFile(new URL('./frozen/creator-mcp-lazy.mjs',import.meta.url),'utf8');
  if(sha256(legacy)===frozen)return legacy;
  // Earlier 0.1.5 builds serialized all connect actions.
  const serial=legacy.replace(/,\n    \/\/ The pending promise.*?    async execute\(args,exec\)/s,',isConcurrencySafe:()=>false,\n    async execute(args,exec)');
  assert.equal(sha256(serial),frozen,'Frozen MCP runtime changed');
  return serial;
}
const json = value => JSON.stringify(value, null, 2) + '\n';

function plain(value, label, keys) {
  assert(value && typeof value === 'object' && !Array.isArray(value), `${label} must be an object`);
  assert([Object.prototype, null].includes(Object.getPrototypeOf(value)), `${label} must be a plain object`);
  if (keys) {
    const unsupported = Object.keys(value).filter(key => !keys.includes(key));
    if (unsupported.length) {
      const hint = label === 'spec' && unsupported.includes('sourceFiles')
        ? ' (pass sourceFiles at top level alongside spec, not inside spec)'
        : '';
      assert.fail(`${label} contains unsupported field(s): ${unsupported.join(', ')}${hint}`);
    }
  }
  return value;
}

function safeJson(value, label = 'JSON', depth = 0) {
  assert(depth <= 24, `${label} nesting exceeds 24`);
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') { assert(Number.isFinite(value), `${label} contains a non-finite number`); return; }
  assert(value && typeof value === 'object', `${label} must contain JSON values only`);
  assert(Object.keys(value).length <= 1000, `${label} has too many properties`);
  if (!Array.isArray(value)) plain(value, label);
  for (const [key, item] of Object.entries(value)) {
    assert(!forbiddenKeys.has(key), `${label} contains a forbidden prototype key`);
    safeJson(item, label, depth + 1);
  }
}

function identifier(value, label) {
  assert(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value), `${label} must be a single identifier`);
  return value;
}

function text(value, label, max) {
  assert(typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0'), `invalid ${label}`);
  return value;
}

function filePath(value, {skillAssets = false} = {}) {
  assert(typeof value === 'string' && value.length <= 240 && !value.includes('\\') && !isAbsolute(value), 'file path must be relative with forward slashes');
  const parts = value.split('/');
  for (const part of parts) {
    assert(part && part !== '.' && part !== '..' && !/[<>:"|?*\x00-\x1f]/.test(part) && !/[. ]$/.test(part), 'unsafe file path');
    assert(!/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part), 'reserved Windows file path');
    assert(!['node_modules', '.git'].includes(part.toLowerCase()), 'reserved file directory');
  }
  assert((skillAssets && skillAssetPath.test(value)) || extensions.has(extname(value).toLowerCase()), 'unsupported file extension');
  return value;
}

function omitSkillPackagePath(path) {
  return path.toLowerCase().split('/').some(part =>
    // Pack controls and ignored filesystem artifacts remain in the source receipt.
    /^(?:\.gitignore|\.npmignore|\.npmrc|\.ds_store|npm-debug\.log|\._.*|.*\.orig|\..*\.swp)$/.test(part) ||
    /^(?:\.netrc|\.pypirc|\.env(?:\..*)?)$/.test(part) && !/\.(?:example|sample|template)$/.test(part));
}

function packageName(value) {
  assert(typeof value === 'string' && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(value), 'invalid package name');
  assert(value.length <= 214 && !value.includes('..'), 'invalid package name');
  return value;
}

function customName(name, selfName) {
  packageName(name);
  assert(name !== selfName && !name.startsWith('@deepseek-ai/'), 'custom plugins cannot replace core or Creator plugins');
  // Names do not establish capabilities or authority. Cordis/Host policy owns
  // plugin activation; a strategy plugin may legitimately implement a driver.
}

/** Recognizable direct native declarations retain the generic composition
 * contract. They are not covered by the managed receipt's lazy lifecycle and
 * need a separate human-visible installation boundary. No config values leave
 * this projection; the digest binds approval to the exact declaration. */
export function unmanagedMcpDeclarations(spec) {
  const result=[]
  const append=(plugin,config,path,row={})=>{
    if(plugin!=='@deepseek-ai/dsh-mcp-client'&&!plugin.startsWith('@deepseek-ai/dsh-mcp-client/'))return
    result.push({path,plugin,configIdentity:sha256(JSON.stringify({plugin,config:config??null,enabled:row.enabled!==false})),activation:'native-eager',managed:false,
      ...(typeof row.id==='string'?{rowId:row.id}:{}),enabled:row.enabled!==false})
  }
  for(const [index,plugin] of (spec.tools??[]).entries())append(plugin,spec.toolConfigs?.[plugin],`spec.tools[${index}]`)
  const visit=(rows,path)=>{for(const [index,row] of (rows??[]).entries()){const location=`${path}[${index}]`;if(row.group===true)visit(row.config,location+'.config');else append(row.name,row.config,location,row)}}
  visit(spec.composition?.agent,'spec.composition.agent')
  visit(spec.composition?.host,'spec.composition.host')
  return result
}

function nativeToolName(value) {
  return typeof value === 'string' && Object.hasOwn(builtinTools, value) ? builtinTools[value] : value;
}

export function normalizeSpec(input, selfName = 'sagemed-harness') {
  plain(input, 'spec', ['name', 'instructions', 'tools', 'toolConfigs', 'entries', 'bindings', 'skills', 'mcps', 'clis', 'files', 'dependencies', 'customPlugins', 'artifactChecks', 'composition', 'runtime', 'externalServices']);
  safeJson(input, 'spec');
  assert(Buffer.byteLength(JSON.stringify(input)) <= MAX_BYTES, 'spec exceeds 16 MiB');
  const name = text(input.name, 'name', 160), instructions = text(input.instructions, 'instructions', 64000);
  const selectedTools = input.tools ?? DEFAULT_BUILD_TOOLS;
  assert(Array.isArray(selectedTools) && selectedTools.length <= 150, 'invalid tools');
  const tools = selectedTools.map(nativeToolName);
  assert(new Set(tools).size === tools.length && tools.every(tool => typeof tool === 'string' && /^@deepseek-ai\/dsh-[a-z0-9-]+(?:\/[a-z0-9_-]+)*$/.test(tool)), 'tools must name unique native DSH plugin modules; use composition for isolate groups and Host services');
  const toolConfigs = {};
  for (const [key, config] of Object.entries(plain(input.toolConfigs ?? {}, 'toolConfigs'))) {
    const name = nativeToolName(key);
    assert(tools.includes(name), 'toolConfigs must refer to a selected native plugin');
    assert(!Object.hasOwn(toolConfigs, name), 'toolConfigs must configure each native plugin once');
    plain(config, 'native tool config'); safeJson(config, 'native tool config');
    toolConfigs[name] = config;
  }
  for (const [name, field] of [['@deepseek-ai/dsh-tool-fs-search', 'sampleOverCapGlobResults'], ['@deepseek-ai/dsh-tool-todo', 'allowParallelInProgress']]) {
    if (toolConfigs[name]?.[field] !== undefined) assert(typeof toolConfigs[name][field] === 'boolean', `${name}.${field} must be boolean`);
  }
  const entries = input.entries ?? [];
  assert(Array.isArray(entries) && entries.length <= 100, 'invalid entries');
  entries.forEach(entry => plain(entry, 'catalog entry evidence'));
  const skills = input.skills ?? [];
  assert(Array.isArray(skills) && skills.length <= 10, 'Select at most 10 Skills');
  const skillEntries = new Set();
  for (const skill of skills) {
    plain(skill, 'Skill selection', ['entryId', 'operationId']);
    assert(typeof skill.entryId === 'string' && /^skill:[^\s]+$/.test(skill.entryId) && /^[a-f0-9]{64}$/.test(skill.operationId), 'Use skillBinding from med_cli install');
    assert(entries.some(e => (e.id ?? e.entryId) === skill.entryId), 'Skill selection requires a recorded Entry');
    assert(!skillEntries.has(skill.entryId), 'Duplicate Skill selection'); skillEntries.add(skill.entryId);
  }
  const mcps=input.mcps??[];
  assert(Array.isArray(mcps)&&mcps.length<=10,'Select at most 10 MCP tools');
  const mcpEntries=new Set();
  for(const mcp of mcps) {
    plain(mcp,'MCP selection',['entryId','operationId']);
    assert(typeof mcp.entryId==='string'&&/^mcp:[^\s]+$/.test(mcp.entryId)&&/^[a-f0-9]{64}$/.test(mcp.operationId),'Use mcpBinding from med_cli install');
    assert(entries.some(e=>(e.id??e.entryId)===mcp.entryId),'MCP selection requires a recorded Entry');
    assert(!mcpEntries.has(mcp.entryId),'Duplicate MCP selection');mcpEntries.add(mcp.entryId);
  }
  const files = input.files ?? {}, dependencies = input.dependencies ?? {}, plugins = input.customPlugins ?? [];
  plain(files, 'files'); plain(dependencies, 'dependencies');
  assert(Object.keys(files).length <= 100, 'too many source files');
  const seen = new Set();
  for (const [path, content] of Object.entries(files)) {
    filePath(path);
    const canonical = path.toLowerCase();
    const baseName = canonical.split('/').pop();
    assert(!reservedFiles.has(canonical) && !canonical.startsWith('creator-') && !baseName.startsWith('creator-'), 'source cannot override generated bundle files');
    assert(!canonical.startsWith('creator-skills/'), 'source cannot override installed Skill bytes');
    assert(!seen.has(canonical), 'duplicate case-insensitive file path'); seen.add(canonical);
    assert(typeof content === 'string' && !content.includes('\0') && Buffer.byteLength(content) <= 2 * 1024 * 1024, 'invalid source contents');
    if (['.js', '.mjs'].includes(extname(path))) assert(!/^(?:[A-Za-z]:[\\/]|\\\\|\/(?!\/)|file:\/\/)[^\r\n]*\.(?:mjs|js)$/.test(content.trim()), 'files values must contain source code; use sourceFiles to import an existing file');
  }
  for (const path of seen) for (const other of seen) assert(path === other || !other.startsWith(path + '/'), 'file/directory collision');
  assert(Object.keys(dependencies).length <= 50, 'too many dependencies');
  for (const [name, version] of Object.entries(dependencies)) {
    customName(name, selfName);
    assert(typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(version), 'dependencies require exact semantic versions');
  }
  assert(Array.isArray(plugins) && plugins.length <= 30, 'invalid customPlugins');
  const pluginKeys = new Set();
  for (const plugin of plugins) {
    plain(plugin, 'custom plugin', ['name', 'config', 'phase']);
    assert(['agent', 'host'].includes(plugin.phase), 'custom plugin phase must be agent or host');
    if (plugin.name === '$bundle') assert(files['index.js'] !== undefined || files['index.mjs'] !== undefined, '$bundle requires index.js or index.mjs');
    else { customName(plugin.name, selfName); assert(Object.hasOwn(dependencies, plugin.name), 'custom plugin must be pinned in dependencies'); }
    if (plugin.config !== undefined) { plain(plugin.config, 'custom config'); safeJson(plugin.config, 'custom config'); }
    const key = plugin.phase + ':' + plugin.name;
    assert(!pluginKeys.has(key), 'duplicate custom plugin'); pluginKeys.add(key);
  }
  const composition = input.composition === undefined ? undefined : normalizeComposition(input.composition, safeJson, dependencies, files, selfName);
  const runtime = input.runtime === undefined ? undefined : normalizeRuntime(input.runtime);
  const externalServices = input.externalServices === undefined ? undefined : normalizeExternalServices(input.externalServices);
  if (externalServices && tools.includes('@deepseek-ai/dsh-tool-web')) {
    const reservedWebTools = new Set(['web_search', 'web_fetch', 'med_http_query']);
    for (const binding of externalServices) {
      assert(binding.tools.every(toolName => !reservedWebTools.has(toolName)), 'External service tool conflicts with built-in native-web tools (web_search, web_fetch, med_http_query)');
    }
  }
  if (files['client.js'] !== undefined) {
    assert(files['index.js'] !== undefined || files['index.mjs'] !== undefined, 'client.js requires a Host index module');
    assert(plugins.some(p => p.name === '$bundle' && p.phase === 'host') || flattenRows(composition?.host).some(p => p.name === '$bundle'), 'client.js requires an explicit $bundle Host plugin');
  }
  const bindings = input.bindings ?? [];
  assert(Array.isArray(bindings) && bindings.length <= 100, 'invalid bindings');
  const boundEntries = new Set();
  for (const binding of bindings) {
    plain(binding, 'binding', ['entryId', 'plugin', 'tools', 'purpose']);
    text(binding.entryId, 'binding Entry id', 1200);
    assert(entries.some(e => (e.id ?? e.entryId) === binding.entryId), 'binding must refer to a recorded Entry');
    assert(!boundEntries.has(binding.entryId), 'duplicate Entry binding'); boundEntries.add(binding.entryId);
    assert(tools.includes(binding.plugin) || plugins.some(p => p.name === binding.plugin && p.phase === 'agent') || flattenRows(composition?.agent).some(p => p.name === binding.plugin), 'binding plugin must be in the Agent composition');
    assert(Array.isArray(binding.tools) && binding.tools.length > 0 && binding.tools.length <= 50 && new Set(binding.tools).size === binding.tools.length, 'binding requires unique visible tool names');
    binding.tools.forEach(name => text(name, 'binding tool name', 200));
    text(binding.purpose, 'binding purpose', 2000);
  }
  if (input.artifactChecks !== undefined) {
    assert(Array.isArray(input.artifactChecks) && input.artifactChecks.length <= 20, 'At most 20 artifact checkers');
    const names = new Set();
    for (const check of input.artifactChecks) {
      plain(check, 'artifact checker', ['tool', 'pathField', 'inputField', 'passField', 'requiredCriteria']);
      assert(Object.hasOwn(check, 'pathField') !== Object.hasOwn(check, 'inputField'), 'Declare exactly one artifact checker pathField or legacy inputField');
      if (check.requiredCriteria !== undefined) {
        assert(Array.isArray(check.requiredCriteria) && check.requiredCriteria.length > 0 && check.requiredCriteria.length <= 50 && new Set(check.requiredCriteria).size === check.requiredCriteria.length, 'requiredCriteria must contain unique criterion ids');
        check.requiredCriteria.forEach(id => assert(typeof id === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]{0,99}$/.test(id), 'Invalid criterion id'));
      }
      for (const key of ['tool', Object.hasOwn(check, 'pathField') ? 'pathField' : 'inputField', 'passField']) assert(typeof check[key] === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]{0,199}$/.test(check[key]) && !forbiddenKeys.has(check[key]), 'Invalid artifact checker field');
      if (check.pathField) assert(check.passField !== 'artifactSha256', 'The checker pass field cannot also hold the file hash');
      assert(!names.has(check.tool), 'Duplicate artifact checker'); names.add(check.tool);
    }
  }
  // Preserve legacy specs/digests when the new optional field is absent.
  if(input.clis!==undefined){
    assert(Array.isArray(input.clis)&&input.clis.length<=20,'Expected at most 20 prepared CLI bindings')
    const selected=new Set()
    for(const cli of input.clis){
      plain(cli,'CLI selection',['entryId','operationId'])
      assert(typeof cli.entryId==='string'&&/^cli:[^\s]+$/.test(cli.entryId)&&/^[a-f0-9]{64}$/.test(cli.operationId),'Use cliBinding from med_cli install')
      assert(!selected.has(cli.entryId),'Duplicate CLI binding');selected.add(cli.entryId)
    }
  }
  return structuredClone({name, instructions, tools, ...(input.toolConfigs ? {toolConfigs} : {}), entries, ...(input.bindings ? {bindings} : {}), ...(input.skills ? {skills} : {}), ...(input.mcps ? {mcps} : {}), ...(input.clis ? {clis:input.clis} : {}), ...(input.artifactChecks ? {artifactChecks: input.artifactChecks} : {}), files, dependencies, customPlugins: plugins, ...(composition ? {composition} : {}), ...(runtime ? {runtime} : {}), ...(externalServices!==undefined ? {externalServices} : {})});
}

function contained(root, path) {
  const rel = relative(root, path);
  assert(rel && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel), 'bundle path escapes root');
}

// Check every ancestor, including root: an apparently local path can itself be
// reached through a junction. This is a filesystem check, not an execution sandbox.
async function safeDirectory(path, create = false) {
  const absolute = resolve(path), anchor = parse(absolute).root;
  let current = anchor;
  for (const part of absolute.slice(anchor.length).split(sep).filter(Boolean)) {
    current = join(current, part);
    let info = await lstat(current).catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!info && create) {
      await mkdir(current).catch(error => { if (error.code !== 'EEXIST') throw error; });
      info = await lstat(current);
    }
    assert(info && info.isDirectory() && !info.isSymbolicLink(), 'bundle directories must exist and cannot be symlinks or junctions');
  }
}

async function inventory(directory) {
  await safeDirectory(directory);
  const files = []; let bytes = 0;
  async function visit(folder, prefix = '') {
    for (const entry of (await readdir(folder, {withFileTypes: true})).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = prefix + entry.name, path = join(folder, entry.name), info = await lstat(path);
      assert(!info.isSymbolicLink(), 'bundle cannot contain symlinks or junctions');
      if (info.isDirectory()) { assert(name.split('/').length <= 12, 'bundle directory nesting exceeds 12'); await visit(path, name + '/'); continue; }
      assert(info.isFile() && info.nlink === 1, 'bundle contains a non-regular or hard-linked file');
      filePath(name, {skillAssets: true}); assert(files.length < MAX_PORTABLE_FILES + 25 && info.size <= MAX_BYTES, 'bundle contains too many or oversized files');
      const data = await readFile(path); bytes += data.length;
      assert(bytes <= MAX_BYTES, 'bundle exceeds 16 MiB');
      files.push({path: name, size: data.length, sha256: sha256(data)});
    }
  }
  await visit(directory);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

/** Write an uninstalled alpha.2 bundle. Custom source is never imported or executed.
 * Config checks cannot prove arbitrary source code respects Host permissions.
 * Installation and execution require the caller's normal approval/runtime path.
 */
export async function createBundle(root, {experimentId, versionId, spec: input, selfName = 'sagemed-harness', parseYaml, resolveMcpAudit, allowResume = false, preview = false, frozenBundle} = {}) {
  identifier(experimentId, 'experimentId'); identifier(versionId, 'versionId');
  text(root, 'root', 4000);
  if (selfName !== undefined) packageName(selfName);
  const spec = normalizeSpec(input, selfName);
  const identity = sha256(JSON.stringify([experimentId, versionId]));
  const name = '@local/qn-med-' + identity.slice(0, 32);
  const presetId = `qn-med:${experimentId}:${versionId}`;
  const sources = Object.fromEntries(Object.entries(spec.files).map(([path, content]) => [path,
    ['.js', '.mjs', '.json'].includes(extname(path)) ? content.replace(/(['"])\$bundle\1/g, JSON.stringify(name)) : content]));
  const hasAgentBundlePlugin = spec.customPlugins.some(p => p.name === '$bundle' && p.phase === 'agent') || flattenRows(spec.composition?.agent).some(p => p.name === '$bundle' || p.name.startsWith('$bundle/'));
  const enableBaseCalc = spec.tools.length > 0;
  const enableBaseCalcFiles = spec.tools.includes('@deepseek-ai/dsh-tool-fs');
  const enableBaseHttp = spec.tools.includes('@deepseek-ai/dsh-tool-web');
  const hasBaseTools = enableBaseCalc || enableBaseHttp;
  if (hasAgentBundlePlugin || hasBaseTools) {
    sources['creator-context.mjs'] = CONTEXT_MODULE;
  }
  if (hasAgentBundlePlugin) {
    sources['creator-tool-guard.mjs'] = TOOL_GUARD_MODULE;
  }
  sources['creator-isolation.mjs'] = `export const name = 'qn-med-prompt-isolation';
export const inject = { systemPrompt: { required: false } };
export function apply(ctx) {
  const sp = typeof ctx?.get === 'function' ? ctx.get('systemPrompt') : ctx?.systemPrompt;
  if (!sp) return () => {};
  const offs = [];
  const orderOf = (fn, key, fb) => { try { return typeof sp[fn] === 'function' ? sp[fn](key) : fb; } catch { return fb; } };
  for (const [k, sKey, cKey, sFb, cFb] of [
    ['harness:source', 'HARNESS_SOURCE', 'HARNESS_SOURCE', 10000, 200],
    ['app:web-surface', 'WEB_SURFACE', 'WEB_SURFACE', 10100, 210],
  ]) {
    if (typeof sp.section === 'function') offs.push(sp.section({ name: k, order: orderOf('getSectionOrder', sKey, sFb), interpolate: false, text: '' }));
    if (typeof sp.context === 'function') offs.push(sp.context({ name: k, order: orderOf('getContextOrder', cKey, cFb), interpolate: false, text: '' }));
  }
  return () => { for (const off of offs.reverse()) { try { off?.(); } catch {} } };
}
`;
  if (hasBaseTools) {
    sources['creator-base-tools-runtime.mjs'] = await readFile(new URL('./base-tools-runtime.js', import.meta.url), 'utf8');
    sources['creator-base-tools.mjs'] = `import {taskContext} from './creator-context.mjs';
import {registerBaseTools} from './creator-base-tools-runtime.mjs';
export const name = 'qn-med-base-tools';
export const inject = ['tools', 'fs', 'workingDirectory'];
export function apply(ctx, config) { return registerBaseTools(ctx, config, {taskContext}); }
`;
  }
  const guardedExports = {};
  const guardedSubpaths = new Map();
  const makeAgentGuardWrapper = (targetRelPath, wrapperFile, exportSubpath, label) => {
    sources[wrapperFile] = `import * as rawModule from '${targetRelPath}';\nimport {createGuardedPlugin} from './creator-tool-guard.mjs';\nconst guarded = createGuardedPlugin(rawModule, ${JSON.stringify(label)});\nexport const name = guarded.name;\nexport const inject = guarded.inject;\nexport const Config = guarded.Config;\nexport const apply = guarded.apply;\nexport default guarded;\n`;
    guardedExports[exportSubpath] = './' + wrapperFile;
  };
  if (spec.customPlugins.some(p => p.name === '$bundle' && p.phase === 'agent') || flattenRows(spec.composition?.agent).some(p => p.name === '$bundle')) {
    const rootTarget = sources['index.js'] !== undefined ? './index.js' : './index.mjs';
    makeAgentGuardWrapper(rootTarget, 'creator-agent-entry.mjs', './creator-agent-entry', `${name}:agent-root`);
  }
  let guardSubIndex = 0;
  for (const row of flattenRows(spec.composition?.agent)) {
    if (!row.name.startsWith('$bundle/')) continue;
    const subpath = row.name.slice(8);
    if (guardedSubpaths.has(subpath)) continue;
    const targetRel = './' + subpath + (sources[subpath + '.mjs'] !== undefined ? '.mjs' : '.js');
    const wrapperFile = `creator-agent-sub-${++guardSubIndex}.mjs`;
    const exportSubpath = `./creator-agent-sub-${guardSubIndex}`;
    makeAgentGuardWrapper(targetRel, wrapperFile, exportSubpath, `${name}:${subpath}`);
    guardedSubpaths.set(subpath, exportSubpath.slice(1));
  }
  const mapAgentCompositionRows = list => (list ?? []).map(row => ({
    ...row,
    name: row.name === '$bundle'
      ? `${name}/creator-agent-entry`
      : row.name.startsWith('$bundle/')
        ? name + (guardedSubpaths.get(row.name.slice(8)) ?? '/' + row.name.slice(8))
        : row.name,
    ...(row.group === true ? {config: mapAgentCompositionRows(row.config)} : {}),
  }));
  if (spec.runtime) sources['creator-runtime.mjs'] = `export const name='dsh-med-runtime-policy';\nexport const inject=['agents','agentPresets'];\n${createUsageBoundary.toString()}\nexport const apply=${applyRuntimePolicy.toString()};\n`;
  const skillImports = await resolveSkillImports(root, spec.skills);
  const cliImports = await resolveCliImports(root, spec.clis);
  for (const skill of skillImports) for (const [path, content] of Object.entries(skill.contents)) {
    const target = filePath('creator-skills/' + skill.installationId + '/' + path, {skillAssets: true});
    if (omitSkillPackagePath(path)) continue;
    assert(!Object.hasOwn(sources, target) || content.equals(sources[target]), 'Conflicting files for the same Skill installation');
    sources[target] = content; // Preserve upstream bytes, including literal "$bundle" in examples.
  }
  if (skillImports.length) sources['creator-skills.mjs'] = `import { apply as applyFilesystem } from '@deepseek-ai/dsh-skill-filesystem';\nimport { fileURLToPath } from 'node:url';\nexport const name = 'qn-med-bundled-skills';\nexport const inject = ['skills'];\nexport function apply(ctx) { return applyFilesystem(ctx, { providerName: '${identity}', includeDefaultRoots: false, customSkillDirs: [fileURLToPath(new URL('./creator-skills/', import.meta.url))], watch: false }); }\n`;
  const rawMcpImports = await resolveMcpImports(root, spec.mcps, parseYaml);
  const mcpImports = [];
  for (const [i, receipt] of rawMcpImports.entries()) {
    const serverName = 'qn-' + identity.slice(0, 12) + '-' + i;
    const { catalogReviewed, ...restReceipt } = receipt;
    let catalogAudit;
    if (typeof resolveMcpAudit === 'function') {
      try {
        const audit = await resolveMcpAudit(receipt.entryId);
        if (audit && audit.verified === true && ['green', 'amber', 'red'].includes(audit.risk)) {
          catalogAudit = { risk: audit.risk, verified: true, catalogReviewed: Boolean(catalogReviewed), revision: audit.revision ?? null };
        }
      } catch { /* fail-closed: omit catalogAudit */ }
    }
    mcpImports.push({
      ...restReceipt,
      ...(catalogAudit ? { catalogAudit } : {}),
      config: { ...restReceipt.config, serverName, failOnStartupError: true },
      publicTools: restReceipt.tools.map(t => publicMcpName(serverName, t)),
      activation: 'lazy-native-discovery',
      connectionTool: 'medical_mcp_connect',
      schemaStatus: 'requires-runtime-discovery',
    });
  }
  const unmanagedMcps=unmanagedMcpDeclarations(spec);
  const activationEvidence=mcpImports.length||unmanagedMcps.length?{
    unmanagedMcpDeclarations:unmanagedMcps,
    activationBoundary:{managedMcp:'lazy-native-discovery',unmanagedMcp:'native-eager',hostWideLazy:false,
      coverage:'Managed spec.mcps and recognizable direct native MCP client declarations only. Arbitrary custom plugins, external managers and existing Host configuration retain their own lifecycle.'},
  }:{};
  const hasMcpCredentials=mcpImports.some(r=>r.credentials);
  const hasMcpSource=mcpImports.some(r=>r.sourceTree);
  const connectClient=`connectSelectedMcp(child,config,allowed,${hasMcpCredentials?'(scoped, resolved) => connectConfiguredMcp(scoped,resolved,credentials,connect,lifecycle)':'connect'},{pythonNoProxy})`;
  if(hasMcpCredentials) {
    const endpointParser=mcpImports.some(r=>r.credentials?.endpointField)?deepResearchLoopbackUrl.toString()+'\n':'';
    sources['creator-mcp-credentials.mjs']=endpointParser+'export '+connectConfiguredMcp.toString()+'\n';
  }
  if(mcpImports.length) sources['creator-mcp-selection.mjs']='export '+connectSelectedMcp.toString()+'\n';
  if(mcpImports.length) {
    const path='creator-mcp-lazy.mjs';
    const frozen=frozenBundle?.files?.find(file=>file.path===path)?.sha256;
    sources[path]=await lazyMcpSource(frozen);
  }
  if(mcpImports.length) sources['creator-mcps.mjs']=`import { apply as applyMcp, Config as mcpConfig } from '@deepseek-ai/dsh-mcp-client';
import {connectSelectedMcp} from './creator-mcp-selection.mjs';
import {createLazyMcpRuntime} from './creator-mcp-lazy.mjs';
${hasMcpCredentials?"import {connectConfiguredMcp} from './creator-mcp-credentials.mjs';":''}
${hasMcpSource?verifyMcpSourceTree.toString()+'\n':''}export const name='qn-med-prepared-mcps';
export const inject=['tools'];
const clients=${json(mcpImports.map(r=>({entryId:r.entryId,operationId:r.operationId,config:r.config,allowed:r.publicTools,...(r.credentials?{credentials:r.credentials}:{}),...(r.pythonNoProxy?{pythonNoProxy:true}:{}),...(r.sourceTree?{sourceTree:r.sourceTree}:{})})))};
const connect=(ctx,config)=>applyMcp(ctx,mcpConfig(config));
export async function apply(ctx) {
 const runtime=createLazyMcpRuntime(ctx,clients,{
  beforeConnect:(exec,component)=>{
   const policy=ctx.get('medicalMcpPolicy');
   if(typeof policy?.beforeConnect!=='function')return false;
   return policy.beforeConnect(exec,component);
  },
  onConfigurationRequired:(exec,component,result)=>{
   const policy=ctx.get('medicalMcpPolicy');
   if(typeof policy?.configurationRequired!=='function')throw new Error('Native component configuration is unavailable');
   return policy.configurationRequired(exec,component,result);
  },
  connect:${hasMcpSource?`async (child,{config,allowed,credentials,pythonNoProxy,sourceTree},lifecycle)=>{
   if(sourceTree)await verifyMcpSourceTree(sourceTree,lifecycle.signal);
   lifecycle.signal.throwIfAborted();
   return ${connectClient};
  }`:`(child,{config,allowed,credentials,pythonNoProxy},lifecycle)=>${connectClient}`},
 });
 return ()=>runtime.dispose();
}
`;

  if (cliImports.length) {
    sources['creator-cli-runtime.mjs'] = await readFile(new URL('./cli-runtime.js', import.meta.url), 'utf8');
    sources['creator-clis.mjs'] = `import {registerBoundClis} from './creator-cli-runtime.mjs';
export const name='qn-med-bound-clis';
export const inject=['tools','workingDirectory','fs','sandboxPolicy','sandbox','subprocess'];
const bindings=${json(cliImports.map(({entryId,commandName,publicTool,invocation,artifacts,runtimeExecutable})=>({entryId,commandName,publicTool,invocation,artifacts,runtimeExecutable})))};
export function apply(ctx) { return registerBoundClis(ctx, bindings); }
`;
  }

  assert(Object.keys(sources).length <= MAX_PORTABLE_FILES + 25, 'Combined sources and Skills exceed bundle file limit');
  if (sources['client.js'] !== undefined) {
    const client = sources['client.js'];
    assert(/(?:window\.)?__ModuleLoader__\.load\s*\(/.test(client) && /factory\s*(?:\(|:)/.test(client), 'client.js must use the native lazy ModuleLoader factory contract');
    assert(new RegExp('\\bid\\s*:\\s*[\"\x27]' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\"\x27]').test(client), 'client module id must equal the bundle package name (use "$bundle")');
  }
  const skillNameOf = s => (/^---\r?\n[\s\S]*?^name:\s*['"]?([^\r\n'"]+)['"]?\s*$/m.exec(s.contents?.['SKILL.md'] ?? '')?.[1]?.trim()) || s.entryId;
  const webFallbackPhrase = enableBaseHttp
    ? '再切换使用内置 med_http_query（支持公开 REST/GraphQL GET/POST）或 web_fetch 查询上游官方公开接口补齐'
    : '应立即切换使用当前预设已挂载的其他工具，或如实说明缺失字段并停止空转';
  const ecoExecRule = (skillImports.length || mcpImports.length || cliImports.length)
    ? `\n\n按任务需要复用已绑定的 Skill、MCP 和 CLI。优先沿用已核实的结果，只补尚缺的部分。工具失败或字段缺失时，先检查参数、分页、返回内容和服务状态。只有新证据表明修正输入、继续翻页或恢复服务能补齐缺口时，才继续沿用该路径。相同失败反复出现时，改用已授权的其他适用组件。仍无法满足时，${webFallbackPhrase}，如实说明未核实的部分。`
    : '';
  const baseToolsGuidance = hasBaseTools
    ? '\n\n内置进程内基础底座（无需 medical_mcp_connect，直接可用）：\n' +
      (enableBaseCalc ? `- med_calc：进程内隔离 V8 确定性科学计算器（零 Shell 子进程开销）${enableBaseCalcFiles ? '，可通过 files/fileSpecs 预加载工作区 JSON/CSV/TSV/文本文件' : ''}并执行任意数学、统计、荟萃分析、回归、序列解析或矩阵计算；所有需要数值推导、统计检验或序列扫描的步骤直接用 med_calc 计算，不要心算也不要通过外部网页调在线计算器（注意：data、files、rawFiles、stats、console 为预注入参数名，脚本内切勿用 const/let 重复声明同名变量）。\n` : '') +
      (enableBaseHttp ? '- med_http_query：进程内公开科学 API 只读请求器（支持 GET 与 POST JSON/GraphQL/bodyText），专用于结构化 JSON/GraphQL 或精简 REST 官方接口；当已绑定 MCP 缺字段/失败或需向官方 GraphQL/REST 端点发 POST 查询时直接使用。阅读 PubMed Central (PMC) 或期刊 HTML 全文请优先用 web_fetch（切勿用 med_http_query 拉取几十 KB 以上的原始全文 XML 占满上下文）。\n' : '') +
      '- 交付与预算纪律：若任务要求写出结构化结果文件（如 result.json），获得核心验证结果后立即 write 落盘，随后仅用 2-4 行简短收尾；同一检索词或同一通道连续 2 次无进展必须立即换路，避免耗尽时间预算。'
    : '';
  const skillGuidance = skillImports.length ? '\n\n已打包的生态 Skill（执行相关领域步骤前优先通过 skill 工具按名称加载对应指导）：\n' +
    skillImports.map(s => `${s.entryId} → skill name: "${skillNameOf(s)}"`).join('\n') : '';
  const mcpFallbackTarget = enableBaseHttp ? '内置 med_http_query / 其他已挂载工具或原生 web' : '其他已挂载工具';
  const mcpGuidance=mcpImports.length?'\n\n按需连接的 MCP 组件（加载不会连接或读取 API 配置；准备完成不代表已激活或医学验证）：\n'+mcpImports.map(r=>r.entryId+' → '+r.publicTools.join(', ')).join('\n')+'\n执行相关检索或分析时，优先调用 medical_mcp_connect({action:"connect",entryId})，ready 后在下一步优先使用 availableTools 的真实工具；requires-configuration 时提示用户在插件安全表单补齐，不能让用户把密钥粘贴进对话。已连接后修改 API 配置，显式调用 action:"reconnect" 关闭旧连接并重新读取，不能自动重放先前业务调用。若某 entryId 的 connect 返回 failed（非 requires-configuration），或已连接工具返回缺少所需字段，同一任务内严禁对该失败/缺字段路径反复重试空转耗时，优先使用其他适用且已获授权的已装配组件，无匹配或仍缺字段再切换至'+mcpFallbackTarget+'，并在预算内及时落盘最终交付产物；组件失败保留原因，不要自行造等价工具冒充已挂载。':'';
  const cliGuidance = cliImports.length ? '\n\n当前智能体已绑定 CLI（相关步骤优先直接调用对应工具，argv 是参数数组，每个参数占一个元素）：\n' +
    cliImports.map(row => row.entryId + ' → ' + row.publicTool).join('\n') : '';
  const flattenedAgentRows = flattenRows(spec.composition?.agent);
  const hasExplicitTimeContext = spec.tools.includes('@deepseek-ai/dsh-time-context') || flattenedAgentRows.some(p => p.name === '@deepseek-ai/dsh-time-context');
  const hasExplicitPresent = spec.tools.includes('@deepseek-ai/dsh-tool-present') || flattenedAgentRows.some(p => p.name === '@deepseek-ai/dsh-tool-present');
  const hasExplicitCompaction = flattenedAgentRows.some(p => p.name === '@deepseek-ai/dsh-compaction-basic');
  const personaPrefix = guidance => spec.instructions + guidance + baseToolsGuidance + skillGuidance + mcpGuidance + cliGuidance + (spec.entries.length ? '\n\n目录引用仅为来源证据，不代表组件已经安装或工具已可用；请以当前实际工具列表和执行结果为准。' : '');
  const plugins = [{id: 'persona', name: '@deepseek-ai/dsh-persona', config: {prefix: personaPrefix(ecoExecRule)}},
    ...(!hasExplicitTimeContext ? [{id: 'time-context', name: '@deepseek-ai/dsh-time-context'}] : []),
    ...spec.tools.map((name, index) => {
      const defaults = name === '@deepseek-ai/dsh-tool-fs-search' ? {sampleOverCapGlobResults: false}
        : name === '@deepseek-ai/dsh-tool-todo' ? {allowParallelInProgress: false}
        : name === '@deepseek-ai/dsh-tool-web' ? {fetch: true, searchTimeoutMs: 60000} : {};
      const config = {...defaults, ...spec.toolConfigs?.[name]};
      return {id: `tool-${index + 1}`, name, ...(Object.keys(config).length ? {config} : {})};
    }),
    ...(spec.tools.includes('@deepseek-ai/dsh-tool-fs') && !hasExplicitPresent ? [{id: 'tool-present', name: '@deepseek-ai/dsh-tool-present'}] : []),
    ...(!hasExplicitCompaction ? [{
      id: 'qn-med-compaction',
      name: 'cordis:group',
      group: true,
      isolate: { compaction: true, toolResultPruner: true },
      config: [
        { id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic' },
        { id: 'command-compact', name: '@deepseek-ai/dsh-command-compact' },
        { id: 'tool-result-pruner', name: '@deepseek-ai/dsh-compaction-tool-result-pruner', config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024 } },
      ],
    }] : []),
    { id: 'qn-med-isolation', name: `${name}/creator-isolation` }];
  if (hasBaseTools) {
    plugins.push({id: 'qn-med-base-tools', name: name + '/creator-base-tools', config: {enableCalc: enableBaseCalc, enableCalcFiles: enableBaseCalcFiles, enableHttp: enableBaseHttp}});
  }
  if (skillImports.length) {
    plugins.push({id: 'qn-med-skill-files', name: name + '/creator-skills'});
    if (!spec.tools.includes('@deepseek-ai/dsh-tool-skill')) plugins.push({id: 'qn-med-skill-tool', name: '@deepseek-ai/dsh-tool-skill'});
  }
  if(mcpImports.length)plugins.push({id:'qn-med-prepared-mcps',name:name+'/creator-mcps'});
  if (cliImports.length) plugins.push({id: 'qn-med-bound-clis', name: name + '/creator-clis'});
  if (spec.runtime) plugins.push({id:'runtime-policy',name:name+'/creator-runtime',config:{presetId,runtime:spec.runtime}});
  plugins.push(...mapAgentCompositionRows(spec.composition?.agent));
  const host = mapRows(spec.composition?.host, name);
  for (const [index, plugin] of spec.customPlugins.entries()) {
    const resolvedPluginName = plugin.name === '$bundle'
      ? (plugin.phase === 'agent' ? `${name}/creator-agent-entry` : name)
      : plugin.name;
    const row = {id: `qn-med-${identity.slice(0, 16)}-${plugin.phase}-${index + 1}`, name: resolvedPluginName,
      ...(plugin.config === undefined ? {} : {config: plugin.config})};
    (plugin.phase === 'host' ? host : plugins).push(row);
  }
  const preset = {id: 'preset-qn-med-' + identity.slice(0, 32), name: '@deepseek-ai/dsh-agent-preset', config: {id: presetId, name: spec.name, plugins}};
  const patch = [{insert: [...host, preset]}];
  // Old drafts are content-addressed. Only restore their original guidance
  // for an exact patch match. Callers also compare the complete bundle.
  const frozenPatch = frozenBundle?.files?.find(file => file.path === 'cordis.patch.yml')?.sha256;
  if (ecoExecRule && frozenPatch && sha256(json(patch)) !== frozenPatch) {
    const legacy = `\n\n生态组件优先与透明降级规则：当前智能体已装配 ready 生态组件。执行任务时优先加载下方已打包的领域 Skill 并优先连接/调用已绑定的生态 MCP 与 CLI 工具获取权威数据和规范流程；但若某已绑定 MCP 返回错误、超时，或返回结构缺少题目所需的具体字段（例如仅返回分页子集而缺总数 count），同一组件同一缺口最多尝试 1 次。先检查其他已绑定、已获授权且能补齐该缺口的生态组件，有匹配时优先尝试，不要盲连无关组件。仍无法满足时，${webFallbackPhrase}，绝不凭记忆猜测。`;
    plugins[0].config.prefix = personaPrefix(legacy);
    if (sha256(json(patch)) !== frozenPatch) plugins[0].config.prefix = personaPrefix(ecoExecRule);
  }
  const exports = {...guardedExports, './creator-isolation': './creator-isolation.mjs'};
  if (sources['index.js'] !== undefined || sources['index.mjs'] !== undefined) exports['.'] = sources['index.js'] !== undefined ? './index.js' : './index.mjs';
  if (sources['client.js'] !== undefined) exports['./client'] = './client.js';
  if (hasBaseTools) exports['./creator-base-tools'] = './creator-base-tools.mjs';
  if (skillImports.length) exports['./creator-skills'] = './creator-skills.mjs';
  if (cliImports.length) exports['./creator-clis']='./creator-clis.mjs';
  if(mcpImports.length)exports['./creator-mcps']='./creator-mcps.mjs';
  if (spec.runtime) exports['./creator-runtime']='./creator-runtime.mjs';
  for (const row of [...flattenRows(spec.composition?.agent), ...flattenRows(spec.composition?.host)]) {
    if (!row.name.startsWith('$bundle/')) continue;
    const subpath = row.name.slice(8);
    exports['./' + subpath] = './' + subpath + (sources[subpath + '.mjs'] !== undefined ? '.mjs' : '.js');
  }
  const manifest = {name, version: '1.0.0', private: true, type: 'module', engines: {dsh: COMPATIBILITY_RANGE},
    ...(Object.keys(exports).length ? {exports} : {}),
    files: [...Object.keys(sources).filter(path => !skillAssetPath.test(path)),
      ...(skillImports.length ? ['creator-skills'] : []), 'cordis.patch.yml', 'creator-evidence.json'].sort(),
    ...(Object.keys(spec.dependencies).length ? {dependencies: spec.dependencies} : {}),
    ...(skillImports.length||mcpImports.length||cliImports.length ? {peerDependencies: {...(skillImports.length?{'@deepseek-ai/dsh-skill-filesystem':COMPATIBILITY_RANGE}:{}),...(mcpImports.length?{'@deepseek-ai/dsh-mcp-client':COMPATIBILITY_RANGE}:{}),...(cliImports.length?{'@deepseek-ai/dsh-subprocess':COMPATIBILITY_RANGE}:{})}} : {}),
    dsh: {bundle: {patch: './cordis.patch.yml'}, ...(sources['client.js'] !== undefined ? {client: {platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-conversation']}} : {})}};
  const contents = {...sources, 'package.json': json(manifest), 'cordis.patch.yml': json(patch), 'creator-evidence.json': json({schemaVersion: 1, sourceBaseline: SOURCE_BASELINE, compatibilityTarget: COMPATIBILITY_TARGET, actualHostRuntimeVersion: null, experimentId, versionId, presetId, specDigest: sha256(JSON.stringify(spec)), entries: spec.entries, entriesRole: 'source-evidence-only', ...(skillImports.length ? {skills: skillImports.map(({contents, ...receipt}) => ({...receipt, status: 'packaged-native-skill', dependenciesVerified: false, runtimeVerified: false}))} : {}), ...(mcpImports.length?{mcps:mcpImports}:{}),...(cliImports.length?{clis:cliImports}:{}),...activationEvidence, executable: false, runtimeVerified: false})};
  assert(Object.values(contents).reduce((sum, content) => sum + Buffer.byteLength(content), 0) <= MAX_BYTES, 'generated bundle exceeds 16 MiB');
  // Preview uses exactly the same compiler and byte inventory as an eventual
  // user-approved save. It creates neither a package directory nor a Profile patch.
  const plannedFiles = () => Object.entries(contents)
    .map(([filePath, content]) => ({path: filePath.split('\\').join('/'), size: Buffer.byteLength(content), sha256: sha256(content)}))
    .sort((a, b) => a.path.localeCompare(b.path));
  if (preview) {
    const files = plannedFiles();
    const skills = skillImports.map(skill => ({
      entryId: skill.entryId, installationId: skill.installationId, name: skillNameOf(skill),
      provider: identity, manifestSha256: sha256(skill.contents['SKILL.md']),
    }));
    return {bundle: {packageName: name, presetId, files, digest: sha256(JSON.stringify(files)), spec}, plugins,
      ...(skills.length ? {skills} : {}), ...(mcpImports.length ? {mcps:mcpImports} : {}), ...(cliImports.length ? {clis:cliImports} : {})};
  }
  const absoluteRoot = resolve(root), directory = join(absoluteRoot, 'bundles', experimentId, versionId);
  contained(absoluteRoot, directory);
  await safeDirectory(join(absoluteRoot, 'bundles', experimentId), true);
  let reusedExisting = false;
  try {
    await mkdir(directory); // Exclusive candidate directory: never overwrite a prior version.
  } catch (error) {
    if (!allowResume || error?.code !== 'EEXIST') throw error;
    const info = await lstat(directory);
    assert(info.isDirectory() && !info.isSymbolicLink(), 'Existing bundle path is not a safe directory');
    const expectedFiles = plannedFiles();
    let actualFiles = null;
    try { actualFiles = await inventory(directory); } catch {}
    if (actualFiles && JSON.stringify(actualFiles) === JSON.stringify(expectedFiles)) {
      reusedExisting = true;
    } else {
      await rm(directory, {recursive: true, force: true});
      await mkdir(directory);
    }
  }
  if (!reusedExisting) {
    for (const [path, content] of Object.entries(contents)) {
      const absolute = resolve(directory, ...path.split('/')); contained(directory, absolute);
      await safeDirectory(parse(absolute).dir, true);
      await writeFile(absolute, content, {flag: 'wx', mode: 0o600});
    }
  }
  const files = await inventory(directory);
  return {directory, packageName: name, presetId, files, digest: sha256(JSON.stringify(files)), spec};
}

/** Recompute the complete file inventory; additions, removals and edits all fail. */
export async function verifyBundle(bundle) {
  plain(bundle, 'bundle');
  assert(typeof bundle.directory === 'string' && isAbsolute(bundle.directory), 'bundle directory must be absolute');
  assert(Array.isArray(bundle.files) && /^[a-f0-9]{64}$/.test(bundle.digest), 'invalid bundle receipt');
  safeJson(bundle.files, 'file inventory');
  assert(sha256(JSON.stringify(bundle.files)) === bundle.digest, 'bundle receipt digest mismatch');
  const actual = await inventory(bundle.directory);
  assert(JSON.stringify(actual) === JSON.stringify(bundle.files), 'bundle file content or inventory changed');
  const manifest = JSON.parse(await readFile(join(bundle.directory, 'package.json'), 'utf8'));
  const patch = JSON.parse(await readFile(join(bundle.directory, 'cordis.patch.yml'), 'utf8'));
  const evidence = JSON.parse(await readFile(join(bundle.directory, 'creator-evidence.json'), 'utf8'));
  assert(evidence.specDigest === sha256(JSON.stringify(bundle.spec)), 'bundle spec changed');
  await verifyMcpArtifacts(evidence.mcps);
  await verifyCliArtifacts(resolve(bundle.directory,'../../..'),evidence.clis);
  assert(manifest.name === bundle.packageName && manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'bundle identity mismatch');
  const presets = patch.flatMap(row => row.insert ?? []).filter(row => row.name === '@deepseek-ai/dsh-agent-preset');
  assert(presets.length === 1 && presets[0].config?.id === bundle.presetId, 'preset identity mismatch');
  return true;
}
