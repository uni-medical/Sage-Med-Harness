<p>
  <a href="README.md"><img src="https://img.shields.io/badge/Language-English-426f9b?style=flat-square" alt="English" /></a>
  <img src="https://img.shields.io/badge/%E5%BD%93%E5%89%8D%E8%AF%AD%E8%A8%80-%E4%B8%AD%E6%96%87-2f6f5e?style=flat-square" alt="中文" />
</p>

# 可选 DSH-Med QC 质检包（QC Kit）

本集成面向组件作者提供可选的 QC 质检包。公开入口仍为 `sagemed-cli evaluate`，直接复用既有评分后端，不新增第二套 CLI 后端，也不会自动安装依赖或启动评测。

- [中文指南](../../docs/evaluate.zh.md)
- [英文指南](../../docs/evaluate.md)
- [已发布质检包](https://github.com/uni-medical/Sage-Med-Harness/releases/tag/qc-kit-20261202)：`dsh-med-qc-20261202-ecosystem.2.tar.gz`，25,332,126 字节
- SHA256：`7676e33cf5e5962cd69730d19004db0fa563641b91902867aa38d21062d5216c`
- `prepare.py` 可从私有仓库保留的原始 `qc-kit-20261125` 归档按字节完全重建该包，并将示例清单中的维护者本机路径替换为等长占位符
- 原始基底：`qc-kit-20261125`，源码提交 `b327789ef8c5ff6e0185dd224305cae2ebd88365`
- 转换器与下游源码修订：`cf9572b2b63e7a6efd76bcedb3dd633af8253eb6`
- [精确可选发行描述](release.json)、[质检包说明](README-kit.md)、[上游来源记录](upstream-source.json)、[解析器许可声明](notices/manifest.json)

运行环境建议为 Linux x86_64、Python 3.12 与 git。内置 Node 依赖要求 `>=20.19.0`，推荐 Node 24.9+。使用前需安装质检包的 Python 依赖；凭据仅保存在本地，真实模型评测需使用用户自行配置的服务与请求预算。

原始下载包保持按字节不变。集成候选版加入了六个固定提交的自研模块：论文清单转换器、声明辅助模块以及四个消费端。本地修正拒绝歧义标识、不安全链接/路径与冲突的输出根目录，并支持在 Windows 上安全替换已有输出目录。随源码附带两份离线测试文件；上游测试夹具在 Windows 上显式写入 LF 字节。未重写任何评分后端。

`prepare.py` 是仅限维护者使用的纯标准库打包脚本：校验原始归档、应用记录的覆盖层、保留原有声明、为保留的五个解析器库补充八份上游许可文本，并移除未使用的全语言包。它拒绝写入已存在的输出目录，且永不执行组件代码或 QC 流程。默认生态发行包仅包含可选发行描述与文档指南，不包含该质检包本体或其依赖。

源码/QC 存在性、完整性、QC 运行能力、Formal 准入与科学有效性属于彼此独立的声明。离线测试已通过（因权限限制在 Windows 上跳过了 5 项符号链接用例）；原生 Linux 解析与完整 QC/模型运行尚未执行。未改动的原始全语言包中更广泛的许可声明覆盖仍待核查，本集成候选版的审查结论仅适用于其保留的代码范围。
