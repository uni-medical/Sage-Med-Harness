# 安装 Sage Med-Harness

[English](install.md) · 中文

在 DSH Desktop 中安装**书生·青囊（Sage Med-Harness）**，通过对话使用医学组件、创建和复用智能体。也可以独立使用 [sagemed-cli](#安装-cli)。

## 安装智能体工作台

### 联网安装

DSH 支持在「插件 → 添加插件」中输入 npm 包名联网安装。工作台已以 **`sagemed-harness`** 发布：

```bash
dsh plugin --profile web add --config.package-import-method=copy sagemed-harness
```

同机使用多个 Profile 时，在新 Profile 中用上面的复制参数安装。安装本地包时把命令末尾的 `sagemed-harness` 换成 `.tgz` 的绝对路径。这样可避免 pnpm 在不同 Profile 之间共享工作台入口文件的硬链接。添加或移除硬链接会改变文件的 `ctime`，可能触发其他 DSH 工作台热重载，导致页面退回首页。

该参数只作用于本次安装。若现有 Profile 已经共享硬链接，升级或清理前请先完成待处理审批并关闭相关工作台。桌面图形界面的默认安装方式由 DSH 管理。

如果收到 `.tgz` 和配套的 `.tgz.sha256`，请将两者放在同一目录中，进入该目录执行 `sha256sum -c <校验文件名>`。核对通过后再安装。同版本的不同候选包可能同名，需使用各自的校验文件。

维护者发布工作台时，请使用仓库根目录的 `npm run release:standalone -- --out <仓库外的绝对目录>` 生成归档与校验文件。直接在插件子目录执行 `npm pack` 得到的是组装中间包，缺少内置 CLI 和发行数据清理步骤。独立包只在暂存目录处理历史证据，清除构建机路径及原始命令输出，并重算公开副本的关联摘要。原始回执仍保留在源码仓库。打包和冒烟测试均检查压缩数据、嵌套 Skill 归档和开发文件。

`npm install -g sagemed-cli` 安装的是独立 CLI，不是工作台。

### 本地安装包

**独立工作台包（standalone）**：在兼容版本的 DSH 中打开「插件 → 添加插件」，输入独立 `.tgz` 的完整路径，安装并按回执重新加载。从工作台检索组件时默认使用包内配套的 CLI 和目录，不用另装 CLI 或填写目录。若以前设过 `catalogDir` 或 `ecosystemDir`，指向有效 CLI 的路径仍优先；指向过旧 CLI 的路径会被自动改用包内版本，并在宿主日志提示。想完全使用内置版本，请移除这些覆盖项。可用 `npm pack sagemed-harness` 下载 `.tgz`。

**从 0.10.0 之前的版本升级**：旧版需要手动设置 `catalogDir` 才能检索。新版自带 CLI，建议删除该配置；保留也不会出错，插件会识别旧目录并自动回退到内置 CLI。

**旧版分体生态包**：如果拿到的是含 `plugin/` 和 `dsh-med/` 两个目录的压缩包，请先解压，再按下列步骤连接外部目录：

1. **安装插件**：打开 DSH 侧栏「插件 → 添加插件」，输入生态包 `plugin/` 内 `.tgz` 文件的**完整绝对路径**，安装并启用。
2. **连接组件目录**：在 DSH 创造模式中告诉 Agent：「将书生·青囊插件行 `qingnang-creator` 的 `catalogDir` 设为 `D:/SageMed/dsh-med`」。将示例替换为生态包内 `dsh-med/` 的**完整绝对路径**；`ecosystemDir` 留空即可共用该目录。
3. **开始使用**：按安装回执完成重新加载；如提示需要重启，再重启 Harness。打开侧边栏的 **Sage Med-Harness** 工作台，直接描述任务。

生态包已带齐 CLI、组件目录和生产依赖，不需要另装 pnpm 或构建源码。保留解压后的 `dsh-med/` 目录供插件使用。

<details>
<summary>手动配置与升级</summary>

也可通过 DSH「设置 → 打开配置文件」，在当前 Profile 的 `qingnang-creator` 插件行中设置 `config.catalogDir`。当前插件没有单独的目录配置表单。

已有同名插件时，按当前 DSH 插件管理器提供的升级流程操作。旧版管理器可能要求先卸载再安装；升级前记录现有目录配置。

</details>

<details>
<summary>也可以让 DSH 帮你安装</summary>

在 DSH 创造模式中发送下面这段话，将路径替换成实际文件和目录：

> 请通过原生插件管理器安装「插件安装包的绝对路径.tgz」，并启用书生·青囊。将插件的 catalogDir 配置为「解压目录下 dsh-med 的绝对路径」。根据安装回执检查是否生效，若需重启请告诉我。

安装使用 DSH 原生 `plugin_manager` 的 `install_bundle` 动作，本地安装目标须是绝对路径。[DSH 官方安装说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-plugin-manager/README.zh.md#安装一个组合包)

</details>

<details>
<summary>已经安装 sagemed-cli？</summary>

可以使用现有 CLI 包作为组件目录，无需重复解压同一份数据：

| CLI 安装方式 | `catalogDir` 填写的绝对路径 |
| --- | --- |
| npm 全局安装 | `npm root -g` 输出目录下的 `sagemed-cli` |
| npm 项目内安装 | 项目内的 `node_modules/sagemed-cli` |
| 生态发布包 | 解压目录下的 `dsh-med` |

所填目录应包含 `package.json`、`dist/dsh-med.js` 和 `data/`。仅填 `catalogDir` 时，目录检索和 CLI 共用它；需要分别配置时再填写 `ecosystemDir`。

</details>

## 安装 CLI

[sagemed-cli](https://www.npmjs.com/package/sagemed-cli) 已发布到 npm，需要 **Node.js 24.9+ 和 npm**：

```bash
npm install -g sagemed-cli
sagemed-cli search "PubMed literature search" --limit 2
dsh-med catalog validate
```

从旧版本升级使用同一安装命令。[0.2.0 发布验证](cli.zh.md)记录了 0.2.0 历史发布包标识与实际验证结果。

执行 Agent 任务前，按 [Meta Harness 指南](metaharness.zh.md#开始使用)配置模型与独立运行时。

<details>
<summary>常见安装问题</summary>

- **Windows 脚本被阻止**：使用 `npm.cmd` 和 `sagemed-cli.cmd`。
- **找不到命令**：重新打开终端，检查 npm 命令目录是否在 PATH 中。
- **安装目录不可写**：用户新增组件与草稿默认保存在 `~/.dsh-med/user-inventory`（可用 `DSH_MED_USER_INVENTORY` 覆盖）。若全局安装无权限，可在项目内本地安装并通过 `npx --no-install sagemed-cli` 使用：

```bash
npm install sagemed-cli
npx --no-install sagemed-cli search "PubMed" --limit 5
```

</details>

### 归集本地安装记录

批量生成前，在同一私有目录中为每批设置 `DSH_MED_USER_INVENTORY` 和 `DSH_MED_FORMAL_INVENTORY`，例如 `$PRIVATE/inventory` 和 `$PRIVATE/formal`。续跑时保持这两个路径不变。`create build` 会返回 `installation.file`，指向本轮新建组件通过验收后的[安装配置](schemas/paper-install.schema.json)。参见 [Python 依赖与复验](cli.zh.md#从-python-仓库生成-cli)。

下载已审阅的 Python 依赖时，安装器在独立暂存目录中校验文件大小和 SHA-256。校验失败会等文件关闭，清理本次创建的文件并返回错误。已有同名文件会保留。遇到重名、无写入权限或磁盘已满时，请检查暂存目录，网络重试无法解决这类问题。若 GitHub 发布文件的跳转目标与登记的资产不符，安装器会立即拒绝。

### 离线生态包

将完整生态包解压到用户可写的位置。插件安装使用其中的 `plugin/*.tgz`；独立运行 CLI 使用：

```bash
node "/path/to/ecosystem/dsh-med/dist/dsh-med.js" search "PubMed" --limit 5
```

用 `node <解压目录>/verify.mjs` 核对文件完整性。Windows 解压工具需支持长路径。

<details>
<summary>兼容性与运行环境</summary>

| 用法 | 运行时 |
| --- | --- |
| 工作台插件 | 青囊 0.1.5 支持 Desktop 自带的 Harness 0.2.2-alpha.2 至 0.2.3-alpha.4，以及 0.3.0-alpha.1 至 0.3.0-rc.2，使用原生工具注册表 |
| 独立 CLI 执行任务 | 使用相同版本的 DSH CLI 和 SDK，见[配置指南](metaharness.zh.md#开始使用) |

两者独立配置。CLI 的 `--runtime` 是 DSH 安装目录，不是组件目录。工作台安装可能从 npm 获取 js-yaml；创造和执行使用用户已配置的模型，外部组件按需连接服务。

自动验证已覆盖 Windows、Linux、macOS Intel 和 macOS Apple Silicon 的 CLI 构建、类型检查、离线/平台测试及组件在线安装、调用、重装和卸载。独立包构建与本地目录检索烟测也已在 Ubuntu、Windows 和 macOS 通过。隔离工作台界面验收在 Windows 完成，不声称每个操作系统都已完成桌面界面验收。评估组件质量另需[可选评估引擎](evaluate.zh.md)。

</details>

<details>
<summary>生态包内容</summary>

| 路径 | 内容 |
| --- | --- |
| `dsh-med/` | CLI、组件目录、生产依赖与公开的论文组件源码 |
| `plugin/` | 工作台安装包 |
| `release-manifest.json`、`SHA256SUMS` | 版本、来源、验证记录与文件校验值 |
| `LICENSES/` | 自有代码及第三方许可说明 |

组件目录与质量卡是随包快照。部分论文组件只包含公开源码和评估材料；显示 `inventory-required` 的条目还需安装材料。

</details>

<details>
<summary>开发者：从源码构建与打包</summary>

CLI 位于 `src/`，插件位于 `integrations/shusheng-qingnang/`。使用 pnpm 11.22.0：

```bash
pnpm install --frozen-lockfile
pnpm run build
node dist/dsh-med.js --help
```

`npm run release:prepare -- --out <尚不存在的绝对目录>` 生成本地生态包；该操作不发布包或修改 DSH Profile。旧命令 `dsh-med`、`biomed-forge` 和内部路径保留兼容。

本地交付论文插件时，给同一命令加 `--formal-inventory <原 Formal 集合的绝对路径>`。发行工具按论文插件清单核对原索引、制品和准入证据，在输出目录另生成 `paper-formal-transfer.tar.gz`。解包后可运行其中的 `verify.mjs`，再使用其中的 `formal-inventory/` 按 Entry ID 安装。工作台从当前 Profile 的 Formal 集合读取。交付包包含冻结的论文材料，适用于授权的本地交付。[正式集合安装指南](metaharness.zh.md#85接收并安装正式集合)

</details>

[CLI 使用指南](cli.zh.md) · [执行任务与复用智能体](metaharness.zh.md) · [许可证](licenses.md)

### 生成机制的未挂载对照

独立集成检查可通过 `runBaselineTask({prompt,responses})` 在同一 DSH SDK 的另一份临时 Profile 执行真实回合，该 Profile 未加载待测插件。启用路径仍由原 `runTask` 验收，实际基线会话及事件回放记录在同一安装检查回执中。
