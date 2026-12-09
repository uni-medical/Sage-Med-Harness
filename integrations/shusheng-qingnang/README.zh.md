<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 书生·青囊（`sagemed-harness`）

`sagemed-harness` · 版本以安装包内 `package.json` 为准

Sage Med-Harness 的 DSH 插件工作台。从任务出发，在「我的智能体」中搜索、使用或创造医学智能体：提出需求 → 生成 Preset/bundle → 安装 → 在当前对话试用 → 确认保存。只有明确选择优化时才进入同批任务比较；未评测不妨碍保存，但不能宣称效果已验证。

## 功能

- **创造**：调度者 `qingnang-creator:medical-create` 复用原生会话、Agent 循环、模型、工具和权限；候选由真实 `package.json` 与 `cordis.patch.yml` 组成，可含工具源码和固定依赖。
- **使用**：生成并安装后，在当前对话用 `run_task` 调用；任务结果返回当前对话，反馈可用于提出下一候选。普通使用不等于配对评测。
- **优化**：明确选择后默认最多 3 次候选尝试；固定比较任务、模型与评价规则，按问题归因修改相关部分，没有持续提升时按所选停止规则结束。
- **保存**：`publish` 请求保存确认，用户点击后才加入「我的智能体」。
- **生态**：通过 `med_cli` 复用 SageMed CLI 的原命令；组件目录、能力星图与质量卡可离线浏览。按任务选中的 Skill、受支持的 CLI 和 npm/PyPI stdio MCP 可装配进智能体，在当前对话试用。[查看接入与验证方式](docs/medical-creator.md#装配生态组件)。
- **材料**：显式传入文本或二进制文件，保存哈希与原始输入快照；修改版本可关联任务反馈。

完整说明、最小案例与限制见 [medical-creator.md](docs/medical-creator.md)。

## 运行要求

- Node.js >= 24.9
- DSH Harness >= 0.2.2-alpha.2, < 0.2.3-0（已实测 `0.2.2-alpha.2` 与 `0.2.2-rc.5`；暂不支持 `0.2.3-alpha`）
- standalone 发行包已内置 CLI 与组件目录，安装后无需额外配置即可搜索。
- 使用外部 CLI 目录时，在插件 `config` 中设置 `catalogDir`（目录查询）和 `ecosystemDir`（`med_cli`）；只填一个时两者共用。目录须包含已构建的 `dist/bin/sagemed-cli.js` 及同版本数据，修改配置后重新加载插件。缺少配置时返回 `DSH_MED_CLI_UNAVAILABLE`，不会自动克隆仓库或安装依赖。
- `ecosystemInstallTimeoutMs` 设置单次实际安装的时限（毫秒，默认 1800000，范围 1000–3600000）；检索、安装预检和 dry-run 使用 `ecosystemTimeoutMs`（默认 300000）。

## 安装

DSH Desktop：打开 **Plugins → Add plugin**，输入包名 `sagemed-harness` 并安装；DSH Web / CLI：`dsh plugin --profile web add sagemed-harness`。也可以在同一位置输入本地 `.tgz` 的绝对路径安装。装好后打开侧边栏的「Sage Med-Harness」工作台。实际安装结果和原生服务缺项都会显示。在另一台电脑上安装及 `config` 示例见 [安装说明](docs/install.md)；同仓库构建与发行目录见 [生态发行说明](docs/ecosystem-release.md)。

```sh
# 在本目录安装锁定的依赖并打包
npm ci --ignore-scripts --legacy-peer-deps
npm pack --ignore-scripts
```

## 版本说明

各版本的变更与验证边界见 `docs/release-*.md`，例如 [0.9.9](docs/release-0.9.9.md)、[0.9.0](docs/release-0.9.0.md)。验证记录只代表对应版本；安装、任务试用、同批比较与医学验证分别记录。任意插件代码或 Shell 不具备进程级隔离保证，Host/UI 扩展须在独立 Profile 中验证。

## 许可

插件自有代码和文档为 [MIT](LICENSE)，署名 DSH-Med contributors。根仓库的 CLI 与目录为 CC0-1.0。DeepSeek 技能、Acorn 和目录元数据的原许可见 [NOTICE](NOTICE)；组件目录记录不改变第三方组件的许可或服务条件。
