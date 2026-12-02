// LOCKED: false
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {assertIntakePath, readIntakeFile} from '../entry/entry-intake-state.js'
import {isHarnessEntryInstallable, validateHarnessInstaller, type HarnessInstallManifest} from './meta-harness-install.js'
import type {HarnessProfile} from './meta-harness-plan.js'
import {snapshotDigest} from '../shared/snapshot-digest.js'
import {resolveHarnessCliInstallation} from './meta-harness-cli-install.js'

/** 数据：交付目录；算法：核对文件字节、有序选集及真实 inventory 绑定，目录只用于定位文件，不绑定宿主工作目录。 */
async function readBundle(directory: string) {
  const profileBytes = (await readIntakeFile(join(directory, 'profile.json'), false, 16 * 1024 * 1024))!
  const installBytes = (await readIntakeFile(join(directory, 'install.json'), false, 16 * 1024 * 1024))!
  const profile = JSON.parse(profileBytes.toString('utf8')) as HarnessProfile
  const installation = JSON.parse(installBytes.toString('utf8')) as HarnessInstallManifest
  const profileSha256 = createHash('sha256').update(profileBytes).digest('hex')
  assert(profile._locked === false && profile.kind === 'dsh-med-metaharness-profile' && profile.schemaVersion === 1 && Array.isArray(profile.entries), 'invalid metaharness Profile')
  assert(installation._locked === false && installation.kind === 'dsh-med-metaharness-install' && installation.schemaVersion === 1 && installation.profileId === profile.id && installation.profileSha256 === profileSha256 && Array.isArray(installation.entries), 'metaharness Profile and install manifest differ')
  const ids = profile.entries.map(entry => entry.id)
  assert(new Set(ids).size === ids.length && snapshotDigest(ids) === snapshotDigest(installation.entries.map(entry => entry.entryId)) && (profile.entryIds === undefined || snapshotDigest(profile.entryIds) === snapshotDigest(ids)), 'metaharness Entry ID collections differ')
  for (const entry of installation.entries) {
    assert(isHarnessEntryInstallable(entry) && entry.inventory?.entry?.id === entry.entryId && entry.inventory.search?.id === entry.entryId && snapshotDigest(entry.inventory.search) === snapshotDigest(profile.entries.find(selected => selected.id === entry.entryId)) && snapshotDigest(entry.inventory.entry.source) === snapshotDigest(entry.source), 'missing or mismatched metaharness installation/inventory information')
  }
  if (installation.installer !== undefined) validateHarnessInstaller(installation.installer)
  if (installation.installer?.cli !== undefined) await resolveHarnessCliInstallation(directory, installation.installer.cli)
  return {profile, profileSha256, installation, installSha256: createHash('sha256').update(installBytes).digest('hex')}
}

/** 数据：已保存的真实规划和安装清单；算法：只生成宿主安装与加载提示词，不创建运行目录、启动器、密钥配置或任务执行入口。 */
export async function writeHarnessHandoff(directory: string): Promise<void> {
  directory = resolve(directory)
  const {profile, profileSha256, installation, installSha256} = await readBundle(directory)
  assert(['planned', 'blocked'].includes(profile.status), 'metaharness 仍在规划，不能生成交付提示词')
  const identity = `MetaHarness ID：${profile.id}\nProfile SHA-256：${profileSha256}\nInstall SHA-256：${installSha256}\nEntry ID 集合：${JSON.stringify(profile.entries.map(entry => entry.id))}`
  const location = '以本提示词文件所在目录为交付目录，读取 ./profile.json 和 ./install.json。用户指定的工作目录、CLI 安装目录按启动宿主时的当前目录解析，未指定均为当前目录（.）；清单中 relativeTo=bundle 的来源按交付目录解析，relativeTo=current-cli 且 path=. 只指宿主已明确持有的 CLI 包，不能按交付目录或 PATH 猜测。文件搬移后使用新位置。profile.directory 仅记录生成位置，不要求改变宿主当前工作目录。'
  const cli = installation.installer?.cli
  const executable = cli?.installation.executable ?? '已核对的 CLI 可执行入口'
  const sourceLocation = cli?.source.relativeTo === 'current-cli' ? '本地来源为当前已明确持有的 CLI 包（relativeTo=current-cli，path=.），由下述解析器核对其内容身份' : `本地来源相对交付目录为 ${JSON.stringify(cli?.source.path)}`
  const cliGuidance = cli
    ? `本次 CLI 也是 MetaHarness 的安装依赖，定义在 install.json.installer.cli：包 ${cli.package}，版本 ${cli.version}，Node.js 要求 ${cli.node}，${sourceLocation}。从宿主已明确持有的 CLI 包导入 dist/metaharness/meta-harness-cli-install.js，调用 resolveHarnessCliInstallation(交付目录, install.json.installer.cli)；它按声明解析来源，核对包身份和 source.codeFiles 中 package.json 与全部已构建 JS 的 SHA-256，包括拒绝未列出的 JS。current-cli 来源需要改用用户明确提供的本地包时，可将其已解析绝对目录作为第三参数；清单不能指定这个参数，不能根据 PATH 或同版本 npm 包猜测来源。没有已明确持有的 CLI 模块、来源不存在或摘要变化时停止，请用户提供匹配的本地包，不自动拉取远程分支或以相同版本号替代。解析器返回的目录才可作为安装来源；这固定代码版本，不代替依赖安装或业务验证。已有 CLI 只有代码摘要一致、${executable} --help 成功且 ${cli.installation.apiModule} 可导出 installComponent 时才复用。`
    : '该旧交付没有 install.json.installer.cli，无法确定生成它的本地 CLI 版本。请先核对已有兼容 CLI，或由用户提供明确的本地包来源；不要猜测 npm 发布版本或拉取浮动分支。'
  const installPrompt = `<!-- LOCKED: false -->

# 为宿主安装 CLI 与 MetaHarness

${identity}

${location}

1. 读取 profile.json、install.json，核对上方两个文件摘要、profileId、profileSha256、Entry ID 集合。读取每项 inventory.entry、inventory.search 和 inventory.origin，保留真实来源、版本、名称、用途、类型、工具选择器与能力说明。空集合或无法核对时明确报告，不能虚构已安装状态。
2. ${cliGuidance}
3. CLI 安装目录由用户指定，默认当前目录（.）。需要安装时，将已核对的本地包复制安装到该目录的 node_modules：使用 npm install --prefix <安装目录> --install-links --ignore-scripts --no-audit --no-fund <已解析的本地CLI包目录>，将路径作为独立参数传入。当前目录就是该 CLI 包且验证通过时直接复用。安装后使用同一模块的 verifyHarnessCliInstallation(实际安装包目录, install.json.installer.cli) 再次核对完整代码身份，再运行安装目录下 ${executable} --help，并验证${cli ? cli.installation.apiModule : "已核对的 API 模块"}的 installComponent 导出；旧交付没有 cli 字段时仍按第 2 步核对，不向解析器传入缺失值。记录实际包目录、可执行入口、API 模块路径和真实检查结果。命令不在 PATH 时使用登记的入口路径，不假定全局安装。CLI 通过后，按宿主机制和用户选择确定 Entry 持久安装位置及目标 Profile，不覆盖已有宿主配置；逐项用 install.json 的结构化 request 调用实际安装器，保留固定来源和 Tool 选择器；生成组件的 artifact 按 request.source 前缀传入：user-skill: 使用 generatedSkillArtifact，user-plugin: 使用 generatedPluginArtifact，user-mcp: 使用 generatedMcpArtifact。
4. 安装所需依赖，保留逐项真实回执、安装目录、启动检查以及与 Entry ID、来源版本的对应关系。API 配置要求来自 configuration 和实际适配器；缺配置时说明 API 类型、地址、认证方式及环境变量引用，密钥由用户通过目标环境提供，不写入交付文件。
5. 将 CLI 的代码摘要、安装位置和检查结果，以及各 Entry 的元数据、安装位置、技能文件及 MCP 绑定一起登记到宿主管理的持久位置，以 MetaHarness ID ${profile.id}、Profile SHA-256 和 Install SHA-256 标识这次安装，确保新会话可再次查找。相对安装路径须同时登记解析基准；登记加载所需路径或宿主机制，不仅在当前对话中临时记忆。保存原始 inventory 信息，不因安装而伪造 catalog Formal 或业务验证状态。
6. 最后概述 CLI、各 Entry 和 MetaHarness 的实际安装状态、回执位置及未解决项。安装不等于业务验证；如宿主需要重启才能发现新工具，说明其原生重启方式。本轮仅完成环境和 MetaHarness 安装，等待用户加载或提出后续任务，不执行构建时的原始 query。
`
  const loadPrompt = `<!-- LOCKED: false -->

# 加载已安装的 MetaHarness，供后续任务使用

${identity}

${location}

1. 在当前宿主中读取并核对 profile.json 和 install.json 的上述文件摘要。按 MetaHarness ID ${profile.id}、Profile SHA-256、Install SHA-256 以及 Entry 固定版本查找宿主已经保存的安装登记和真实回执；定位 CLI 的可执行入口和 installComponent API，以及每个 Entry 的安装路径、技能文件和 MCP 连接。相对路径按登记的解析基准定位。若缺登记、失败或待配置，先明确报告，给出同目录 install.prompt.md 的位置，不将候选材料当成已安装工具，也不自动重新生成或安装。
2. 使用宿主自己的 Skill/MCP/工具加载机制，将已安装 Entry 的能力、接口、工具映射、依赖和组合关系加载到当前环境或会话。通过 profile.json 了解这个 MetaHarness 的构成，保留 install.json 的 inventory 来源与版本。使用用户当前选择的宿主 Profile 和工作目录，不强制特定 DSH_HOME、输出目录或专用启动器。如果工具绑定必须在进程启动时生效，说明对应宿主配置及重启要求；未实际加载就不能声称已加载成功。
3. profile.task 和 steps 是构建该能力集合时的需求背景及组合参考，不是本次必须执行的任务，也不限制后续问题。不要自动执行原始 query。加载完成后列出实际可用的 Entry 和能力、无法加载项及限制，然后等待用户提出新的任务。
4. 后续每次根据用户的新任务选择单个或多个已加载 Entry，重新判断覆盖范围与真实配置状态。可以处理不同任务，不自动复用旧任务结果或假定当前集合能覆盖所有问题；能力不足时明确缺口，是否补充工具由用户当前授权决定。保留实际工具调用和来源依据，不把描述、安装或握手当作业务结果。
`
  const files = new Map([['install.prompt.md', installPrompt], ['load.prompt.md', loadPrompt]])
  for (const name of files.keys()) assert(!(await readIntakeFile(join(directory, name), true)), 'metaharness handoff already exists: ' + name)
  for (const [name, content] of files) {await assertIntakePath(join(directory, name)); await writeFile(join(directory, name), content, {flag: 'wx'})}
}
