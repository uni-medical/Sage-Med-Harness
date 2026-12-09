// LOCKED: false
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises'
import { join, resolve, relative, sep } from 'node:path'

const ORIGINAL = '68fc567f48c514c04fc23f4a51f34d10f9beb2ca3789adbd3bd6965f62af7cbf'
const INTEGRITY = 'sha512-YNdrzJ8zvVu2LOlFGZRHHnA+IL3iRIpIOA3pNQmlq0GiI1WFHnPS6ZQWtRbbDQjlAqJnImgV2nSDqWnVd2jDAQ=='
export const MEDPLUM_STARTER_REVISIONS = {
  'medplum-hello-world': '43a109f601fb3155de701dcf30e18be76ee04a45',
  'foomedical': 'b06d160aa94ddd9f0e63aad3b44da6e628c44522',
  'medplum-provider': '819997edf21f538c9ae2cf587859cd2ad3509e58',
} as const
export const MEDPLUM_INITIALIZER_NPM = {
  version: '11.21.1',
  integrity: 'sha512-YTzL6QBEJXyHcTu0JiUc7RKMp+mzlJtl7rGLmERaXUQeFHIMc9atdr6G9M9C8vDWbv40epoTQAzNL2/PtZVDhQ==',
} as const
const VITEST = '4.1.12'
const ENTRYPOINT = 'node_modules/create-medplum/dist/esm/index.mjs'
const BACKUP = ENTRYPOINT + '.dsh-med-original'
const RECEIPT = 'dsh-med-medplum-initializer.json'
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')

const CLONE_BEFORE = '    cp.execSync(`git clone git@github.com:medplum/${config.starterProject.id} ${config.projectName}`, {\n      stdio: "inherit"\n    });'
const CLONE_AFTER = `    const revision = ${JSON.stringify(MEDPLUM_STARTER_REVISIONS)}[config.starterProject.id];
    if (!revision) throw new Error("Unsupported Medplum starter");
    const gitOptions = { cwd: projectDir, stdio: "inherit" };
    cp.execFileSync("git", ["init", "--quiet"], gitOptions);
    cp.execFileSync("git", ["remote", "add", "origin", "https://github.com/medplum/" + config.starterProject.id + ".git"], gitOptions);
    cp.execFileSync("git", ["fetch", "--no-tags", "--depth=1", "origin", revision], gitOptions);
    cp.execFileSync("git", ["checkout", "--detach", revision], gitOptions);`
const CONFIG_BEFORE = `    if (fs.existsSync(configPath)) {
      let configContent = fs.readFileSync(configPath, "utf8");
      configContent = configContent.replace(/baseUrl:.*$/m, \`baseUrl: '\$\{config.serverUrl}',\`);
      fs.writeFileSync(configPath, configContent);
    }`
const CONFIG_AFTER = `    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, "utf8");
      if ((content.match(/baseUrl:.*$/gm) || []).length !== 1) throw new Error("Unsupported Medplum legacy configuration");
      fs.writeFileSync(configPath, content.replace(/baseUrl:.*$/m, "baseUrl: " + JSON.stringify(config.serverUrl) + ","));
    } else {
      const envPath = path.join(projectDir, ".env");
      const defaultsPath = path.join(projectDir, ".env.defaults");
      const content = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : fs.readFileSync(defaultsPath, "utf8");
      if ((content.match(/^MEDPLUM_BASE_URL=.*$/gm) || []).length !== 1) throw new Error("Unsupported Medplum environment configuration");
      fs.writeFileSync(envPath, content.replace(/^MEDPLUM_BASE_URL=.*$/m, "MEDPLUM_BASE_URL=" + JSON.stringify(config.serverUrl)));
    }
    const manifestPath = path.join(projectDir, "package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const tsconfig = JSON.parse(fs.readFileSync(path.join(projectDir, "tsconfig.json"), "utf8"));
    if (tsconfig.compilerOptions?.types?.includes("vitest/globals") && !manifest.dependencies?.vitest && !manifest.devDependencies?.vitest) {
      manifest.devDependencies = { ...manifest.devDependencies, vitest: "${VITEST}" };
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\\n");
    }`
const DIRECTORY_BEFORE = '  const projectDir = path.join(process.cwd(), config.projectName);'
const DIRECTORY_AFTER = DIRECTORY_BEFORE + '\n  fs.mkdirSync(projectDir);\n  const ownedDirectory = fs.lstatSync(projectDir, { bigint: true });'
const CLEANUP_BEFORE = `    if (fs.existsSync(projectDir)) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }`
const CLEANUP_AFTER = `    const currentDirectory = fs.lstatSync(projectDir, { bigint: true, throwIfNoEntry: false });
    if (currentDirectory?.dev === ownedDirectory.dev && currentDirectory.ino === ownedDirectory.ino) {
      fs.rmSync(projectDir, { recursive: true, force: true });
    }`
const CHANGES = [[CLONE_BEFORE, CLONE_AFTER], [CONFIG_BEFORE, CONFIG_AFTER], [DIRECTORY_BEFORE, DIRECTORY_AFTER], [CLEANUP_BEFORE, CLEANUP_AFTER]] as const
export const MEDPLUM_INITIALIZER_SSH_RECIPE = '4da8089951457f01bbde8e9623c790aaee34003a81712fba2ddb08bf8f3b13c5'
const RECIPE = sha(JSON.stringify({ original: ORIGINAL, changes: CHANGES, npmRuntime: MEDPLUM_INITIALIZER_NPM, launcher: 'verified-node-modules-bin', policy: 'medplum-initializer-pinned-starters-https-npm-v4' }))

interface Identity { packageName?: string; version?: string; integrity?: string; bin?: string }

// 数据：原npm身份与完整摘要；算法：只为固定创建器选择独立配方，普通Medplum CLI及其他版本不继承。
export function medplumInitializerRecipe(identity: Identity): string | undefined {
  return identity.packageName === 'create-medplum' && identity.version === '5.1.39' && identity.integrity === INTEGRITY && identity.bin === 'medplum' ? RECIPE : undefined
}

// 数据：已固定原入口；算法：只修复模板固定、实际配置/缺失类型依赖及已有目录保护，保留原交互和真实git/npm工作。
export function adaptedMedplumInitializer(original: string): string {
  if (sha(original) !== ORIGINAL) throw new Error('Medplum initializer source differs from its reviewed npm artifact')
  let adapted = original
  for (const [before, after] of CHANGES) {
    if (adapted.split(before).length !== 2) throw new Error('Medplum initializer source anchor changed')
    adapted = adapted.replace(before, after)
  }
  return adapted
}

// 数据：受管路径；算法：逐级拒绝符号链接，防止适配或复用时读取、覆盖其他位置。
async function checkedFile(root: string, name: string): Promise<Buffer> {
  const base = resolve(root), target = resolve(base, name)
  if (!target.startsWith(base + sep)) throw new Error('Medplum initializer file escapes its provider')
  let path = base
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Medplum initializer provider is unsafe')
  for (const part of relative(base, target).split(sep)) {
    path = join(path, part)
    if ((await lstat(path)).isSymbolicLink()) throw new Error('Medplum initializer path contains a symbolic link')
  }
  if (!(await lstat(target)).isFile()) throw new Error('Medplum initializer source is not a regular file')
  return readFile(target)
}

// 数据：已装原入口和可选旧账本；算法：新装保存原文并精确适配，复用只核对原/新字节与配方，不修补未知改动。
export async function prepareMedplumInitializer(root: string, identity: Identity, verifyOnly = false): Promise<void> {
  if (medplumInitializerRecipe(identity) === undefined) return
  const npm = JSON.parse((await checkedFile(root, 'node_modules/npm/package.json')).toString('utf8')) as Record<string, unknown>
  const lock = JSON.parse((await checkedFile(root, 'package-lock.json')).toString('utf8')) as { packages?: Record<string, { integrity?: string }> }
  if (npm.name !== 'npm' || npm.version !== MEDPLUM_INITIALIZER_NPM.version
    || lock.packages?.['node_modules/npm']?.integrity !== MEDPLUM_INITIALIZER_NPM.integrity) throw new Error('Medplum initializer requires its reviewed npm runtime')
  await checkedFile(root, 'node_modules/npm/bin/npm-cli.js')
  const bin = await lstat(join(root, 'node_modules/.bin'))
  if (!bin.isDirectory() || bin.isSymbolicLink()) throw new Error('Medplum initializer npm command directory is unsafe')
  if (process.platform === 'win32') {
    if (!(await checkedFile(root, 'node_modules/.bin/npm.cmd')).toString('utf8').includes('..\\npm\\bin\\npm-cli.js')) throw new Error('Medplum initializer npm command targets an unexpected runtime')
  } else if (await realpath(join(root, 'node_modules/.bin/npm')) !== resolve(root, 'node_modules/npm/bin/npm-cli.js')) {
    throw new Error('Medplum initializer npm command targets an unexpected runtime')
  }
  const receipt = await lstat(join(root, RECEIPT)).catch(error => { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error })
  if (receipt !== undefined || verifyOnly) {
    const original = (await checkedFile(root, BACKUP)).toString('utf8')
    const adapted = adaptedMedplumInitializer(original)
    const ledger = JSON.parse((await checkedFile(root, RECEIPT)).toString('utf8')) as Record<string, unknown>
    if (ledger.recipe !== RECIPE || ledger.originalSha256 !== ORIGINAL || ledger.adaptedSha256 !== sha(adapted)
      || !(await checkedFile(root, ENTRYPOINT)).equals(Buffer.from(adapted))) throw new Error('Medplum initializer adaptation or receipt changed')
    return
  }
  const original = await checkedFile(root, ENTRYPOINT)
  const adapted = adaptedMedplumInitializer(original.toString('utf8'))
  await writeFile(join(root, BACKUP), original, { flag: 'wx' })
  await writeFile(join(root, ENTRYPOINT), adapted)
  await writeFile(join(root, RECEIPT), JSON.stringify({ recipe: RECIPE, originalSha256: ORIGINAL, adaptedSha256: sha(adapted), starterRevisions: MEDPLUM_STARTER_REVISIONS, addedVitestVersion: VITEST }, null, 2) + '\n', { flag: 'wx' })
}

// 数据：无交互输入时的实际启动输出；算法：只确认固定创建器菜单与首个问题已就绪，不把提示界面称为help或业务成功。
export function assertMedplumInitializerReady(stdout: string, stderr: string): void {
  const text = stdout.replace(/\u001b\[[0-9;]*m/g, '')
  for (const expected of ['Welcome to Medplum project initializer!', '1) Hello World', '2) Foo Medical', '3) Provider', 'Enter number (1):']) {
    if (!text.includes(expected)) throw new Error('Medplum initializer did not reach its reviewed interactive prompt')
  }
  if (/Cloning starter project|Unexpected error|Error initializing project/.test(text + stderr)) throw new Error('Medplum initializer startup unexpectedly executed a project or returned an error')
}
