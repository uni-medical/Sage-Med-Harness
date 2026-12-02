# 用户卡片质控工具包

这个目录装着从条目清单到用户卡片的整条质控流程：代码、固定输入（子标签分类表、以往的卡片审核、2026-11-20 交付的目录）和所需工具（语法解析器、DSH 技能加载检查、卡片字体）。使用者只需提供新组件的条目清单和自己的模型接口，运行一条命令，得到卡片、逐条目分数表、校验结果、合并后的完整目录和打包好的交付目录。可以用一键脚本 `./qc.sh`，也可以用命令行 `./csgate qc` 分步运行（见“两种用法”）。

## 需要的环境

- Linux x86_64（工具包中的语法解析器是 linux-x86_64 版本）
- Python 3.12，装好 `requirements.txt` 中的包
- Node.js 20 或更新（DSH 技能加载检查）
- git
- 网络：GitHub、npm、PyPI（拉取组件源码），以及填写的两个模型接口

## 运行

1. 安装 Python 包（只需一次）：

   ```bash
   python3.12 -m venv .venv
   .venv/bin/pip install -r requirements.txt
   ```

2. 在本目录中复制配置并填写：

   ```bash
   cp run.yaml my-run.yaml
   ```

   `my-run.yaml` 中只需填写开头一段：

   | 字段 | 填写 |
   |---|---|
   | `inventory` | 新组件的条目清单（见下文“输入”） |
   | `judge` | Judge 评分用的模型接口：`base_url`、`model`、`key_file`，可选 `proxy` |
   | `provider` | 命中复核、卡片审核、子标签映射用的模型接口，可与 `judge` 相同 |
   | `limits.request_cap` | 本次运行最多发出的模型请求数（含重试） |

   接口须兼容 OpenAI 的 `/chat/completions` 并支持 JSON 输出。密钥单独写在一个文件里，权限设为 600（`chmod 600 <文件>`），配置中只写文件路径。`judge` 只用于 Judge，不会改用 `provider`。

3. 先不发请求预跑，再正式运行：

   ```bash
   QC_PYTHON=.venv/bin/python ./qc.sh my-run.yaml --preview
   QC_PYTHON=.venv/bin/python ./qc.sh my-run.yaml
   ```

   两条命令都先检查配置、接口、密钥文件权限、git、node 和 Python 包，有问题时列出后停下。预跑会拉取组件源码，跑完不需要请求的环节，在第一个需要请求的环节停下，并写出需要多少次请求；据此确认 `request_cap` 后，去掉 `--preview` 正式运行。

## 两种用法

一键脚本 `./qc.sh` 与命令行 `./csgate qc` 运行同一套代码，结果相同，可以混用：例如先用一键脚本预跑，再用命令行续跑或只重做某个环节。两者都用 `QC_PYTHON` 指定 Python（不设时用 PATH 中的 `python3`），配置文件路径相对于执行命令时所在的目录。

**一键脚本**：检查配置与环境、跑完全部环节、打包交付，一条命令完成。

```bash
QC_PYTHON=.venv/bin/python ./qc.sh my-run.yaml --preview   # 不发请求
QC_PYTHON=.venv/bin/python ./qc.sh my-run.yaml             # 真实运行
```

**命令行**：分步运行，适合续跑、只跑到某个环节或另选交付目录。

```bash
export QC_PYTHON=.venv/bin/python
./csgate qc check --config my-run.yaml --tools                # 检查配置、接口、密钥文件与环境，不发请求
./csgate qc run --config my-run.yaml --fetch-sources          # 不发请求，到第一个需要请求的环节停下
./csgate qc run --config my-run.yaml --fetch-sources --live   # 发出模型请求，跑完全部环节
./csgate qc package --config my-run.yaml                      # 打包交付目录，默认写到 runs/my-run/delivery
```

| 命令 | 作用 |
|---|---|
| `./csgate qc check --config <配置> [--tools]` | 检查配置、两个接口块与密钥文件权限；加 `--tools` 时还检查 git、node 与 Python 包。不发请求，不显示密钥 |
| `./csgate qc run --config <配置> [--live] [--fetch-sources] [--until <环节>] [--stages <环节>…]` | 运行各环节。不加 `--live` 时不发模型请求；`--fetch-sources` 允许拉取缺失的组件源码；`--until` 只跑到该环节；`--stages` 只跑指定环节 |
| `./csgate qc package --config <配置> [--out <目录>] [--title <标题>]` | 把运行结果打包成交付目录 |

环节依次为 inventory、sources、static、hit-review、judge-input、evidence、judge、labels、card-review、taxonomy、cards、results。退出码 0 表示所选环节都已完成，2 表示运行停下，原因写在日志里。工具包中不用 `csgate qc init`：配置模板就是本目录的 `run.yaml`，复制一份填写即可。

## 输入：条目清单

格式同 `examples/inventory-example.json`（3 个仓库、14 个条目）：顶层 `entries[]`，每个条目带 `stable_id`、`type`、`source`（仓库与固定版本）、`installation`、`security_review` 等字段。清单由上游的目录采集工具生成，不需要手写。清单中只放新组件即可，`stable_id` 不能重复。

## 结果

都在 `runs/<配置文件名>/` 下：

| 路径 | 内容 |
|---|---|
| `delivery/` | 打包好的交付目录：README、卡片、逐条目分数表、样卡、校验、合并目录、请求台账与全部回复，`SHA256SUMS` |
| `11-cards/cards.jsonl`、`stats.json`、`samples/` | 新组件的用户卡片、统计、样卡 PNG |
| `12-results/entry-scores.tsv.gz` | 逐条目分数表 |
| `12-results/verification.json` | 零调用校验，有失败项时运行停下 |
| `12-results/merged/` | 新卡片并入 2026-11-20 交付后的完整目录 |
| `logs/pipeline.log` | 运行日志 |

卡片字段见 `security/docs/user-card-spec-20261112.md` 第 3 节。第一次运行拉取的源码存放在 `security/results/v2/`，之后的运行会复用。

## 模型请求

- 每个模型环节先跑 10 个单元，检查通过（返回的模型名与所填 `model` 完全一致、回复格式正确）后再跑其余。
- 请求数估算：命中复核约为新命中位置数 × 3（预跑时写出）；Judge 约为单元数的 1.03 倍；卡片审核约为单元数；子标签映射每个有新标签的功能大类最多 ⌈新标签数 / 30⌉ + 1 次。多工具 MCP 服务按工具计单元。
- 全部请求（含重试）计入 `request_cap`，单次运行不超过 100,000。

## 停下与续跑

运行停下时，日志中 `stopped:` 一行写明原因，处理方法见 `security/docs/entry-pipeline.md` 的“停下时怎么办”。处理后用同一条命令续跑（一键脚本或 `./csgate qc run` 都可以）：已完成的环节跳过，已有结果的请求不会重发。要重做某个环节，把 `runs/<配置文件名>/` 下该环节的目录移走后续跑。

同一个配置文件续跑时只能改 `limits`、`judge` 与 `provider`。换一份清单时另复制一个配置文件，结果目录按配置文件名区分。

## 工具包里有什么

| 路径 | 内容 | 来源 |
|---|---|---|
| `security/`、`llm-judge/` | 质控代码 | awesome-dsh-med-plugin，提交见 `SOURCE_COMMIT` |
| `baseline/taxonomy.json` | 子标签分类表 | 2026-11-20 交付 |
| `baseline/label-runs/` | 以往卡片审核给出的子标签，只保留子标签映射用到的字段 | 2026-11-12 至 11-19 的全量卡片审核 |
| `baseline/delivery-20261120/` | 已交付的 10,432 张卡片与逐条目分数表 | 2026-11-20 交付 |
| `vendor/tree-sitter-language-pack-cache/` | 锁定版本的语法解析器 | tree-sitter-language-pack 1.20.0 |
| `vendor/dsh-skill-loader/` | DSH 技能加载检查用到的文件 | deepseek-harness（MIT），提交见其中的 `HARNESS_COMMIT` |
| `vendor/fonts/` | 样卡字体 Noto Sans CJK SC 2.004 | SIL Open Font License 1.1 |
| `examples/inventory-example.json` | 条目清单示例 | 2026-11-23 试跑所用清单 |

每个部分的来源与哈希见 `BUILD.json`，全部文件的哈希见 `SHA256SUMS`（`sha256sum --check SHA256SUMS`）。

卡片内容来自自动扫描、模型评审与机器核对，未经人工或医学专家审核。
