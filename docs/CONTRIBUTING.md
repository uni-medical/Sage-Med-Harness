# Contributing / 贡献指南

Keep submissions small and evidence-based. Each pull request should add or update one installable entry under `data/plugins/`. A remote search result is only a discovery candidate; it must not be copied into the trusted catalog without review.

提交应尽量小，并给出可核查证据。每个 PR 只新增或更新 `data/plugins/` 中的一个可安装条目。远端搜索结果只是发现候选，未经核查不能直接进入受信 catalog。

## Before submitting / 提交前

1. Confirm a concrete DSH installation or mounting path.
2. Confirm that the capability is materially medical, healthcare, or biomedical.
3. Pin a full 40-character Git commit; branches and tags are not catalog identities.
4. Inspect the source relevant to network, filesystem, credentials, telemetry, and patient-data handling.
5. Record only the verification level actually completed. Source review is not runtime verification.
6. Do not submit arbitrary shell commands. Installation must be represented by structured fields accepted by the schema.

1. 确认项目有明确的 DSH 安装或挂载路径。
2. 确认能力与医学、医疗或生物医学有实质关系。
3. 固定完整 40 位 Git commit；分支和 tag 不能作为 catalog 身份。
4. 检查与网络、文件系统、凭据、遥测和患者数据处理有关的源码。
5. 只记录实际完成的核查等级；源码核查不等于运行时验证。
6. 不提交任意 shell 命令；安装方式必须由 schema 允许的结构化字段表示。

## Entry format / 条目格式

Name the file `data/plugins/<owner>__<repo>.yml`:

```yaml
schema_version: 1
id: dsh-plugin:owner/repo
type: dsh-plugin
name: owner/repo
category: literature-evidence
description:
  en: One factual sentence.
  zh: 一句可核查的中文描述。
source:
  repository: https://github.com/owner/repo
  revision: 0123456789012345678901234567890123456789
install:
  kind: dsh-plugin
  specifier: github:owner/repo#0123456789012345678901234567890123456789
  profile: web
verification:
  status: source-reviewed
  checked_at: 'YYYY-MM-DD'
  runtime_tested: false
  evidence:
    - package.json declares dsh.bundle.patch.
```

Run the type check, build and catalog validator before submitting:

```sh
pnpm run typecheck
pnpm run build
node dist/bin/sagemed-cli-dev.js catalog validate
```

## Verification states / 核查状态

- `listed`: identity, fixed revision, install shape, and biomedical relevance checked.
- `source-reviewed`: bundle, patch, entrypoint, and sensitive data paths inspected.
- `runtime-tested`: installed and exercised on a recorded DSH version; include reproducible evidence.

- `listed`：已核对身份、固定 revision、安装形态和生物医学相关性。
- `source-reviewed`：已检查 Bundle、patch、入口和敏感数据路径。
- `runtime-tested`：已在明确记录的 DSH 版本中安装并运行；必须附可复现实证。

固定的 MCP 启动参数由本地规划测试覆盖。需要同时检查真实的 GitHub 清单时，构建后单独运行 `DSH_MED_TEST_GITHUB_PLANS=1 node --import tsx --test --test-name-pattern='fixed launch args' cli/tests/test-install-overhaul-step1.mjs`。此项会读取固定提交上的清单与入口源码，记录运行环境与结果，和离线单测分开报告。

## Medical safety / 医学安全

Do not describe a component as clinically validated, safe, diagnostic, or treatment-grade without direct evidence. Disclose whether it can receive PHI, where data is sent, and whether outputs are intended only for research or decision support.

没有直接证据时，不要把组件描述为“临床验证”“安全”“可诊断”或“治疗级”。必须说明它是否可能接收受保护健康信息、数据发往何处，以及输出是否仅用于研究或辅助决策。
