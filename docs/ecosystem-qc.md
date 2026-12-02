# Evaluate component quality

`sagemed-cli evaluate` produces **scores, reasons, and evidence** across six dimensions: risk disclosure, documentation completeness, interface consistency, maintainability, cost awareness, and medical relevance.

This workflow is for component authors and maintainers. For agent task performance and iterative improvement, see [Meta Harness (中文)](../README.metaharness.zh.md#从执行到改进).

## Environment and setup

Prepare a component inventory, your model connection, and an evaluation engine matching the CLI.

**Engine version:** the CLI pins [`dsh-med-qc-20261202-ecosystem.2.tar.gz`](https://github.com/uni-medical/Sage-Med-Harness/releases/download/qc-kit-20261202/dsh-med-qc-20261202-ecosystem.2.tar.gz) (~25.3 MB, from the [qc-kit-20261202 release](https://github.com/uni-medical/Sage-Med-Harness/releases/tag/qc-kit-20261202)); `sagemed-cli` 0.2.1 or later is required. Check the download against the SHA-256 in the [engine manifest](../data/evaluation-kit.json).

Full evaluation requires **Linux x86_64, Python 3.12, Git, and Node.js 24.9+**. Windows users need a configured Linux/WSL environment.

### 1. Prepare the engine

Download, verify and extract the engine, then enter its directory:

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

### 2. Configure the run

```bash
sagemed-cli evaluate init ./my-evaluation
```

Fill in `inventory` (components), `judge` and `provider` (model configuration), and `limits.request_cap` in `my-evaluation/run.yaml`. Keep keys in separate local files with mode `600`; reference their paths in the configuration.

### 3. Check and score

```bash
sagemed-cli evaluate check --config ./my-evaluation/run.yaml --tools
sagemed-cli evaluate run --config ./my-evaluation/run.yaml --live --fetch-sources
```

`check` verifies configuration and the environment. `run` performs scoring and streams progress. `--live` allows model calls, which may incur costs; `--fetch-sources` allows missing source downloads. A request cap is not a currency budget.

### 4. Export results

```bash
sagemed-cli evaluate package --config ./my-evaluation/run.yaml
```

Use the output paths reported by the command to find quality cards, evidence, and the result package. Results are not automatically written to the catalog. Component quality scores do not establish medical or clinical validity.

## Resume and optional operations

| Need | Action |
| --- | --- |
| Resume an interrupted run | Run `evaluate run` again with the same configuration |
| Static checks only | `evaluate run --config run.yaml --until static --fetch-sources` |
| Select another matching engine directory | Add `--kit DIR` or set `SAGEMED_EVALUATION_KIT` |
| Evaluate components generated from papers | Follow the [inventory conversion instructions](evaluation-reference.md#paper-input) first |

Run `sagemed-cli evaluate --help` for all options. [Engine provenance, licensing, and verification](evaluation-reference.md#provenance-and-checks)
