import { lstat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { run } from '../../shared/process.js'

export interface PythonVenvRelocationOptions {
  basePython: readonly string[]
  providerDirectory: string
  previousProviderDirectory: string
  rootWheel: string
  rootIntegrity: string
  /** Full artifact snapshot captured before the initial installation. */
  expectedArtifactIntegrities?: Readonly<Record<string, string>>
  run?: typeof run
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
}
interface WheelInspection { filename: string; distribution: string; version: string; scripts: string[]; integrity: string }
interface PythonState { python: string; architecture: string; baseExecutable: string; distributions: Array<[string, string]>; scriptOwners: string[]; pipVersion: string; nonstandardOverlay?: boolean }
export interface PythonVenvRelocationReport {
  applied: true
  method: 'local-script-wheel-reinstall-v1'
  python: string
  selectedWheels: WheelInspection[]
  untouchedWheels: number
  pipWheel: { path: string; version: string; integrity: string }
  versionsUnchanged: true
  scriptRecordsVerified: number
  staleLauncherPaths: 0
  pipCheck: { before: { exitCode: number; stdout: string; stderr: string }; after: { exitCode: number; stdout: string; stderr: string } }
}
export type PythonVenvRelocationResult = PythonVenvRelocationReport | { applied: false; reason: string }

const STATE = String.raw`
import importlib.metadata as md,json,os,pathlib,platform,re,sys,sysconfig
def norm(name): return re.sub(r'[-_.]+','-',name).lower()
distributions=list(md.distributions()); scripts=pathlib.Path(sysconfig.get_path('scripts')).resolve()
rows=sorted((norm(d.metadata['Name']),d.version) for d in distributions if d.metadata['Name'])
owners=sorted({norm(d.metadata['Name']) for d in distributions if any(e.group in ('console_scripts','gui_scripts') for e in d.entry_points) or any(pathlib.Path(d.locate_file(f)).resolve().parent==scripts for f in d.files or [])})
overlay=pathlib.Path(sys.prefix,'Lib' if sys.platform=='win32' else 'lib','site-packages').resolve(); standard={pathlib.Path(sysconfig.get_path(k)).resolve() for k in ('purelib','platlib')}
nonstandard_overlay=overlay not in standard and overlay.is_dir() and any(overlay.iterdir())
print(json.dumps({'python':platform.python_version(),'architecture':platform.machine()+'-'+str(8*__import__('struct').calcsize('P')),'baseExecutable':os.path.realpath(sys._base_executable),'distributions':rows,'scriptOwners':owners,'pipVersion':md.version('pip'),'nonstandardOverlay':nonstandard_overlay}))
`

const INSPECT = String.raw`
import configparser,email.parser,ensurepip,hashlib,json,pathlib,platform,re,stat,struct,sys,zipfile
root=pathlib.Path(sys.argv[1]); results=[]
def inspect(path):
 if path.is_symlink() or not path.is_file(): raise ValueError('wheel must be a regular file')
 with zipfile.ZipFile(path) as archive:
  infos=archive.infolist(); names=[x.filename for x in infos]
  if len(infos)>100000 or sum(len(n.encode('utf-8')) for n in names)>16777216: raise ValueError('wheel index exceeds limits')
  if len(names)!=len(set(names)): raise ValueError('duplicate wheel member')
  for info in infos:
   n=info.filename; p=pathlib.PurePosixPath(n)
   if '\\' in n or ':' in n or n.startswith('/') or '..' in p.parts or '\x00' in n or stat.S_ISLNK(info.external_attr>>16): raise ValueError('unsafe wheel member')
  metadata_roots={pathlib.PurePosixPath(n).parts[0] for n in names if len(pathlib.PurePosixPath(n).parts)>=2 and pathlib.PurePosixPath(n).parts[0].endswith('.dist-info')}
  if len(metadata_roots)!=1: raise ValueError('ambiguous top-level wheel metadata: '+path.name)
  metadata_root=next(iter(metadata_roots))
  def read_one(suffix,required=False):
   found=[i for i in infos if i.filename==metadata_root+'/'+suffix]
   if len(found)>1 or required and len(found)!=1: raise ValueError('ambiguous top-level wheel metadata: '+path.name)
   if not found: return None
   info=found[0]
   if info.file_size>1048576 or info.compress_size>1048576: raise ValueError('wheel metadata exceeds limits')
   return archive.read(info).decode('utf-8')
  meta=email.parser.Parser().parsestr(read_one('METADATA',True))
  name=meta.get('Name'); version=meta.get('Version')
  if not name or not version: raise ValueError('wheel lacks package identity')
  script_members=[n for n in names if '.data/scripts/' in n and not n.endswith('/')]
  if any(len(pathlib.PurePosixPath(n).parts)!=3 or not pathlib.PurePosixPath(n).parts[0].endswith('.data') for n in script_members): raise ValueError('nested wheel script paths are unsupported')
  scripts=[pathlib.PurePosixPath(n).name for n in script_members]
  raw=read_one('entry_points.txt')
  if raw:
   parser=configparser.ConfigParser(interpolation=None); parser.optionxform=str; parser.read_string(raw)
   for section in ('console_scripts','gui_scripts'):
    if parser.has_section(section): scripts.extend(parser[section].keys())
  if any(not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}',s) for s in scripts): raise ValueError('unsafe script name')
 with path.open('rb') as f: digest='sha256:'+hashlib.file_digest(f,'sha256').hexdigest()
 return {'filename':path.name,'distribution':re.sub(r'[-_.]+','-',name).lower(),'version':version,'scripts':sorted(set(scripts)),'integrity':digest}
for path in sorted(root.glob('*.whl')): results.append(inspect(path))
pip=list(pathlib.Path(ensurepip.__file__).with_name('_bundled').glob('pip-*.whl'))
if len(pip)>1: raise ValueError('a unique ensurepip bundled wheel is required')
bundled=inspect(pip[0]) if pip else None
if bundled is not None: bundled['path']=str(pip[0])
print(json.dumps({'python':platform.python_version(),'architecture':platform.machine()+'-'+str(8*struct.calcsize('P')),'baseExecutable':str(pathlib.Path(sys._base_executable).resolve()),'wheels':results,'pip':bundled}))
`

const VERIFY = String.raw`
import base64,csv,hashlib,importlib.metadata as md,json,os,pathlib,sys,sysconfig
scripts=pathlib.Path(sysconfig.get_path('scripts')).resolve(); previous=sys.argv[1]
patterns={previous,previous.replace('\\','/'),previous.replace('/','\\')}
needles=[p.encode(enc) for p in patterns for enc in ('utf-8','utf-16le')]
for path in scripts.iterdir():
 if path.is_symlink(): raise ValueError('script directory contains a symlink')
 if not path.is_file(): continue
 if path.stat().st_size>33554432: raise ValueError('launcher exceeds scan limit')
 data=path.read_bytes()
 if any(n in data for n in needles): raise ValueError('launcher retains old staging path: '+path.name)
cfg=pathlib.Path(sys.prefix,'pyvenv.cfg').read_bytes()
if any(n in cfg for n in needles): raise ValueError('pyvenv.cfg retains staging path')
count=0
for distribution in md.distributions():
 raw=distribution.read_text('RECORD')
 if raw is None: continue
 for name,digest,size in csv.reader(raw.splitlines()):
  path=pathlib.Path(distribution.locate_file(name)).resolve()
  if path.parent!=scripts: continue
  if not path.is_file() or path.is_symlink(): raise ValueError('script RECORD points to a missing file')
  data=path.read_bytes()
  if not digest or not size: raise ValueError('script RECORD lacks an integrity claim: '+path.name)
  if size and len(data)!=int(size): raise ValueError('script RECORD size mismatch: '+path.name)
  if digest:
   algorithm,expected=digest.split('=',1)
   actual=base64.urlsafe_b64encode(hashlib.new(algorithm,data).digest()).rstrip(b'=').decode('ascii')
   if actual!=expected: raise ValueError('script RECORD hash mismatch: '+path.name)
  count+=1
print(json.dumps({'scriptRecordsVerified':count}))
`

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

/** Rebuild only path-dependent wheel launchers; never resolve or upgrade dependencies. */
export async function relocatePythonVenv(options: PythonVenvRelocationOptions): Promise<PythonVenvRelocationResult> {
  const provider = resolve(options.providerDirectory)
  const previous = resolve(options.previousProviderDirectory)
  if (provider === previous || inside(provider, previous) || inside(previous, provider)) throw new Error('relocation requires disjoint old and final provider directories')
  if (!/^[A-Za-z0-9][A-Za-z0-9_.+!-]*\.whl$/.test(options.rootWheel) || !/^sha256:[a-f0-9]{64}$/.test(options.rootIntegrity)) throw new Error('relocation requires a pinned root wheel filename and SHA-256')
  if (options.basePython.length === 0) throw new Error('relocation requires the original base Python command')
  for (const directory of [provider, join(provider, 'venv'), join(provider, 'venv', process.platform === 'win32' ? 'Scripts' : 'bin'), join(provider, 'artifacts')]) {
    const info = await lstat(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('relocation paths must be real provider directories')
  }
  const executable = process.platform === 'win32' ? join(provider, 'venv', 'Scripts', 'python.exe') : join(provider, 'venv', 'bin', 'python')
  const runner = options.run ?? run
  const commandOptions = { cwd: provider, ...(options.env === undefined ? {} : { env: options.env }), timeoutMs: options.timeoutMs ?? 300_000 }
  const checked = async (argv: readonly string[], label: string) => {
    const result = await runner(argv, commandOptions)
    if (result.exitCode !== 0) throw new Error(`${label}: ${result.stderr.trim() || result.stdout.trim()}`)
    return result
  }
  const before = JSON.parse((await checked([executable, '-I', '-B', '-c', STATE], 'could not inspect relocated Python')).stdout) as PythonState
  if (before.nonstandardOverlay === true) return { applied: false, reason: 'a nonstandard Python compatibility overlay requires the existing installation path' }
  const inspection = JSON.parse((await checked([...options.basePython, '-I', '-B', '-c', INSPECT, join(provider, 'artifacts')], 'could not inspect relocation wheels')).stdout) as {
    python: string; architecture: string; baseExecutable: string; wheels: WheelInspection[]; pip: (WheelInspection & { path: string }) | null
  }
  const pathIdentity = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
  if (before.python !== inspection.python || before.architecture !== inspection.architecture || pathIdentity(before.baseExecutable) !== pathIdentity(inspection.baseExecutable)) return { applied: false, reason: 'relocation base Python differs from the installed interpreter' }
  // Debian/Ubuntu may keep ensurepip wheels in a distro directory. Decline the
  // optimization so the caller uses its existing full, pinned reinstall path.
  if (inspection.pip === null) return { applied: false, reason: 'relocation has no bundled ensurepip wheel; use the full pinned reinstall' }
  if (inspection.pip.distribution !== 'pip') throw new Error('ensurepip bundled wheel is not the pip distribution')
  if (before.pipVersion !== inspection.pip.version) return { applied: false, reason: 'relocation requires an ensurepip wheel exactly matching the installed pip version' }
  if (options.expectedArtifactIntegrities !== undefined) {
    const actual = inspection.wheels.map(wheel => [wheel.filename, wheel.integrity]).sort(([left], [right]) => left!.localeCompare(right!))
    const expected = Object.entries(options.expectedArtifactIntegrities).sort(([left], [right]) => left.localeCompare(right))
    if (expected.some(([filename, digest]) => !/^[A-Za-z0-9][A-Za-z0-9_.+!-]*\.whl$/.test(filename) || !/^sha256:[a-f0-9]{64}$/.test(digest)) || JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('relocation artifacts differ from the pre-installation SHA-256 snapshot')
  }
  const root = inspection.wheels.find(wheel => wheel.filename === options.rootWheel)
  if (root === undefined || root.integrity !== options.rootIntegrity) throw new Error('relocation root wheel is missing or its SHA-256 changed')
  const installed = new Map(before.distributions)
  const selected = inspection.wheels.filter(wheel => wheel.filename === options.rootWheel || (wheel.scripts.length > 0 && installed.get(wheel.distribution) === wheel.version))
  if (new Set(selected.map(wheel => wheel.distribution)).size !== selected.length) throw new Error('relocation wheel selection has duplicate package identities')
  for (const wheel of selected) if (installed.get(wheel.distribution) !== wheel.version) throw new Error(`relocation wheel does not match installed version: ${wheel.distribution}`)
  for (const owner of before.scriptOwners) if (owner !== 'pip' && !selected.some(wheel => wheel.distribution === owner)) return { applied: false, reason: `no exact local wheel for installed script owner: ${owner}` }
  const wheels = [...selected.filter(wheel => wheel.distribution !== 'pip').map(wheel => join(provider, 'artifacts', wheel.filename)), inspection.pip.path]
  if (wheels.join(' ').length > 28000) return { applied: false, reason: 'relocation wheel arguments exceed the portable command limit' }
  const pipCheckBefore = await runner([executable, '-I', '-B', '-m', 'pip', 'check'], commandOptions)
  const validPipCheck = (result: { exitCode: number; stdout: string; stderr: string }): boolean => result.stderr.trim() === '' && (
    result.exitCode === 0 && result.stdout.trim() === 'No broken requirements found.'
    || result.exitCode === 1 && result.stdout.trim().split(/\r?\n/).every(line => /^\S+ \S+ (?:requires .+, which is not installed\.|has requirement .+, but you have .+\.)$/.test(line)))
  if (!validPipCheck(pipCheckBefore)) return { applied: false, reason: 'pip check did not produce a valid dependency-consistency result before relocation' }
  // Reuse the original interpreter and skip ensurepip: it could silently change
  // package versions. Plain create (not --upgrade) refreshes activation scripts.
  await checked([...options.basePython, '-I', '-B', '-m', 'venv', '--copies', '--without-pip', join(provider, 'venv')], 'could not refresh relocated venv activation')
  await checked([executable, '-I', '-B', '-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--no-index', '--no-deps', '--no-compile', '--force-reinstall', ...wheels], 'could not reinstall relocated script wheels')
  const after = JSON.parse((await checked([executable, '-I', '-B', '-c', STATE], 'could not inspect repaired Python')).stdout) as PythonState
  if (JSON.stringify(before.distributions) !== JSON.stringify(after.distributions) || before.python !== after.python) throw new Error('relocation changed installed Python package versions')
  const verification = JSON.parse((await checked([executable, '-I', '-B', '-c', VERIFY, previous], 'relocated scripts failed verification')).stdout) as { scriptRecordsVerified: number }
  const pipCheckAfter = await runner([executable, '-I', '-B', '-m', 'pip', 'check'], commandOptions)
  if (!validPipCheck(pipCheckAfter) || pipCheckBefore.exitCode !== pipCheckAfter.exitCode || pipCheckBefore.stdout.trim() !== pipCheckAfter.stdout.trim() || pipCheckBefore.stderr.trim() !== pipCheckAfter.stderr.trim()) throw new Error('relocation changed pip dependency consistency or its verification failed')
  return { applied: true, method: 'local-script-wheel-reinstall-v1', python: after.python, selectedWheels: selected, untouchedWheels: inspection.wheels.length - selected.length,
    pipWheel: { path: inspection.pip.path, version: inspection.pip.version, integrity: inspection.pip.integrity }, versionsUnchanged: true,
    scriptRecordsVerified: verification.scriptRecordsVerified, staleLauncherPaths: 0, pipCheck: { before: pipCheckBefore, after: pipCheckAfter } }
}
