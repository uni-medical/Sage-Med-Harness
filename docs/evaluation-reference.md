# 组件评估参考 / Evaluation reference

[中文使用指南](ecosystem-qc.zh.md) · [English guide](ecosystem-qc.md)

本页供需要转换论文组件清单或核对引擎来源的维护者使用。

## 论文生成的组件

先用生态包 `verify.mjs` 核对公开文件，再在 QC 目录转换清单：

```bash
sagemed-cli evaluate convert-paper \
  --paper-inventory /path/to/dsh-med/data/paper-plugin-inventory.json \
  --formal-inventory /path/to/dsh-med/data/formal-inventory \
  --published-subset --output paper-plugins.json
```

将配置的 `inventory` 指向 `paper-plugins.json`。转换默认使用同一引擎的源码缓存，与后续 `run` 衔接；自定义 `--cache-root` 用于独立转换，现有评分流程不会自动读取任意外部缓存。公开子集缺少冻结论文材料和完整制品，无法重算完整 artifact 摘要。结果保留限制，不伪装为当前环境已安装或准入通过。已有完整 Formal 集合时不要加 `--published-subset`。

## 来源、许可与验收

`integrate` 基线为 `828a358c62007fedf596d083fb254c8c04834e67`；原 QC 为 `b327789ef8c5ff6e0185dd224305cae2ebd88365`；论文路径来自质控分支 `cf9572b2b63e7a6efd76bcedb3dd633af8253eb6`，另含少量本地边界修复。来源分开记录在 `SOURCE_COMMITS.json`，不说成同一版本。

原版确实缺转换器，全量语法压缩包的许可告知覆盖也未确认。整合版原样保留实际所需的五种语法库，附八份核对过来源和摘要的许可文本；范围见 `LICENSES/parsers/manifest.json`，不覆盖移除的全量包。仓库自有代码 CC0，DeepSeek/npm/字体等告知各自适用，不改为青囊插件 MIT。

已记录离线转换和下游检查；完整 Linux 原生解析与模型评分尚待验收。

---

## Paper input

Verify ecosystem files using `verify.mjs`, then run from the QC directory:

```bash
sagemed-cli evaluate convert-paper \
  --paper-inventory /path/to/dsh-med/data/paper-plugin-inventory.json \
  --formal-inventory /path/to/dsh-med/data/formal-inventory \
  --published-subset --output paper-plugins.json
```

Use the result as the configuration's inventory. Keep the default same-engine source cache for subsequent runs; a custom `--cache-root` serves standalone conversion and is not automatically discovered by the existing evaluation pipeline. The public subset lacks frozen paper material/full artifacts, so the complete artifact digest cannot be recomputed. Do not use subset mode with a complete Formal inventory or equate conversion with installation/admission/scientific validation.

## Provenance and checks

Integrate baseline: `828a358c62007fedf596d083fb254c8c04834e67`; original QC: `b327789ef8c5ff6e0185dd224305cae2ebd88365`; QC paper path: `cf9572b2b63e7a6efd76bcedb3dd633af8253eb6`, plus small local fixes. `SOURCE_COMMITS.json` keeps these identities distinct.

The original asset lacks the converter and does not establish complete license coverage for the whole-language bundle. The derivative retains five fixed QC grammar libraries with eight verified license texts, revisions and binary hashes in `LICENSES/parsers/manifest.json`; the unused 371-grammar bundle is omitted. The notice manifest does not cover the omitted bundle. First-party CC0 and existing third-party notices retain their own scopes, independently of plugin MIT.

Offline conversion and downstream checks are recorded. Full native Linux parsing and model scoring remain to be validated.
