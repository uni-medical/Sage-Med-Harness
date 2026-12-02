import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { extname } from 'node:path'
import { normalizeSpec } from './bundles.js'
import { assertSourceContract } from './source-contract.js'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

// Authoring diagnostic only, not a JavaScript security analysis. Mask comments
// and quoted text so documenting a forbidden pattern does not reject a module.
function codeText(source) {
  let result='',mode='code',quote='',depth=0
  const templates=[]
  for(let i=0;i<source.length;i++) {
    const c=source[i],next=source[i+1]
    if(mode==='line'){if(c==='\n'){mode='code';result+='\n'}continue}
    if(mode==='block'){if(c==='*'&&next==='/'){mode='code';i++}continue}
    if(mode==='quote'){if(c==='\\'){i++;continue}if(c===quote)mode='code';continue}
    if(mode==='template'){
      if(c==='\\'){i++;continue}
      if(c==='`'){mode='code';continue}
      if(c==='$'&&next==='{'){templates.push(depth);depth=1;mode='code';i++;result+=' ';}continue
    }
    if(c==='/'&&next==='/'){mode='line';i++;result+=' ';continue}
    if(c==='/'&&next==='*'){mode='block';i++;result+=' ';continue}
    if(c==='"'||c==="'"){quote=c;mode='quote';result+=' ';continue}
    if(c==='`'){mode='template';result+=' ';continue}
    if(templates.length&&c==='{')depth++
    if(templates.length&&c==='}'&&--depth===0){depth=templates.pop();mode='template';result+=' ';continue}
    result+=c
  }
  return result
}

/** Parse only: no imports, module initialization, build scripts or tool calls. */
export function checkModule(content, name, signal) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const env = {...process.env}
    if(process.versions.electron!==undefined)env.ELECTRON_RUN_AS_NODE='1'
    for (const key of Object.keys(env)) if (['NODE_OPTIONS', 'NODE_PATH'].includes(key.toUpperCase())) delete env[key]
    const child = spawn(process.execPath, ['--check', '--input-type=module'], {stdio: ['pipe','pipe','pipe'], env, windowsHide: true, signal})
    let diagnostic = '', settled = false
    const timer = setTimeout(() => {child.kill(); finish(Error('Source syntax check timed out: ' + name))}, 10000)
    function finish(error) {if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve()}
    child.on('error', finish)
    child.stdout.on('data', () => {})
    child.stderr.on('data', bytes => {diagnostic = (diagnostic + bytes.toString()).slice(-6000)})
    child.stdin.on('error', error => {if (error.code !== 'EPIPE') finish(error)})
    child.on('close', code => {
      const problem=diagnostic.match(/(?:SyntaxError|TypeError|Error):[^\r\n]*/)?.[0]??'parser exited '+code
      const line=diagnostic.match(/\[stdin\]:(\d+)/)?.[1]
      finish(code===0?null:Error('Invalid JavaScript source '+name+(line?' at line '+line:'')+': '+problem))
    })
    child.stdin.end(content)
  })
}

/** Read authoring files through the owning Agent FS, preserving module boundaries. */
export async function prepareSourceSpec(args, exec, selfName) {
  const selected = args.sourceFiles ?? {}
  assert(selected && typeof selected === 'object' && !Array.isArray(selected) && [Object.prototype,null].includes(Object.getPrototypeOf(selected)), 'sourceFiles must map bundle paths to native source paths')
  assert(Object.keys(selected).length <= 100, 'Too many source files')
  const files = {...args.spec?.files}, receipts = []
  // Validate every destination before reading any source or allocating an experiment.
  const placeholder = Object.fromEntries(Object.keys(selected).map(name => [name, '// source pending']))
  normalizeSpec({...args.spec, files: {...files, ...placeholder}}, selfName)
  let total = 0
  for (const [name, source] of Object.entries(selected)) {
    assert(!Object.hasOwn(files, name), 'Use either files or sourceFiles for each bundle path')
    assert(typeof source === 'string' && source.trim() && source.length <= 4000 && !/[\x00-\x1f]/.test(source), 'Invalid source path')
    assert(typeof exec?.readMaterial === 'function', 'sourceFiles requires the native Agent filesystem')
    exec.signal?.throwIfAborted()
    const bytes = await exec.readMaterial(source, 2 * 1024 * 1024)
    assert((Buffer.isBuffer(bytes) || bytes instanceof Uint8Array) && bytes.length <= 2 * 1024 * 1024, 'Invalid source bytes')
    total += bytes.length; assert(total <= 16 * 1024 * 1024, 'Source files exceed 16 MiB')
    const content = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
    assert(Buffer.from(content).equals(Buffer.from(bytes)) && !content.includes('\0'), 'Source must be complete UTF-8 text')
    files[name] = content; receipts.push({path: name, source, size: bytes.length, sha256: hash(bytes)})
  }
  const spec = normalizeSpec({...args.spec, files}, selfName)
  for (const [name, content] of Object.entries(spec.files)) {
    if(spec.customPlugins.some(p=>p.name==='$bundle'&&p.phase==='agent')&&['.js','.mjs'].includes(extname(name))) {
      assert(!/\bprocess\s*\.\s*cwd\s*\(/.test(codeText(content)), 'Agent tool source '+name+' uses the Host process cwd. Import taskContext from ./creator-context.mjs and resolve paths against the executing Agent instead. This check addresses a known authoring error, not code isolation.')
    }
    if (['.js','.mjs'].includes(extname(name))) await checkModule(content, name, exec?.signal)
    else if (extname(name) === '.json') JSON.parse(content)
  }
  const contract = assertSourceContract(spec)
  return {spec, sourceReceipts: receipts, sourceValidation: {syntax: 'passed', contract, execution: 'not-performed', note: 'Syntax and supported source contracts checked without executing code. This is not isolation or proof of tool behavior; validate schemas and test tool execution separately.'}}
}
