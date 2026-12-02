# 评估组件质量

`sagemed-cli evaluate` 为组件生成**六维分数、评分理由和证据**：风险披露、文档完备、接口一致性、可维护性、成本意识、医学相关性。

它面向组件作者与维护者。智能体的任务表现与持续改进见 [Meta Harness](../README.metaharness.zh.md#从执行到改进)。

## 环境与使用

准备组件清单、自己的模型接口，以及与 CLI 匹配的评估引擎。

**引擎版本**：当前 CLI 固定使用 [`dsh-med-qc-20261202-ecosystem.2.tar.gz`](https://github.com/uni-medical/Sage-Med-Harness/releases/download/qc-kit-20261202/dsh-med-qc-20261202-ecosystem.2.tar.gz)（约 25.3 MB，见 [qc-kit-20261202 发布页](https://github.com/uni-medical/Sage-Med-Harness/releases/tag/qc-kit-20261202)），需要 `sagemed-cli` 0.2.1 或更新版本。下载后请用 [引擎清单](../data/evaluation-kit.json) 中的 SHA-256 核对。

完整评估需要 **Linux x86_64、Python 3.12、Git 和 Node.js 24.9+**。Windows 用户在已配置好的 Linux/WSL 环境中运行。

### 1. 准备引擎

下载、核对并解压引擎包，进入其目录：

```bash
curl -LO https://github.com/uni-medical/Sage-Med-Harness/releases/download/qc-kit-20261202/dsh-med-qc-20261202-ecosystem.2.tar.gz
sha256sum dsh-med-qc-20261202-ecosystem.2.tar.gz   # 7676e33cf5e5962cd69730d19004db0fa563641b91902867aa38d21062d5216c
tar -xzf dsh-med-qc-20261202-ecosystem.2.tar.gz
cd dsh-med-qc-20261202-ecosystem.2
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
export SAGEMED_EVALUATION_KIT="$(pwd)"
export SAGEMED_EVALUATION_PYTHON="$(pwd)/.venv/bin/python"
```

### 2. 填写配置

```bash
sagemed-cli evaluate init ./my-evaluation
```

在生成的 `my-evaluation/run.yaml` 中填写 `inventory`（组件清单）、`judge` 与 `provider`（模型配置）、`limits.request_cap`（请求次数上限）。密钥保存在本机独立文件，权限设为 `600`，配置仅引用路径。

### 3. 检查并评分

```bash
sagemed-cli evaluate check --config ./my-evaluation/run.yaml --tools
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

`check` 检查配置与环境；`run` 执行评分并输出进度。`--live` 允许调用模型，可能产生费用；`--fetch-sources` 允许下载缺失源码。请求次数上限不等于金额预算。

### 4. 导出结果

```bash
sagemed-cli evaluate package --config ./my-evaluation/run.yaml
```

按命令回执查看质量卡、证据和结果包。结果不会自动写回组件目录；组件质量分数也不等于医学或临床有效性验证。

## 继续运行与可选操作

| 需求 | 做法 |
| --- | --- |
| 中断后继续 | 复用同一配置运行 `evaluate run` |
| 仅做静态检查 | `evaluate run --config run.yaml --until static --fetch-sources` |
| 使用另一个匹配引擎目录 | 添加 `--kit DIR`，或设置 `SAGEMED_EVALUATION_KIT` |
| 评估论文生成的组件 | 先按[清单转换说明](evaluation-reference.md#论文生成的组件)生成输入 |

完整参数见 `sagemed-cli evaluate --help`。[引擎来源、许可与验证记录](evaluation-reference.md#来源许可与验收)
