# sagemed-cli 0.2.0

[Available on npm / 已发布到 npm](https://www.npmjs.com/package/sagemed-cli/v/0.2.0).

| Item / 项目 | Value / 值 |
| --- | --- |
| Package / 包 | `sagemed-cli@0.2.0` |
| Published / 发布日期 | 2026-12-02 |
| Publisher / 发布账号 | `wxxw` |
| CLI source / CLI 源码 | [`20e0894aaf55d6ea5faa002a8288e28f128098e1`](https://github.com/uni-medical/Sage-Med-Harness/commit/20e0894aaf55d6ea5faa002a8288e28f128098e1) |
| Runtime / 运行环境 | Node.js `>=24.9.0` |
| Archive / 发布包 | [`sagemed-cli-0.2.0.tgz`](https://registry.npmjs.org/sagemed-cli/-/sagemed-cli-0.2.0.tgz) |
| Archive bytes / 包大小（字节） | `32279887` |
| Archive files / 包内文件数 | `17475` |

SHA-256:

```text
50b0ec78267b1b70e5de2c1b13dea8177e6327e10c79c377a3c3c41929425350
```

## Install or upgrade / 安装或升级

```bash
npm install -g sagemed-cli@0.2.0
```

This command also upgrades an existing 0.1.0 installation. Both `sagemed-cli` and the compatibility command `dsh-med` are included. See [installation and paths](ecosystem-release.md#install-the-cli).

已有 0.1.0 时，使用同一命令升级。包内同时提供 `sagemed-cli` 与兼容命令 `dsh-med`。详见[安装与目录设置](ecosystem-release.zh.md#安装-cli)。

## Verified release checks / 实际发布验证

The published package was installed from npm into an isolated global prefix on Windows, using Node.js `24.19.0` and npm `11.4.1`. The registry integrity matched the approved archive above.

已在 Windows 上使用 Node.js `24.19.0`、npm `11.4.1`，从 npm 安装到隔离的临时全局目录；registry 完整性摘要与上述发布包一致。

| Command / 命令 | Observed result / 实际结果 |
| --- | --- |
| `npm view sagemed-cli version` | `0.2.0` at release / 发布时返回 `0.2.0` |
| `npm install -g sagemed-cli@0.2.0` with an isolated `--prefix` / 使用隔离目录 | Exit code `0` / 成功 |
| `sagemed-cli search "PubMed literature search" --limit 2` | `2` results, exit code `0` / 返回 2 条结果 |
| `dsh-med catalog validate` | `10,425 Entries`, exit code `0` / 校验通过 |

The original archive was published without rebuilding or modifying source files. These checks cover package installation, local catalog retrieval, and catalog validation. Configure the model and DSH runtime before running [agent tasks](../README.metaharness.zh.md#开始使用).

发布使用原始 tgz，未重新构建或修改源码。上述检查覆盖安装、本地目录检索和目录校验；执行 Agent 任务前仍需完成[模型与 DSH 运行时配置](../README.metaharness.zh.md#开始使用)。
