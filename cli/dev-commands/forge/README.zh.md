<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# Python / CLI 转 DSH Bundle：Forge v1

## 它解决什么问题

`forge` 把一个已经有明确调用方法的 Python 脚本、Python module 或本地 CLI 包装成可由 `dsh plugin add` 安装的 npm Bundle。它不靠 AI 猜参数，也不会在扫描阶段执行上游代码。

一句话流程：维护者写一份 `forge.json`，Forge 生成 Bundle，验证通过后再发布到 npm；用户安装 Bundle，并显式运行一次 `setup`。

## 最短示例

```bash
pnpm install
pnpm run build
sagemed-cli-dev forge build docs/examples/python-echo/forge.json --out out/python-echo
sagemed-cli-dev forge verify out/python-echo --runtime
```

生成物可这样安装：

```bash
dsh plugin --profile biomedical add ./out/python-echo
dsh plugin --profile biomedical exec python-echo-provider setup
dsh plugin --profile biomedical exec python-echo-provider doctor
```

`npm install` 阶段不偷偷下载 Python 依赖。`setup` 是可见的独立步骤，失败时会直接返回错误。

## GitHub Release Source Adapter

GitHub Release Adapter 不是第六种 Runtime Adapter。它把固定 Release 的平台资产映射成现有 `binary-cli` 或 `archive-cli` spec，安装仍由后两者完成。普通用法只有一条命令：

```bash
sagemed-cli-dev forge github medtool.json
```

默认输出到 `out/medtool/`，其中固定包含 `release.json`、`release-source.json`、`forge.json` 和 `bundle/`。`--install` 增加 fresh DSH 安装、插件模块加载、`setup`、`doctor` 和真实 smoke 验证。`--out` 可改变输出目录，`--release` 供 CI 使用固定快照离线重放。

`medtool.json` 显式声明 `owner/repository`、tag、Runtime 类型、平台、资产文件名和 executable。Adapter 默认从公开 GitHub API 获取对应 tag，并执行以下检查：

- API `tag_name` 必须与 recipe 完全一致；draft 拒绝，prerelease 必须显式允许。
- 每个资产名只能匹配一次，状态必须是 `uploaded`，大小不能超过 Runtime 限额。
- 下载 URL 必须精确属于声明的 GitHub 仓库、tag 和资产名。
- 优先使用 API 的 `sha256:` digest；旧 Release 缺少 digest 时，recipe 必须显式提供 SHA-256；两者同时存在则必须一致。
- 保存原始 `release.json`，并分别输出 `forge.json` 和 `release-source.json`，避免把来源事实混进执行配置。

网络获取限制为 30 秒和 2 MiB，不读取 GitHub token。维护者更新版本时修改 recipe 中的 tag，重新执行命令并评审快照差异。

## 五种 Adapter

### Python

- `entrypoint.kind: "script"`：把 spec 目录内的普通 Python 文件复制进 Bundle。
- `entrypoint.kind: "module"`：在隔离环境中安装精确锁定的 requirement，再通过 `python -m` 调用。
- 每个 provider 和 runtime hash 使用独立 venv：`$DSH_HOME/providers/<provider>/<hash>/venv`。
- requirements 只接受 `name==version`；v1 不接受范围版本、Git 分支或任意安装命令。

### npm CLI

- registry 来源必须声明精确的 `name` 和 `version`，不能使用 `^`、`~`、tag 或 Git 分支。
- 本地 `.tgz` 必须位于 spec 目录内，并声明 SHA-256；Forge 核对后才复制进 Bundle。
- `setup` 在 provider 专属的 `npm/` 目录安装，不写全局 npm，也不使用 Windows `.cmd` shim。
- npm lifecycle scripts 固定禁用；依赖安装脚本的包在 v1 中会明确失败。
- 安装后核对包名、版本、bin 名称、bin 真实路径，并在 receipt 记录 `package-lock.json` 摘要。

### Binary CLI

- 一个 Bundle 可以声明多个 `win32/linux/darwin × x64/arm64` artifact，但同一平台只能有一个。
- 本地文件必须位于 spec 目录内且不是符号链接；Forge 核对 SHA-256 后复制进 Bundle。
- 远程文件只允许不含嵌入凭据的 HTTPS URL，在显式 `setup` 时下载。
- `maxBytes` 和 `downloadTimeoutMs` 必须由 spec 明确声明；无 `Content-Length` 的响应也按流累计并在超限时中止。
- 当前平台没有 artifact、哈希错误或 HTTPS 重定向降级时直接失败。
- 安装结果位于 provider 专属 `binary/` 目录，POSIX 自动增加 executable mode，receipt 记录平台、来源和相对路径。
- 本 Adapter 只处理单个可执行文件，不解压 zip、tar 或安装系统库。

### 外部 CLI

- v1 只接入机器上已经存在的命令。
- Forge 生成并安装 DSH Bundle，但不会声称这个外部命令已经被隔离。
- 安装凭据会明确写 `isolation: external-command`。
- 外部 CLI Adapter 不负责复制、下载或解压文件；zip 支持仍作为后续独立格式处理。

### Archive CLI

- v1 只支持 `tar.gz`，不把 zip 的另一套路径和链接语义混进来。
- 来源、平台矩阵、HTTPS、SHA-256、下载大小和超时规则与 Binary CLI 相同。
- `stripComponents` 明确声明；解压后的 `executable` 使用相对 POSIX 路径。
- 解压前遍历全部 entry，仅接受普通文件和目录；拒绝绝对路径、`..`、反斜杠、冒号、符号链接、硬链接、设备文件和路径碰撞。
- 按 tar entry 声明大小累计 `maxExtractedBytes`，并确认 executable 在 strip 后真实存在。
- 先解压到临时目录，检查 executable 的 realpath 和文件类型，再替换正式 `archive/` 目录。
- Archive Bundle 依赖固定版本的 tar parser，因此完整 runtime 验证使用 `verify --install --runtime`。

## Tool 参数如何变成命令行

每个 tool 显式声明参数和 argv 片段：

- `literal`：固定参数。
- `positional`：位置参数。
- `option`：如 `--count 2`。
- `flag`：布尔值为 true 时加入 `--uppercase`。

Forge 只构造 argv 数组，不生成 shell 字符串，因此参数中的空格和特殊字符不会变成额外命令。

完整示例见 [`docs/examples/python-echo/forge.json`](../../../docs/examples/python-echo/forge.json)。

## 验证到底验证了什么

`verification-report.json` 分开记录：

1. `conversion`：spec 已校验、固定路径 writer 已完成。
2. `artifact`：文件白名单和 `npm pack --dry-run`。
3. `install`：只有使用 `--install`、成功装进临时 fresh Profile、合并配置并实际导入已安装的 Cordis 模块才通过；缺失宿主依赖会直接失败。
4. `runtime`：只有使用 `--runtime`，完成隔离 setup 和真实 smoke 调用才通过。
5. `scientific`：始终不因技术 smoke 自动变成通过；科学正确性需要独立 benchmark 或人工审查。

Windows 上的 `--install` 会直接定位全局安装的 `@deepseek-ai/dsh/lib/bin.js`，不通过 `dsh.cmd` 或 shell。开发中的 DSH checkout 可用 `DSH_FORGE_DSH_ENTRY` 指向已构建的 JavaScript CLI 入口。

## v1 故意不做的事

- 不自动推断 CLI 参数或工具 schema。
- 不执行上游仓库的安装脚本来“探索”接口。
- 不支持任意 shell provisioning 命令或 npm lifecycle scripts。
- 不处理 Conda、CUDA、OCI、workflow 或实验室设备。
- 不把“能运行”写成“医学有效”。
