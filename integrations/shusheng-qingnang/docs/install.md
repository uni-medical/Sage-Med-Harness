# 安装书生·青囊

## 一份生态发行包

青囊 0.1.5 支持 Harness 0.2.2-alpha.2 至 0.2.3-alpha.4，以及 0.3.0-alpha.1 至 0.3.0-rc.2。Desktop 和 Harness 使用不同的版本号。独立运行 Harness 从 0.2.3-alpha.2 起需要 Node.js `^24.22.3 || >=26.13.1`，更早的兼容版本需要 Node.js 24.9 以上。

Desktop 0.13.2、0.14.1、0.15.0、0.15.1 分别对应 Harness 0.2.2-alpha.2、0.2.2-rc.5、0.2.3-alpha.3、0.2.3-alpha.4。在工作台选择原生工具注册表。PTC 只展示 `run_code`，无法核对逐项工具和权限，青囊会停止执行。旧版生成的包保留原兼容范围，升级宿主后如遇拒装，请重新导出并预检。不要使用版本豁免强装。

使用 DSH Desktop 的插件管理器安装 `sagemed-harness-0.1.5.tgz`。独立包已内置命令行和组件目录，默认无需指定外部路径。看到 `restart-required` 时，先结束当前任务，再重启同一个 Profile。打开工作台，点击「新任务」即可使用新版调度逻辑。

独立包不包含模型、凭据或第三方 MCP 和 Python 运行环境。部分组件首次安装时需要联网。仅使用独立的生态发行目录或自行开发 CLI 时，才需要下面的配置。

## 配置同包 CLI

在已安装的 `qingnang-creator` 插件行编辑 **config**，不要重复插入插件行。把下面路径替换为解压后实际的 `dsh-med` 目录，不是源码的插件子目录：

```yaml
catalogDir: "<absolute-path-to-dsh-med>"
ecosystemDir: "<absolute-path-to-dsh-med>"
ecosystemTimeoutMs: 300000
ecosystemInstallTimeoutMs: 1800000
```

`catalogDir` 用于目录和能力检索，`ecosystemDir` 用于 `med_cli`。只设置一个时两者共用，分别设置时仍支持各自独立。目录必须包含 `dist/dsh-med.js` 及同发行版本的其他 `dist` 模块、数据和依赖；不要只复制单个 JS。修改配置后按 Host 要求重新加载插件。

未配置 CLI 时仍可浏览内嵌组件目录，并显示具体配置说明。插件不会自动克隆仓库、修改 Host 的环境变量或安装陌生组件。入口存在只代表文件就绪，不等于业务接口或医学效果验证。

## 从同一源码构建

已有这个仓库时不必再次 clone。在仓库根按根 README 使用锁文件安装依赖并构建 CLI，再到 `integrations/shusheng-qingnang` 安装插件依赖、测试和打包。根构建命令、完整生态打包入口与发行文件校验以根发行文档为准。

开发配置中的 `catalogDir` / `ecosystemDir` 指向**该仓库根目录**（包含 `dist/dsh-med.js`），运行时的 Candidate、Formal、策略和回执仍放在当前 Profile 的插件工作区。不同 Profile 不借用进程继承的其他 Formal 库存。

## 首次检查与密钥

先在组件生态确认离线目录，再在能力星图发起任务检索。缺少 CLI 时应看到 `catalogDir / ecosystemDir` 与 `dist/dsh-med.js` 的指引；在本地补齐构建后可重试。

需要 API 密钥的组件通过插件原生配置卡填写，不放进聊天、bundle 或发行目录。填写密钥、批准付费运行、组件安装与真实业务验证分别记录。模型由 DSH 配置；插件不自动保存生成的医学智能体，仍由用户明确点击保存。

插件自有代码为 MIT；根 DSH-Med 为 CC0-1.0。第三方通知见 [NOTICE](../NOTICE)，上游组件保留各自许可与服务条件。
