# DSH-Med 组件质控工具包

这是 `qc-kit-20261125` 的本地整合候选版，继续使用原 `qc.sh` 与 `csgate qc`。新增论文插件清单输入，以及生成插件的声明、结构和测试证据识别；普通 Skill、MCP、CLI 清单沿用原流程。原版说明保存在 `UPSTREAM-README.md`。

## 环境与首次使用

需要 Linux x86_64、Python 3.12、git、Node.js >=20.19.0（推荐 24.9+），以及访问组件源码站点和用户自己的模型接口。Python 依赖须安装；工具包不包含 Python/Node 运行时。

```bash
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp run.yaml my-run.yaml
```

按配置模板填写 `inventory`、`judge`、`provider` 和 `limits.request_cap`。模型密钥放在本机独立文件，权限为 600；配置只写文件路径。两个模型角色可以使用同一接口，费用与请求上限由使用者管理。

```bash
export QC_PYTHON=.venv/bin/python
./csgate qc check --config my-run.yaml --tools
./qc.sh my-run.yaml --preview
./qc.sh my-run.yaml
```

`--preview` 不发模型请求，但可联网获取源码，并执行非模型环节；真实运行会调用配置的模型。分步运行、续跑、阶段选择和交付格式沿用原版说明：`csgate qc check / run / package`。结果在 `runs/<配置文件名>/`，包括卡片、分数表、校验、合并目录、请求记录和交付目录。不会自动改写 DSH-Med 目录或晋级 Formal。

## 论文生成的组件

普通条目清单按原版格式使用。对 DSH-Med 导出的 `dsh-med-paper-plugin-inventory-v1` 清单，先转换成 QC 可读取的清单；先运行生态包自带的 `verify.mjs` 检查文件完整性。

```bash
PYTHONPATH=security/src .venv/bin/python security/scripts/convert_paper_plugin_inventory.py \
  --paper-inventory /path/to/dsh-med/data/paper-plugin-inventory.json \
  --formal-inventory /path/to/dsh-med/data/formal-inventory \
  --published-subset --output paper-plugins.json
```

然后将 `my-run.yaml` 的 `inventory` 指向 `paper-plugins.json`。转换只校验文件并准备固定源码快照，不执行被检查的插件或请求模型。

`--published-subset` 用于公开源码/QC/回执子集；缺少冻结论文材料和完整安装制品，因此无法重算完整 artifact 摘要。转换结果保留这个限制，不能称为当前环境已安装或已通过完整准入。已有完整 Formal 目录时不使用这个选项。转换后继续由原质控流程处理，不另建一套评分逻辑。

## 来源、许可与支持范围

- 原 QC 源码：`b327789ef8c5ff6e0185dd224305cae2ebd88365`。
- 论文输入及下游识别：`cf9572b2b63e7a6efd76bcedb3dd633af8253eb6`，另有少量路径、缓存、重复身份和输出保护修复。
- 运行入口、基线卡片、模型评分规则及成本规则沿用原包；没有新增公开 CLI 或模型依赖。
- 保留 QC 实际使用范围内的 Go、JavaScript、Rust、TSX、TypeScript 五个固定语法库和完整性锁；不再附带未使用的 371 语法压缩包。
- 仓库自有代码为 CC0，原 DeepSeek/npm/字体告知保持；新增解析器、语法库及运行时许可原文与固定来源、二进制摘要见 `LICENSES/parsers/manifest.json`。
- `SOURCE_COMMITS.json` 和 `BUILD.json` 区分原制品、上游增量、本地修复及移除内容；`SOURCE_COMMIT` 仍是原包基线，不代表全部新增文件。

本候选仅记录实际完成的离线检查。Linux 原生解析器导入、完整 QC 流程、真实模型评分与医学有效性须分别验收；打包或校验通过不代表这些环节通过。普通青囊用户无需安装此可选工具包。
