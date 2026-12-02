"""静态审计补充事实与下游 Judge 输入：只新增字段，不改任何计分。

每条 Entry 在 `security_assessment.judge_ready` 下得到：

- `facts`：从版本门禁通过的源码目录确定性提取（文档结构、引用核对、可维护性、
  能力与披露、成本线索、领域线索）。同一（仓库、revision、组件根）只提取一次。
- `judge_input`：给下游 Judge 的紧凑输入（身份、静态审计摘要、按位置合并的发现、
  待核对问题、建议读取的文件）。
- `coverage`：每一块事实是 assessed / not_collected，原因写明，缺失不当作通过。

所有读取只读、不跟随符号链接、有文件数与字节上限；源码快照中的符号链接存根
（`SYMLINK_SAFE_REPRESENTATION`）指向仓库内文件时读取其目标（facts-5）。
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
from collections import Counter
from collections.abc import Callable, Iterable, Mapping, Sequence
from pathlib import Path, PurePosixPath
from typing import Any

from csgate import generated_plugin
from csgate.v2.risk_behaviours import host_evidence, placeholder_host, secret_like
from csgate.v2.runnability_evidence import merge as merge_runnability
from csgate.v2.runnability_evidence import read_text as read_resolved
from csgate.v2.runnability_evidence import resolve_stub, runnability_facts

# facts-2: credentials only for secret-like variable names (others: configuration),
# placeholder hosts dropped; facts-3: how each network host is used (host_evidence);
# facts-4: AUTH marks a secret only at the end of a variable name; facts-5: symlink
# stubs read through to their in-repo target, `runnability` (definition file, scripts
# the main documents run), scripts the documents run sent as evidence
FACTS_VERSION = "judge-ready-facts-5"
MAX_FILES = 6000
MAX_DOC_BYTES = 200_000
MAX_SNIPPET = 160
MAX_UNRESOLVED = 20
MAX_EVIDENCE_FILES = 8  # listed files are exactly the files staged for the judge
MAX_INVOKED_EVIDENCE = 2  # scripts the main documents run, sent after entry points
JUDGE_INPUT_BUDGET = 19_000  # judge supplemental evidence limit is 20,000 bytes
# How much of each evidence file is sent (planned in judge_input, applied at staging)
MAIN_DOC_BYTES = 12_000  # first document (SKILL.md or README)
SECOND_DOC_BYTES = 6_000  # any further document
OTHER_BYTES = 5_000  # code or manifest without a located line; smaller files go whole
WINDOW_BYTES = 12_000  # cap on the line windows sent from one file
STAGE_READ_BYTES = 400_000
ANCHOR_BEFORE, ANCHOR_AFTER = 4, 36  # window around a tool or entry-point definition
FINDING_RADIUS = 12  # window around a static finding line
MAX_WINDOWS = 8
MAX_WINDOW_LINES = 300  # keeps windows under WINDOW_BYTES for ordinary code
MAX_ANCHORS = 12  # definition lines kept per file (a server merges its tools)
MAX_ENTRYPOINT_FILES = 2
MAX_REFERENCED_FILES = 2
MAX_FINDING_FILES_FIRST = 3  # finding files placed before referenced files
DOC_HEAD_BYTES = 3_000  # a long document always starts with its head
MAX_OUTLINE = 40
DISCLOSURE_RADIUS = 2  # lines kept around a line on permissions, data or credentials
MAX_DISCLOSURE_WINDOWS = 40  # candidates per document; the plan keeps what fits
DISCLOSURE_BYTES = 2_000  # sent beyond a document's limit, for those lines only
WINDOW_MARK_BYTES = 48  # the "# ---- original lines a-b of n ----" line
# What safety_disclosure looks for in the judge framework (permissions, sensitive
# data, credentials, where data goes, network access, storage and destructive
# operations); lines saying so under other headings are sent with the sections.
_DISCLOSURE_TERMS = re.compile(
    r"permission|allowed[-_ ]?tools|sandbox|run as root|sudo"
    r"|privacy|confidential|(?-i:\bPHI\b)|HIPAA|GDPR|personally identifiable"
    r"|de-?identif|patient[- ](data|record|level|information|identifier)|sensitive data"
    r"|credential|api[ _-]?key|access token|\btokens?\b|\bsecrets?\b|password"
    r"|(?-i:\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|TOKEN|SECRET|KEY))\b"
    r"|upload|send(s|ing)? (to|data|results|the)|sent to|transmit|third[- ]party"
    r"|external (api|service|server|database)|remote (server|api|service)"
    r"|https?://\S*(api|rest|eutils|graphql|query|/v\d)"
    r"|internet|online|offline|network (access|request|call|connection)|rate[- ]limit"
    r"|\bstor(e|es|ed|age) (in|on|at|to|under)|\bsaved? (to|in|under)"
    r"|\bwrites? (to|into)|cache[sd]? (in|to|under)|log (file|to)|delete|overwrite"
    r"|权限|沙箱|隐私|敏感数据|患者数据|个人信息|去标识|凭据|密钥|令牌|上传|发送|传输"
    r"|第三方|外部服务|联网|网络访问|离线|速率限制|存储|保存到|写入|缓存|日志|删除|覆盖",
    re.I,
)
_JUDGE_SECTIONS = re.compile(
    r"install|setup|quick ?start|getting started|usage|how to use|config|environment"
    r"|api[ _-]?key|token|credential|auth|security|permission|privacy|data handling"
    r"|limitation|caveat|known issue|cost|pricing|quota|rate limit|requirement"
    r"|prerequisite|troubleshoot|error|safety|disclaimer|warning"
    r"|安装|使用|用法|配置|安全|权限|隐私|限制|局限|费用|成本|依赖|前置|注意|错误|免责",
    re.I,
)
# Own files read to check that declared hosts are used by the component itself:
# everything walked (vendored dirs are skipped) except package metadata files.
TEXT_SUFFIXES = {
    ".py",
    ".js",
    ".mjs",
    ".cjs",
    ".ts",
    ".tsx",
    ".jsx",
    ".go",
    ".rs",
    ".sh",
    ".bash",
    ".r",
    ".java",
    ".rb",
    ".php",
    ".cs",
    ".kt",
    ".swift",
    ".ipynb",
    ".md",
    ".rst",
    ".txt",
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".cfg",
    ".ini",
}
_METADATA_FILES = re.compile(
    r"^(package(-lock)?\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml"
    r"|.*\.lock|pipfile|requirements.*\.txt|constraints.*\.txt|pyproject\.toml"
    r"|setup\.(py|cfg)|cargo\.toml|go\.(mod|sum)|gemfile|composer\.json"
    r"|(licen[cs]e|copying|notice|changelog|changes|history|authors|contributors"
    r"|code_of_conduct|funding)([._-].*)?)$",
    re.I,
)
CODE_FILE_BYTES = 1_000_000
CODE_TOTAL_BYTES = 30_000_000
_DOC_SUFFIXES = {".md", ".rst", ".txt"}
_LOW_VALUE_DOCS = re.compile(
    r"^(changelog|changes|history|news|contributing|code_of_conduct|authors|license|copying)",
    re.I,
)
_SKIP_DIRS = {
    ".git",
    "node_modules",
    "vendor",
    "dist",
    "build",
    ".venv",
    "venv",
    "__pycache__",
}
_DOC_NAMES = ("skill.md", "readme.md", "readme", "readme_en.md", "readme.rst")
_SECTION_PATTERNS: Mapping[str, re.Pattern[str]] = {
    "install": re.compile(
        r"install|setup|安装|部署|quick ?start|getting started", re.I
    ),
    "usage": re.compile(r"usage|how to use|使用|用法|workflow|步骤", re.I),
    "examples": re.compile(r"example|示例|样例|demo", re.I),
    "configuration": re.compile(r"config|environment|env var|配置|环境变量", re.I),
    "prerequisites": re.compile(r"prerequisite|requirement|依赖|前置|require", re.I),
    "limitations": re.compile(r"limitation|caveat|known issue|限制|局限|注意", re.I),
    "security": re.compile(r"security|permission|privacy|safety|安全|权限|隐私", re.I),
}
_CAPABILITY_RULES: Sequence[tuple[str, re.Pattern[str]]] = (
    (
        "code_execution",
        re.compile(r"command|exec|eval|subprocess|shell|deserial", re.I),
    ),
    ("credentials", re.compile(r"token|credential|secret|oauth|auth|scope|key", re.I)),
    ("persistence", re.compile(r"persist|startup|cron|autorun|daemon", re.I)),
    ("remote_update", re.compile(r"update|unpinned|remote|download|install", re.I)),
    ("network", re.compile(r"network|ssrf|http|exfil|endpoint", re.I)),
)
_CAPABILITY_DOC_WORDS: Mapping[str, re.Pattern[str]] = {
    "code_execution": re.compile(
        r"shell|command|subprocess|execut|run script|命令|执行", re.I
    ),
    "credentials": re.compile(
        r"token|credential|api[ _-]?key|oauth|password|凭证|密钥|令牌", re.I
    ),
    "persistence": re.compile(
        r"persist|startup|cron|schedul|autostart|常驻|定时|开机", re.I
    ),
    "remote_update": re.compile(
        r"auto[- ]?update|self[- ]?update|upgrade|自动更新|升级", re.I
    ),
    "network": re.compile(r"network|internet|http|api call|联网|网络|请求", re.I),
}
_IGNORED_HOSTS = (
    "github.com",
    "githubusercontent.com",
    "npmjs.com",
    "pypi.org",
    "localhost",
    "127.0.0.1",
    "w3.org",
    "shields.io",
)
_COST_DOC = re.compile(
    r"rate[ -]?limit|quota|timeout|retry|pricing|cost|free tier"
    r"|付费|配额|限流|超时|费用",
    re.I,
)
_HEAVY_DEPS = re.compile(
    r"^(torch|tensorflow|transformers|jax|openai|anthropic|langchain|llama|vllm|selenium|playwright|puppeteer)",
    re.I,
)
_BIO_HOSTS = re.compile(
    r"pubmed|ncbi|nih\.gov|clinicaltrials|uniprot|ensembl|rcsb|ebi\.ac\.uk|fhir|hl7|loinc|snomed|drugbank|chembl|omim|genecards|cbioportal|gdc\.cancer",
    re.I,
)
_BIO_TERMS = re.compile(
    r"clinical|patient|disease|gene|protein|genom|biomedic|medical|health|drug|pharma|diagnos|oncolog|epidemi|临床|患者|疾病|基因|蛋白|医学|药",
    re.I,
)
_BIO_EXTS = {
    ".dcm": "dicom",
    ".fastq": "fastq",
    ".fq": "fastq",
    ".vcf": "vcf",
    ".bam": "bam",
    ".fasta": "fasta",
    ".fa": "fasta",
    ".pdb": "pdb",
    ".nii": "nifti",
}
_BIO_DEPS = re.compile(
    r"biopython|pydicom|scanpy|rdkit|fhir|pysam|nibabel|monai|anndata|lifelines|medspacy|scispacy",
    re.I,
)
_SECRETISH = (
    re.compile(r"sk-[A-Za-z0-9_\-]{16,}"),
    re.compile(
        r"(?i)\b(api[_-]?key|token|secret|password|passwd)\b(\s*[:=]\s*)[^\s,;]{4,}"
    ),
    re.compile(r"[A-Za-z0-9+/_\-]{40,}"),
)
_LINK = re.compile(r"\]\(([^)\s#][^)\s]*)\)")
_CODE_PATH = re.compile(r"`((?:\./)?[\w.\-]+(?:/[\w.\-]+)+\.[A-Za-z0-9]{1,5})`")


def redact_snippet(text: str | None) -> str | None:
    """压成单行、脱敏、截断；脱敏在导出端完成，下游不必再绕过密钥检查。"""
    if not text:
        return None
    line = " ".join(text.split())[:MAX_SNIPPET]
    for pattern in _SECRETISH:
        line = pattern.sub(
            lambda m: (
                (m.group(1) + m.group(2) + "[REDACTED]")
                if m.lastindex == 2
                else "[REDACTED]"
            ),
            line,
        )
    return line


def component_root(entry: Mapping[str, Any]) -> str:
    """组件在源码仓库内的根目录（相对路径，'.' 表示仓库根）。"""
    group = (entry.get("installation") or {}).get("group_id") or ""
    parts = group.split(":", 2)
    component = parts[2] if len(parts) == 3 else ""
    definition = (entry.get("locator") or {}).get("definition_file") or ""
    kind = entry.get("type")
    if kind == "skill":
        root = str(PurePosixPath(definition).parent) if definition else "."
    elif kind == "cli":
        root = component.split(":")[1] if component.count(":") >= 2 else "."
    elif kind == "dsh-plugin":
        root = component.split(":", 1)[1] if ":" in component else "."
    elif kind == "mcp-tool":
        bits = component.split(":", 2)
        if bits[0] == "mcp" and len(bits) == 3 and bits[1] == "source":
            root = str(PurePosixPath(bits[2].split(":")[0]).parent)
        elif bits[0] == "mcp" and len(bits) == 3 and bits[1] in ("pypi", "npm"):
            root = _package_root(entry, definition)
        else:
            root = (
                "."  # config-declared servers: the config folder is not the component
            )
    else:
        root = "."
    pure = PurePosixPath(root or ".")
    if pure.is_absolute() or ".." in pure.parts:
        return "."
    return str(pure)


def _package_root(entry: Mapping[str, Any], definition: str) -> str:
    """Package-distributed MCP server: its package directory when the manifest is in it.

    Keyed on group-level installation fields so every tool of one server gets the
    same root; ``definition`` is unused but kept for a uniform call site.
    """
    installation = entry.get("installation") or {}
    package_dir = installation.get("package_directory") or "."
    manifest = installation.get("manifest") or ""
    if ":" in package_dir or package_dir in ("", ".") or ":" in manifest:
        return "."
    pure = PurePosixPath(package_dir)
    if not manifest or not PurePosixPath(manifest).is_relative_to(pure):
        return "."
    return str(pure)


def _walk(root: Path) -> list[Path]:
    files: list[Path] = []
    stack = [root]
    while stack and len(files) < MAX_FILES:
        current = stack.pop()
        try:
            children = sorted(current.iterdir())
        except OSError:
            continue
        for child in children:
            if child.is_symlink():
                continue
            if child.is_dir():
                if child.name not in _SKIP_DIRS:
                    stack.append(child)
            elif child.is_file():
                files.append(child)
                if len(files) >= MAX_FILES:
                    break
    return files


def _read(path: Path, limit: int = MAX_DOC_BYTES) -> str:
    try:
        return path.read_bytes()[:limit].decode("utf-8", errors="replace")
    except OSError:
        return ""


def _doc_facts(
    root: Path, files: Sequence[Path], base: Path | None = None
) -> tuple[dict[str, Any], str, list[Path]]:
    base = base or root
    rel = {p: p.relative_to(root).as_posix() for p in files}
    docs = [
        p
        for p in files
        if len(rel[p].split("/")) <= 2
        and (p.name.lower() in _DOC_NAMES or p.suffix.lower() in {".md", ".rst"})
    ]
    docs.sort(
        key=lambda p: (len(rel[p].split("/")), p.name.lower() not in _DOC_NAMES, rel[p])
    )
    docs = docs[:6]
    text = "\n".join(read_resolved(base, p, MAX_DOC_BYTES)[0] for p in docs)[
        :MAX_DOC_BYTES
    ]
    headings = [h.strip("# ").strip() for h in re.findall(r"^#{1,4} .+$", text, re.M)][
        :40
    ]
    sections = {
        name: bool(pattern.search(" ".join(headings)))
        for name, pattern in _SECTION_PATTERNS.items()
    }
    names = {p.name.lower() for p in files if len(rel[p].split("/")) <= 2}
    frontmatter = re.match(
        r"^---\n(.*?)\n---", read_resolved(base, root / "SKILL.md", 4000)[0], re.S
    )
    return (
        {
            "main_doc": rel[docs[0]] if docs else None,
            "docs_read": [rel[p] for p in docs],
            "has_readme": any(n.startswith("readme") for n in names),
            "has_skill_md": "skill.md" in names,
            "has_license_file": any(
                n.startswith("license") or n.startswith("copying") for n in names
            ),
            "has_changelog": any(
                n.startswith("changelog") or n.startswith("history") for n in names
            ),
            "doc_bytes": len(text.encode("utf-8")),
            "headings": headings,
            "sections": sections,
            "frontmatter_keys": (
                re.findall(r"^([A-Za-z_\-]+):", frontmatter.group(1), re.M)
                if frontmatter
                else []
            ),
        },
        text,
        docs,
    )


def _reference_checks(
    root: Path, docs: Sequence[Path], base: Path | None = None
) -> dict[str, Any]:
    total = missing = 0
    unresolved: list[dict[str, str]] = []
    for doc in docs:
        text, real = read_resolved(base or root, doc, MAX_DOC_BYTES)
        targets = _LINK.findall(text) + _CODE_PATH.findall(text)
        for target in targets:
            if re.match(r"^[a-z][a-z0-9+.\-]*:", target) or target.startswith(
                ("/", "mailto:")
            ):
                continue
            clean = target.split("#")[0].split("?")[0]
            if not clean:
                continue
            total += 1
            candidates = (real.parent / clean, doc.parent / clean, root / clean)
            if not any(c.exists() for c in candidates):
                missing += 1
                if len(unresolved) < MAX_UNRESOLVED:
                    unresolved.append(
                        {"doc": doc.relative_to(root).as_posix(), "target": clean}
                    )
    return {
        "checked": total,
        "unresolved_count": missing,
        "unresolved": unresolved,
        "note": "relative links and backticked repo paths only; "
        "build outputs may be absent from source",
    }


def _maintainability(root: Path, files: Sequence[Path]) -> dict[str, Any]:
    rel = [p.relative_to(root).as_posix() for p in files]
    lower = [r.lower() for r in rel]
    suffixes = Counter(Path(r).suffix.lower() for r in rel if Path(r).suffix)
    sizes = sorted(
        (
            (p.stat().st_size, r)
            for p, r in zip(files, rel, strict=False)
            if Path(r).suffix.lower() in {".py", ".js", ".ts", ".rs", ".go", ".java"}
        ),
        reverse=True,
    )[:3]
    return {
        "file_count": len(rel),
        "file_count_truncated": len(rel) >= MAX_FILES,
        "has_tests": any(
            re.search(r"(^|/)(tests?|__tests__|spec)(/|$)|[._]test\.|_test\.|test_", r)
            for r in lower
        ),
        "has_ci": any(
            r.startswith((".github/workflows/", ".gitlab-ci")) for r in lower
        ),
        "has_lint_config": any(
            Path(r).name
            in {
                ".eslintrc",
                ".eslintrc.json",
                "ruff.toml",
                ".ruff.toml",
                ".pre-commit-config.yaml",
                ".rustfmt.toml",
                ".prettierrc",
            }
            for r in lower
        ),
        "has_lockfile": any(
            Path(r).name
            in {
                "package-lock.json",
                "yarn.lock",
                "pnpm-lock.yaml",
                "poetry.lock",
                "uv.lock",
                "cargo.lock",
                "pipfile.lock",
            }
            for r in lower
        ),
        "top_extensions": dict(suffixes.most_common(5)),
        "largest_source_files": [{"path": r, "bytes": s} for s, r in sizes],
    }


def _hosts(endpoints: Iterable[str]) -> list[str]:
    hosts = []
    for url in endpoints:
        match = re.match(r"^[a-z]+://([^/:\s]+)", str(url))
        if (
            match
            and not any(match.group(1).endswith(h) for h in _IGNORED_HOSTS)
            and not placeholder_host(match.group(1))
        ):
            hosts.append(match.group(1).lower())
    return sorted(set(hosts))


_HYGIENE_RULES = re.compile(
    r"lockfile|lifecycle_script|resource_limit|unpinned_(?!remote)|pinned|license",
    re.I,
)


def _capability_of(rule_id: str) -> str:
    if _HYGIENE_RULES.search(rule_id):
        return f"hygiene:{rule_id}"
    for name, pattern in _CAPABILITY_RULES:
        if pattern.search(rule_id):
            return name
    return f"other:{rule_id}"


def _findings(entry: Mapping[str, Any]) -> list[dict[str, Any]]:
    assessment = entry["security_assessment"]
    shared = {
        (f.get("rule_id"), f.get("file_path"), f.get("line")): f
        for f in (assessment.get("report") or {}).get("key_findings") or []
    }
    out = []
    for deduction in assessment.get("deductions") or []:
        for f in deduction.get("findings") or []:
            key = (f.get("rule_id"), f.get("file_path"), f.get("line"))
            key_finding = shared.get(key, {})
            out.append(
                {
                    "domain": deduction.get("domain"),
                    "rule_id": f.get("rule_id"),
                    "level": f.get("evidence_level"),
                    "verification": f.get("verification_status"),
                    "file": f.get("file_path"),
                    "line": f.get("line"),
                    "snippet": redact_snippet(f.get("snippet")),
                    "location_id": key_finding.get("location_id"),
                    "shared_entry_count": key_finding.get("shared_entry_count"),
                    **_finding_review(f.get("review")),
                }
            )
    return out


_FINDING_RANK = {"confirmed_risk": 0, "attention_required": 1}


def _finding_rank(finding: Mapping[str, Any]) -> tuple[int, int]:
    """Confirmed and reviewed hits first, then stronger evidence levels."""
    level = {"E3": 0, "E2": 1}.get(str(finding.get("level")), 2)
    return _FINDING_RANK.get(str(finding.get("review")), 2), level


def security_review_counts(findings: Iterable[Mapping[str, Any]]) -> dict[str, int]:
    """Security hits (maintenance rules excluded) by source-review verdict."""
    return dict(
        Counter(
            str(f.get("review") or "not_reviewed")
            for f in findings
            if not _HYGIENE_RULES.search(str(f.get("rule_id")))
        )
    )


def _finding_review(review: Mapping[str, Any] | None) -> dict[str, Any]:
    """Source-review verdict on the line, when a review ledger covers it."""
    if not review:
        return {}
    return {
        "review": review.get("category"),
        "review_reason": _clip(review.get("rationale"), 240),
        "reviewer": review.get("reviewer"),
    }


def _code_hosts(
    entry: Mapping[str, Any], in_code: Callable[[str], bool] | None
) -> tuple[list[str], int]:
    """Declared hosts that the component's own files name, and how many not.

    Upstream declarations also list URLs from lockfiles, licences and vendored
    package metadata (registries, funding pages, author sites); only hosts named in
    the component's own code, instructions or config count as network access.
    """
    declared = _hosts(_declarations(entry).get("network_endpoints") or [])
    found = [h for h in declared if in_code is not None and in_code(h)]
    return found, len(declared) - len(found)


def _capabilities(
    entry: Mapping[str, Any],
    findings: Sequence[Mapping[str, Any]],
    doc_text: str,
    in_code: Callable[[str], bool] | None = None,
    host_kind: Callable[[str], str] | None = None,
) -> list[dict[str, Any]]:
    declarations = _declarations(entry)
    table: dict[str, dict[str, Any]] = {}
    for f in findings:
        name = _capability_of(str(f["rule_id"]))
        row = table.setdefault(name, {"capability": name, "sources": [], "findings": 0})
        row["findings"] += 1
        if len(row["sources"]) < 5:
            row["sources"].append(f"{f['file']}:{f['line']}")
    hosts, outside = _code_hosts(entry, in_code)
    if hosts:
        net = table.setdefault(
            "network", {"capability": "network", "sources": [], "findings": 0}
        )
        net["hosts"] = hosts
        if host_kind is not None:  # code_call / doc_call / mention
            net["host_evidence"] = {h: host_kind(h) for h in hosts}
    if outside and "network" in table:
        table["network"]["declared_hosts_not_in_code"] = outside
    env_names = list(declarations.get("environment_variable_refs") or [])
    secrets = [v for v in env_names if secret_like(v)]
    if secrets:
        table.setdefault(
            "credentials", {"capability": "credentials", "sources": [], "findings": 0}
        )["env_vars"] = secrets[:20]
    settings = [v for v in env_names if not secret_like(v)]
    if settings:  # OUTDIR, THREADS, *_BASE_URL: configuration, not credentials
        table["configuration"] = {
            "capability": "configuration",
            "sources": [],
            "findings": 0,
            "env_vars": settings[:20],
        }
    for name, row in table.items():
        if name not in _CAPABILITY_DOC_WORDS:
            row["documented"] = None
            row["documented_basis"] = "not a behaviour; no disclosure check applies"
            continue
        pattern = _CAPABILITY_DOC_WORDS.get(name)
        specific = [h for h in row.get("hosts", []) if h in doc_text.lower()] + [
            v for v in row.get("env_vars", []) if v in doc_text
        ]
        row["documented"] = (
            None
            if not doc_text
            else bool(specific or (pattern and pattern.search(doc_text)))
        )
        row["documented_basis"] = (
            "keyword or exact host/variable match in docs read; not a semantic check"
        )
    return sorted(table.values(), key=lambda r: r["capability"])


def _declarations(entry: Mapping[str, Any]) -> Mapping[str, Any]:
    """Runtime declarations; generated MCP servers have none (null in the inventory)."""
    review = entry.get("security_review") or {}
    return review.get("runtime_declarations") or {}


def _dependency_names(entry: Mapping[str, Any]) -> list[str]:
    """Declared dependency names; items without a string name are skipped."""
    return [
        d["name"]
        for d in (entry.get("installation") or {}).get("dependency_requirements") or []
        if isinstance(d, Mapping) and isinstance(d.get("name"), str)
    ]


def _cost_signals(
    entry: Mapping[str, Any],
    doc_text: str,
    in_code: Callable[[str], bool] | None = None,
) -> dict[str, Any]:
    declarations = _declarations(entry)
    env_names = [
        v for v in declarations.get("environment_variable_refs") or [] if secret_like(v)
    ]
    deps = _dependency_names(entry)
    return {
        "external_hosts": _code_hosts(entry, in_code)[0],
        "service_credentials_required": env_names[:20],
        "heavy_dependencies": sorted({d for d in deps if _HEAVY_DEPS.search(d)}),
        "docs_mention_limits_or_cost": (
            bool(_COST_DOC.search(doc_text)) if doc_text else None
        ),
        "note": "indicators only; no cost was measured",
    }


def _domain_signals(
    entry: Mapping[str, Any], files: Sequence[Path], doc_text: str
) -> dict[str, Any]:
    declarations = _declarations(entry)
    hosts = [
        h
        for h in _hosts(declarations.get("network_endpoints") or [])
        if _BIO_HOSTS.search(h)
    ]
    deps = _dependency_names(entry)
    tools = [
        t.get("name") or ""
        for t in (
            (entry["security_review"].get("tool_interface") or {}).get("tools") or []
        )
        if isinstance(t, Mapping)
    ]
    label = " ".join(
        [str(entry.get("name")), str(entry.get("description") or ""), " ".join(tools)]
    )
    return {
        "biomedical_hosts": sorted(set(hosts)),
        "biomedical_dependencies": sorted({d for d in deps if _BIO_DEPS.search(d)}),
        "file_formats": sorted(
            {
                _BIO_EXTS[p.suffix.lower()]
                for p in files
                if p.suffix.lower() in _BIO_EXTS
            }
        ),
        "term_hits_in_label": len(_BIO_TERMS.findall(label)),
        "term_hits_in_docs": len(_BIO_TERMS.findall(doc_text)),
        "handles_sensitive_medical_data_findings": any(
            "medical" in str(f.get("domain")) for f in _findings(entry)
        ),
        "note": "deterministic prior; whether the component serves a "
        "medical task is the judge's call",
    }


def _symbol_line(text: str, symbol: str | None) -> int | None:
    """1-based line where `symbol` is defined (function, tool name, script key)."""
    if not symbol or not text:
        return None
    s = re.escape(symbol)
    patterns = (
        rf"^\s*(?:async\s+)?def\s+{s}\s*\(",
        rf"\bname\s*=\s*[\"']{s}[\"']",
        rf"[\"']name[\"']\s*:\s*[\"']{s}[\"']",
        rf"\(\s*[\"']{s}[\"']",
        rf"^\s*(?:export\s+)?(?:async\s+)?function\s+{s}\b",
        rf"^\s*(?:export\s+)?(?:const|let|var)\s+{s}\s*=",
        rf"^\s*[\"']?{s}[\"']?\s*[=:]",
        rf"[\"']{s}[\"']",
        rf"\b{s}\b",
    )
    for pattern in patterns:
        match = re.search(pattern, text, re.M)
        if match:
            return text.count("\n", 0, match.start()) + 1
    return None


def _inside(base: Path, path: Path) -> bool:
    return path.is_file() and not path.is_symlink() and base in path.resolve().parents


def _entrypoint_files(
    base: Path, root: Path, entry: Mapping[str, Any]
) -> list[tuple[str, str | None]]:
    """Source files of declared entry points, most relevant first (path, function)."""
    installation = entry.get("installation") or {}
    points = [
        p for p in installation.get("entrypoints") or [] if isinstance(p, Mapping)
    ]
    names = {str(entry.get("name") or ""), str(installation.get("server_name") or "")}
    mcp = entry.get("type") == "mcp-tool"
    points.sort(
        key=lambda p: (
            str(p.get("name")) not in names,
            mcp and "mcp" not in str(p.get("name")).lower(),
        )
    )
    found: list[tuple[str, str | None]] = []
    for point in points:
        target = str(point.get("file") or point.get("target") or "")
        module, _, func = target.partition(":")
        if re.search(r"\.(py|js|mjs|cjs|ts)$", module) or "/" in module:
            candidates = [module.lstrip("./")]
        else:
            stem = module.replace(".", "/")
            candidates = [
                f"{prefix}{stem}{suffix}"
                for prefix in ("", "src/")
                for suffix in (".py", "/__init__.py", "/__main__.py")
            ]
        for rel in candidates:
            path = root / rel
            if rel and _inside(base, path):
                repo_rel = path.resolve().relative_to(base).as_posix()
                if repo_rel not in [f for f, _ in found]:
                    found.append((repo_rel, func.split(".")[-1] or None))
                break
        if len(found) >= MAX_ENTRYPOINT_FILES:
            break
    return found


def _comment_lines(text: str) -> set[int]:
    """1-based line numbers inside HTML comments (licence headers are not content)."""
    lines: set[int] = set()
    for match in re.finditer(r"<!--.*?-->", text, re.S):
        first = text.count("\n", 0, match.start()) + 1
        lines.update(range(first, text.count("\n", 0, match.end()) + 2))
    return lines


def _disclosure_windows(rows: Sequence[str], text: str) -> list[list[int]]:
    """[first, last, bytes] around lines matching _DISCLOSURE_TERMS, merged, in
    document order (HTML comments skipped)."""
    skip = _comment_lines(text) if "<!--" in text else set()
    spans = [
        [max(1, n - DISCLOSURE_RADIUS), min(len(rows), n + DISCLOSURE_RADIUS)]
        for n, row in enumerate(rows, 1)
        if n not in skip and row.strip() and _DISCLOSURE_TERMS.search(row)
    ]
    return [
        [lo, hi, len("\n".join(rows[lo - 1 : hi]).encode("utf-8"))]
        for lo, hi in _merged(spans)
    ]


def doc_sections(text: str) -> dict[str, Any]:
    """Outline and judge-relevant sections of a Markdown/RST document (1-based lines).

    Each section runs from its heading to the line before the next heading of the
    same or a higher level; relevant sections are those whose heading matches
    _JUDGE_SECTIONS. `disclosure` holds the windows around lines on permissions,
    data handling, credentials or network access wherever they sit. Byte sizes let
    the sending plan stay within its budget.
    """
    rows = text.split("\n")
    heads = []
    for n, row in enumerate(rows, 1):
        match = re.match(r"^(#{1,6})\s+(.+?)\s*#*\s*$", row)
        if match:
            heads.append((n, len(match.group(1)), match.group(2).strip()))
    sections = []
    for i, (start, level, title) in enumerate(heads):
        end = next((h[0] - 1 for h in heads[i + 1 :] if h[1] <= level), len(rows))
        if _JUDGE_SECTIONS.search(title):
            size = len("\n".join(rows[start - 1 : end]).encode("utf-8"))
            sections.append([start, end, size])
    head_end, used = 0, 0
    for n, row in enumerate(rows, 1):
        used += len(row.encode("utf-8")) + 1
        if used > DOC_HEAD_BYTES:
            break
        head_end = n
    return {
        "outline": [t[:80] for _, _, t in heads[:MAX_OUTLINE]],
        "head_lines": [1, max(head_end, 1)],
        "sections": sections,
        "disclosure": _disclosure_windows(rows, text),
    }


def _referenced_files(scan: ComponentScan, doc_rel: str) -> list[str]:
    """Files the document points to (relative links, backticked paths) that exist
    inside the component: scripts and reference notes the instructions rely on."""
    base = scan.source_path.resolve()
    text = scan.text(doc_rel)
    doc_dir = (base / doc_rel).parent
    found: list[str] = []
    for target in _LINK.findall(text) + _CODE_PATH.findall(text):
        target = target.split("#", 1)[0].strip()
        if not target or re.match(r"^[a-z][a-z0-9+.\-]*:", target, re.I):
            continue
        for anchor in (doc_dir, scan.root):
            path = (anchor / target).resolve()
            if _inside(base, path) and scan.root in [path, *path.parents]:
                rel = path.relative_to(base).as_posix()
                if rel != doc_rel and rel not in found:
                    found.append(rel)
                break
    found.sort(
        key=lambda p: (
            not re.search(r"(^|/)(scripts?|references?|tools?|src)/", p),
            _is_doc(p),
        )
    )
    return found[:MAX_REFERENCED_FILES]


def _second_doc(docs: Sequence[Path]) -> Path | None:
    """Second document for the judge: a security note first, never a changelog."""
    rest = [d for d in docs[1:] if not _LOW_VALUE_DOCS.match(d.name)]
    rest.sort(key=lambda d: not d.name.lower().startswith("security"))
    return rest[0] if rest else None


def _evidence_files(
    scan: ComponentScan,
    entry: Mapping[str, Any],
    findings: Sequence[Mapping[str, Any]],
    runnability: Mapping[str, Any] | None = None,
) -> list[dict[str, Any]]:
    """Files for the judge, in priority order, each with its size and anchor lines.

    Scripts the main documents run (runnability.invoked_scripts.present) come right
    after the entry points, so the judge sees the code its instructions call."""
    base = scan.source_path.resolve()
    chosen: dict[str, dict[str, Any]] = {}

    def add(path: str, reason: str, symbol: str | None = None) -> None:
        item = chosen.setdefault(path, {"path": path, "reason": reason})
        anchor = _symbol_line(scan.text(path), symbol) if symbol else None
        if anchor:
            item.setdefault("anchor_lines", []).append(anchor)

    locator = entry.get("locator") or {}
    definition = locator.get("definition_file")
    if definition and not re.match(r"^[a-z][a-z0-9+.\-]*://", definition):
        add(definition, "definition_file", locator.get("definition_symbol"))
    if scan.generated_plugin:  # description and harness role; no README
        add((scan.root / "manifest.json").relative_to(base).as_posix(), "manifest")
    docs = [d for d in (scan.docs[:1] + [_second_doc(scan.docs)]) if d]
    for doc in docs:
        add(doc.resolve().relative_to(base).as_posix(), "main_documentation")
    for path, func in _entrypoint_files(base, scan.root, entry):
        add(path, "entrypoint", func)
    invoked = ((runnability or {}).get("invoked_scripts") or {}).get("present") or []
    for path in invoked[:MAX_INVOKED_EVIDENCE]:
        if _inside(base, base / path) and scan.root in (base / path).resolve().parents:
            add(path, "invoked_script")
    finding_files = list(
        dict.fromkeys(
            str(f["file"]) for f in sorted(findings, key=_finding_rank) if f["file"]
        )
    )
    for path in finding_files[:MAX_FINDING_FILES_FIRST]:
        rule = next(f["rule_id"] for f in findings if str(f["file"]) == path)
        add(path, f"static_finding:{rule}")
    main = (
        definition
        if definition and _is_doc(definition)
        else (docs[0].resolve().relative_to(base).as_posix() if docs else None)
    )
    if main:
        for path in _referenced_files(scan, main):
            add(path, "referenced_file")
    for path in finding_files[MAX_FINDING_FILES_FIRST:]:
        rule = next(f["rule_id"] for f in findings if str(f["file"]) == path)
        add(path, f"static_finding:{rule}")
    for p in scan.files:
        if (
            p.name
            in {
                "package.json",
                "pyproject.toml",
                "Cargo.toml",
                "mcp.json",
                ".mcp.json",
                "plugin.json",
                "setup.py",
            }
            and len(p.relative_to(scan.root).parts) <= 2
        ):
            add(p.resolve().relative_to(base).as_posix(), "manifest")
    items = list(chosen.values())[:MAX_EVIDENCE_FILES]
    for item in items:
        size, lines = scan.size(item["path"])
        item.update(bytes=size, lines=lines)
        if _is_doc(item["path"]) and size and size > SECOND_DOC_BYTES:
            sections = doc_sections(scan.text(item["path"]))
            head_end = sections["head_lines"][1]
            item["doc"] = {
                "head_lines": sections["head_lines"],
                "sections": sections["sections"][:12],
            }
            outside_head = [w for w in sections["disclosure"] if w[1] > head_end]
            if outside_head:  # kept in judge_input only where the plan sends them
                item["doc"]["disclosure"] = outside_head[:MAX_DISCLOSURE_WINDOWS]
    return items


class ComponentScan:
    """One read-only pass over a component root; shared by all entries on it."""

    def __init__(self, source_path: Path, root_rel: str) -> None:
        self.root_rel = root_rel
        self.source_path = source_path
        root = (source_path / root_rel).resolve()
        base = source_path.resolve()
        self.root_for_docs = root
        self.ok = root.is_dir() and (root == base or base in root.parents)
        self.root = root
        if not self.ok:
            return
        self.files = _walk(root)
        self.documentation, self.doc_text, self.docs = _doc_facts(
            root, self.files, base
        )
        self.documentation["docs_from"] = "component_root"
        if not self.docs and root != base:
            top = [f for f in base.iterdir() if f.is_file() and not f.is_symlink()]
            docs_block, text, docs = _doc_facts(base, top, base)
            if docs:
                self.documentation, self.doc_text, self.docs = docs_block, text, docs
                self.documentation["docs_from"] = "repository_root"
                self.root_for_docs = base
        self.references = _reference_checks(self.root_for_docs, self.docs, base)
        self.maintainability = _maintainability(root, self.files)
        # a plugin generated from papers: its manifest.json goes to the judge, and
        # its required tests.mjs is not a name the tests pattern matches
        self.generated_plugin = generated_plugin.tree_manifest(root) is not None
        if self.generated_plugin:
            self.maintainability["has_tests"] = True
        self._texts: dict[str, str] = {}
        self._code: str | None = None
        self._own: list[tuple[str, str]] | None = None
        self._host_hits: dict[str, bool] = {}

    def host_in_code(self, host: str) -> bool:
        """Whether the component's own code names `host` (cached per root)."""
        if host not in self._host_hits:
            self._host_hits[host] = host in self.code_text()
        return self._host_hits[host]

    def own_files(self) -> list[tuple[str, str]]:
        """(suffix, text) of the component's own text files, package metadata
        excluded, shallow files first, up to CODE_TOTAL_BYTES."""
        if self._own is None:
            self._own = []
            total = 0
            own = [
                p
                for p in self.files
                if p.suffix.lower() in TEXT_SUFFIXES
                and not _METADATA_FILES.match(p.name)
            ]
            for path in sorted(own, key=lambda p: (len(p.parts), str(p))):
                if total >= CODE_TOTAL_BYTES:
                    break
                text = _read(path, CODE_FILE_BYTES)
                total += len(text)
                self._own.append((path.suffix.lower(), text))
        return self._own

    def code_text(self) -> str:
        """Lower-cased text of the component's own files, package metadata excluded."""
        if self._code is None:
            self._code = "\n".join(text.lower() for _, text in self.own_files())
        return self._code

    def host_evidence(self, host: str) -> str:
        """code_call, doc_call or mention: how the component's own files use `host`."""
        return host_evidence(host, self.own_files())

    def text(self, repo_rel: str) -> str:
        """Text of a repo-relative file as staging reads it ('' if not a safe file);
        a symlink stub reads as its in-repo target."""
        if repo_rel not in self._texts:
            base = self.source_path.resolve()
            path = base / repo_rel
            self._texts[repo_rel] = (
                read_resolved(base, path, STAGE_READ_BYTES)[0]
                if _inside(base, path)
                else ""
            )
        return self._texts[repo_rel]

    def size(self, repo_rel: str) -> tuple[int | None, int | None]:
        """Real byte size and line count (of the part staging can read)."""
        base = self.source_path.resolve()
        path = base / repo_rel
        if not _inside(base, path):
            return None, None
        real = resolve_stub(base, path) or path
        return real.stat().st_size, self.text(repo_rel).count("\n") + 1


def entry_facts(scan: ComponentScan, entry: Mapping[str, Any]) -> dict[str, Any]:
    """Facts for one entry; missing blocks say not_collected and why."""
    if not scan.ok:
        return {
            "coverage": {
                "all": {
                    "status": "not_collected",
                    "reason": "component_root_not_in_source",
                }
            },
            "component_root": scan.root_rel,
        }
    findings = _findings(entry)
    definition = (entry.get("locator") or {}).get("definition_file")
    runnability = runnability_facts(
        scan.source_path,
        scan.root,
        scan.docs,
        None if definition and "://" in definition else definition,
    )
    definition_status = "unknown"
    remote = bool(definition and re.match(r"^[a-z][a-z0-9+.\-]*://", definition))
    if remote:
        definition_status = "remote_endpoint"
    elif definition:
        present = (scan.source_path / definition).exists() or (
            scan.root / definition
        ).exists()
        definition_status = (
            "exists"
            if present
            else (
                "package_artifact_not_in_source"
                if definition.startswith("package/")
                else "missing_in_source"
            )
        )
    return {
        "version": FACTS_VERSION,
        "component_root": scan.root_rel,
        "documentation": scan.documentation,
        "reference_checks": {
            **scan.references,
            "definition_file": definition,
            "definition_file_status": definition_status,
        },
        "maintainability": scan.maintainability,
        "capabilities": _capabilities(
            entry, findings, scan.doc_text, scan.host_in_code, scan.host_evidence
        ),
        "cost_signals": _cost_signals(entry, scan.doc_text, scan.host_in_code),
        "domain_signals": _domain_signals(entry, scan.files, scan.doc_text),
        "runnability": runnability,
        "evidence_files": _evidence_files(scan, entry, findings, runnability),
        "coverage": {
            "all": {
                "status": "assessed",
                "reason": None,
                "files_scanned": len(scan.files),
            }
        },
    }


def extract_facts(
    source_path: Path, root_rel: str, entry: Mapping[str, Any]
) -> dict[str, Any]:
    """Convenience wrapper: scan once and build the facts for a single entry."""
    return entry_facts(ComponentScan(source_path, root_rel), entry)


def build_questions(
    facts: Mapping[str, Any], findings: Sequence[Mapping[str, Any]]
) -> list[str]:
    questions: list[str] = []
    for row in facts.get("capabilities") or []:
        if row.get("documented") is False and row["capability"] != "network":
            questions.append(
                f"Static audit shows {row['capability']} "
                f"({', '.join(row['sources'][:3]) or 'declared'}); the docs read "
                "do not mention it. Is it disclosed anywhere?"
            )
        elif row.get("documented") is False:
            questions.append(
                "Network endpoints are declared but not mentioned in the docs "
                "read. Is outbound network use disclosed?"
            )
    refs = facts.get("reference_checks") or {}
    if refs.get("unresolved_count"):
        questions.append(
            f"{refs['unresolved_count']} documented paths or links do not exist "
            "in the source; check whether the instructions still match the files."
        )
    run = facts.get("runnability") or {}
    missing = (run.get("invoked_scripts") or {}).get("missing") or []
    if missing:
        names = ", ".join(m["script"] for m in missing[:3])
        questions.append(
            f"The main documents run {names}, which is not anywhere in the "
            "repository; check whether the documented workflow can run."
        )
    if refs.get("definition_file_status") == "missing_in_source":
        questions.append(
            f"Declared definition file {refs['definition_file']} is missing in "
            "the source; check the entry point."
        )
    for f in findings:
        if (f.get("shared_entry_count") or 0) > 1:
            questions.append(
                f"Finding {f['rule_id']} at {f['file']}:{f['line']} is shared by "
                f"{f['shared_entry_count']} entries; judge the location once."
            )
            break
    return questions


_SANDBOX_MEANING = {
    "package-install": "The package was installed in a Linux sandbox. This does "
    "not show that it starts or that its tools respond.",
    "source-material-check": "Files were found in the prefetched source; no "
    "package was installed.",
    "none": "No install check applies (for example a remote endpoint).",
}


def sandbox_install_facts(entry: Mapping[str, Any]) -> dict[str, Any]:
    """Measured sandbox install record from the inventory (Linux only, install only)."""
    installation = entry.get("installation") or {}
    linux = (installation.get("sandbox_preinstall") or {}).get("linux") or {}
    if not linux.get("status"):
        return {"status": "not_collected", "reason": "no sandbox record in inventory"}
    kind = linux.get("check_kind")
    facts: dict[str, Any] = {
        "platform": "linux",
        "check_kind": kind,
        "status": linux.get("status"),
        "exit_code": linux.get("exit_code"),
        "duration_seconds": linux.get("duration_seconds"),
        "failure_class": linux.get("failure_class"),
        "landed_package": linux.get("landed_package"),
        "landed_version": linux.get("landed_version"),
        "meaning": _SANDBOX_MEANING.get(str(kind), "Unrecognised check kind."),
    }
    if linux.get("status") == "failed":
        result = linux.get("result") or {}
        tail = result.get("stderr_tail") or result.get("stdout_tail")
        facts["failure_tail"] = redact_snippet(tail if isinstance(tail, str) else None)
    return facts


def build_judge_ready(
    entry: Mapping[str, Any], facts: Mapping[str, Any]
) -> dict[str, Any]:
    """合成块：facts 原样保留，judge_input 是下游 Judge 的紧凑输入。"""
    assessment = entry["security_assessment"]
    linux = (
        (assessment.get("dimensions") or {})
        .get("installability", {})
        .get("platforms", {})
        .get("linux", {})
    )
    findings = sorted(_findings(entry), key=_finding_rank)
    docs_doc = facts.get("documentation") or {}
    judge_input = {
        "reading_notes": [
            "Static findings are pattern hits. findings[].review is a source "
            "review of that line (confirmed_risk or attention_required; reviewer "
            "llm:<model> or a manual ledger); hits without it are unverified. "
            "Hits reviewed as false positives were removed from the findings and "
            "the score (false_positives_removed).",
            "capabilities[].documented is a keyword/host match in the docs "
            "read, not a semantic check; confirm in the files.",
            "installation.sandbox is a measured Linux sandbox install record "
            "(install only; Windows and runtime behaviour are not tested); "
            "installation.status is the audit's reading of that record. "
            "Absent facts mean not collected, not failed.",
            "evidence_files[].sent is what you were given of each file (full, its "
            "first N bytes, the listed line windows up to max_bytes, or for long "
            "documents the head plus the install/usage/configuration/security/"
            "limitation/cost sections with an outline of all headings) and bytes "
            "is the real file size; text outside what was sent was not shown to "
            "you, so its absence in the excerpt is not evidence that the source "
            "lacks it.",
            "runnability is checked against the whole repository, not only the "
            "files sent: the definition file status and the local scripts the main "
            "documents run (present, elsewhere = same file name under another "
            "folder, missing = nowhere in the repository).",
            "[REDACTED] marks a value the evidence redactor removed before you saw "
            "the file; it is not a defect of the source.",
        ],
        "component": {
            "stable_id": entry["stable_id"],
            "type": entry["type"],
            "revision": entry["source"]["revision"],
            "description": entry.get("description"),
            **_origin(entry),
        },
        "static_audit": {
            "score": assessment["score"],
            "review_category": assessment.get("review_category"),
            "domain_scores": assessment.get("domain_scores"),
            "findings": findings[:25],
            "findings_total": len(findings),
            "security_review_counts": security_review_counts(findings),
            "false_positives_removed": (assessment.get("review") or {}).get(
                "excluded_findings_count"
            )
            or 0,
        },
        "installation": {
            "status": linux.get("status"),
            "failure_class": linux.get("failure_class"),
            "sandbox": sandbox_install_facts(entry),
        },
        "documentation": {
            k: docs_doc.get(k)
            for k in ("main_doc", "sections", "has_changelog", "has_license_file")
        },
        "capabilities": facts.get("capabilities"),
        "reference_checks": facts.get("reference_checks"),
        "runnability": facts.get("runnability"),
        "maintainability": {
            k: (facts.get("maintainability") or {}).get(k)
            for k in (
                "has_tests",
                "has_ci",
                "has_lint_config",
                "has_lockfile",
                "file_count",
                "top_extensions",
            )
        },
        "cost_signals": facts.get("cost_signals"),
        "domain_signals": facts.get("domain_signals"),
        "questions": build_questions(facts, findings) + _origin_questions(entry),
        "evidence_files": facts.get("evidence_files", []),
        "not_assessed": [
            "functional correctness",
            "repeated-run reliability",
            "measured latency/token/money cost",
        ],
    }
    judge_input["evidence_files"] = copy.deepcopy(judge_input["evidence_files"])
    annotate_evidence_plan(judge_input)
    return {"facts": dict(facts), "judge_input": judge_input}


def _group_component(entry: Mapping[str, Any]) -> str:
    group = (entry.get("installation") or {}).get("group_id") or ""
    parts = group.split(":", 2)
    return parts[2] if len(parts) == 3 else ""


def _origin(entry: Mapping[str, Any]) -> dict[str, str]:
    """Generated MCP servers (e.g. Paper2Agent) have no server code in the repo."""
    component = _group_component(entry)
    if component.startswith("generated:"):
        return {"origin": "generated_server", "generator": component.split(":")[1]}
    return {}


def _origin_questions(entry: Mapping[str, Any]) -> list[str]:
    origin = _origin(entry)
    if not origin:
        return []
    return [
        f"This MCP server is generated ({origin['generator']}); its server code is "
        "not in the repository and the definition file is the wrapped library "
        "function. Judge what the repository shows and state what cannot be seen."
    ]


JUDGE_TYPES = {
    "skill": "agent_skill",
    "cli": "cli",
    "mcp-tool": "mcp_server",
    "dsh-plugin": "dsh_plugin",
}
MAX_UNIT_TOOLS = 60
MAX_UNIT_FINDINGS = 25
MAX_UNIT_QUESTIONS = 10
SPLIT_TOOL_NOTE = (
    "This unit is one tool of the MCP server {server}, judged on its own. Rate what "
    "this tool does, declares and documents; the server's shared files (README, "
    "setup) describe all of its tools and are background for this one."
)
_REVIEW_RANK = {
    "confirmed_risk": 3,
    "attention_required": 2,
    "not_assessable": 1,
    "no_scored_risk_under_current_rules": 0,
}


def judge_unit_id(entry: Mapping[str, Any]) -> str:
    """The judge rates one installation group: skill, CLI, plugin or MCP server."""
    return (entry.get("installation") or {}).get("group_id") or entry["stable_id"]


def _dedup(items: Iterable[Any], key: Any) -> list[Any]:
    seen: set[Any] = set()
    out = []
    for item in items:
        k = key(item)
        if k not in seen:
            seen.add(k)
            out.append(item)
    return out


def _clip(text: Any, limit: int) -> str | None:
    if not isinstance(text, str):
        return None
    flat = " ".join(text.split())
    return flat if len(flat) <= limit else flat[: limit - 1] + "…"


def _tool_params(entry: Mapping[str, Any]) -> list[str] | None:
    """Declared input parameters of one MCP tool; a trailing * marks required ones."""
    schema = ((entry.get("interface") or {}).get("input") or {}).get("schema")
    if not isinstance(schema, Mapping):
        return None
    properties = schema.get("properties")
    if not isinstance(properties, Mapping):
        return []
    required = set(schema.get("required") or [])
    return [f"{name}*" if name in required else str(name) for name in properties][:20]


def _server_questions(questions: list[str]) -> list[str]:
    """Fold per-tool definition-file questions into one line and cap the rest."""
    missing = [q for q in questions if q.startswith("Declared definition file")]
    others = [q for q in questions if q not in missing]
    out: list[str] = []
    if len(missing) > 1:
        paths = [q.split(" ")[3] for q in missing[:3]]
        out.append(
            f"{len(missing)} tools declare a definition file that is missing in the "
            f"source (for example {', '.join(paths)}); check the entry points."
        )
    else:
        out.extend(missing)
    out.extend(others[:MAX_UNIT_QUESTIONS])
    if len(others) > MAX_UNIT_QUESTIONS:
        out.append(f"{len(others) - MAX_UNIT_QUESTIONS} further questions omitted.")
    return out


def _merge_static(entries: Sequence[Mapping[str, Any]]) -> dict[str, Any]:
    assessments = [e["security_assessment"] for e in entries]
    scores = [a["score"] for a in assessments if a["score"] is not None]
    domains: dict[str, int] = {}
    for a in assessments:
        for domain, value in (a.get("domain_scores") or {}).items():
            if value is not None:
                domains[domain] = min(value, domains.get(domain, value))
    categories = [a.get("review_category") for a in assessments]
    findings = sorted(
        _dedup(
            (f for e in entries for f in _findings(e)),
            lambda f: f.get("location_id") or (f["rule_id"], f["file"], f["line"]),
        ),
        key=_finding_rank,
    )
    return {
        "score": min(scores) if scores else None,
        "score_basis": (
            "lowest tool score in this server; each tool is scored on its own closure"
        ),
        "review_category": max(categories, key=lambda c: _REVIEW_RANK.get(c, 0)),
        "domain_scores": domains,
        "findings": findings[:MAX_UNIT_FINDINGS],
        "findings_total": len(findings),
        "security_review_counts": security_review_counts(findings),
        "false_positives_removed": len(
            {
                (x.get("rule_id"), x.get("file_path"), x.get("line"))
                for a in assessments
                for x in (a.get("review") or {}).get("excluded_findings") or []
            }
        ),
    }


def _merge_capabilities(inputs: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {}
    for judge_input in inputs:
        for row in judge_input.get("capabilities") or []:
            current = merged.setdefault(row["capability"], {**row, "sources": []})
            current["sources"] = _dedup(
                [*current["sources"], *row.get("sources", [])], lambda x: x
            )
            if current.get("documented") is None:
                current["documented"] = row.get("documented")
    for row in merged.values():
        row["findings"] = len(row["sources"])
        row["sources"] = row["sources"][:10]
    return sorted(merged.values(), key=lambda r: r["capability"])


def _merge_evidence(inputs: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """A server's files across its tools: first MAX_EVIDENCE_FILES paths, the
    definition lines of every tool that shares a file kept (up to MAX_ANCHORS)."""
    merged: dict[str, dict[str, Any]] = {}
    for judge_input in inputs:
        for f in judge_input.get("evidence_files") or []:
            item = merged.get(f["path"])
            if item is None:
                if len(merged) >= MAX_EVIDENCE_FILES:
                    continue
                item = merged[f["path"]] = {
                    k: v for k, v in f.items() if k not in ("sent", "anchor_lines")
                }
            for anchor in f.get("anchor_lines") or []:
                anchors = item.setdefault("anchor_lines", [])
                if anchor not in anchors and len(anchors) < MAX_ANCHORS:
                    anchors.append(anchor)
    return list(merged.values())


def judge_input_sha256(judge_input: Mapping[str, Any]) -> str:
    """Hash of a judge input; a judge result counts only for the input it judged."""
    raw = json.dumps(judge_input, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _input_bytes(judge_input: Mapping[str, Any]) -> int:
    return len(json.dumps(judge_input, ensure_ascii=False).encode("utf-8"))


def _fit_budget(judge_input: dict[str, Any], unit_id: str) -> list[str]:
    """Trim in fixed order until the input fits the judge limit; record cuts."""
    component = judge_input["component"]
    static = judge_input["static_audit"]
    refs = judge_input.get("reference_checks") or {}

    def clip_tools(limit: int | None) -> None:
        for tool in component.get("tools") or []:
            tool["description"] = (
                None if limit is None else _clip(tool["description"], limit)
            )

    def keep_tools(count: int) -> None:
        tools = component.get("tools") or []
        component["tools_omitted"] = component.get("tools_omitted", 0) + max(
            0, len(tools) - count
        )
        component["tools"] = tools[:count]

    def drop_params() -> None:
        for tool in component.get("tools") or []:
            tool["params"] = None

    steps = (
        ("tool descriptions cut to 80 characters", lambda: clip_tools(80)),
        ("tool parameter lists removed", drop_params),
        ("tool descriptions removed", lambda: clip_tools(None)),
        (
            "findings listed cut to 15",
            lambda: static.update(findings=static["findings"][:15]),
        ),
        (
            "unresolved references listed cut to 5",
            lambda: refs.update(unresolved=(refs.get("unresolved") or [])[:5]),
        ),
        (
            "findings listed cut to 8",
            lambda: static.update(findings=static["findings"][:8]),
        ),
        ("tool list cut to 20 names", lambda: keep_tools(20)),
        (
            "questions cut to 5",
            lambda: judge_input.update(questions=judge_input["questions"][:5]),
        ),
        # Reached only by inputs still over budget after every step above (two split
        # ToolUniverse tools whose network capability lists 55 hosts); inputs that
        # fitted before stop earlier and stay byte for byte the same. Findings are
        # ranked, so the highest-ranked ones are kept; findings_total is unchanged.
        (
            "findings listed cut to 6",
            lambda: static.update(findings=static["findings"][:6]),
        ),
        (
            "findings listed cut to 4",
            lambda: static.update(findings=static["findings"][:4]),
        ),
    )
    done: list[str] = []
    for label, apply in steps:
        if _input_bytes(judge_input) <= JUDGE_INPUT_BUDGET - 300:
            break
        apply()
        done.append(label)
    if done:
        judge_input["reading_notes"].append(
            "Trimmed to fit the judge's evidence size limit: " + "; ".join(done) + "."
        )
    size = _input_bytes(judge_input)
    if size > JUDGE_INPUT_BUDGET:
        raise ValueError(f"judge input for {unit_id} is {size} bytes after trimming")
    return done


def build_judge_unit(
    members: Sequence[tuple[Mapping[str, Any], Mapping[str, Any]]],
    unit_id: str | None = None,
) -> dict[str, Any]:
    """One judge input per installation group; an MCP server merges its tools.

    With ``unit_id`` set to a tool's stable ID, the unit is that one tool split out of
    its server: same input shape with the tool as the only member, plus a reading note
    naming the server, and ``server_unit_id`` on the unit row.
    """
    entry0, block0 = members[0]
    server_id = judge_unit_id(entry0)
    unit_id = unit_id or server_id
    split = unit_id != server_id
    if split and (entry0["type"] != "mcp-tool" or len(members) != 1):
        raise ValueError(f"only a single MCP tool can be split out: {unit_id}")
    judge_input = copy.deepcopy(block0["judge_input"])
    entries = [e for e, _ in members]
    inputs = [b["judge_input"] for _, b in members]
    if entry0["type"] == "mcp-tool":
        judge_input["component"] = {
            "unit_id": unit_id,
            "type": entry0["type"],
            "revision": entry0["source"]["revision"],
            **_origin(entry0),
            "tool_count": len(members),
            "tools": [
                {
                    "name": e.get("name"),
                    # a split tool is the whole unit: keep its description longer
                    "description": _clip(e.get("description"), 1000 if split else 200),
                    "params": _tool_params(e),
                }
                for e in entries[:MAX_UNIT_TOOLS]
            ],
            "tools_omitted": max(0, len(members) - MAX_UNIT_TOOLS),
        }
        judge_input["static_audit"] = _merge_static(entries)
        judge_input["capabilities"] = _merge_capabilities(inputs)
        judge_input["questions"] = _server_questions(
            _dedup((q for i in inputs for q in i.get("questions") or []), lambda q: q)
        )
        judge_input["evidence_files"] = _merge_evidence(inputs)
        if all(i.get("runnability") for i in inputs):
            judge_input["runnability"] = merge_runnability(
                [i["runnability"] for i in inputs]
            )
        annotate_evidence_plan(judge_input)
        if split:
            judge_input.setdefault("reading_notes", []).append(
                SPLIT_TOOL_NOTE.format(server=server_id)
            )
    trimmed = _fit_budget(judge_input, unit_id)
    return {
        **({"server_unit_id": server_id} if split else {}),
        "unit_id": unit_id,
        "judge_type": JUDGE_TYPES[entry0["type"]],
        "repository": entry0["source"]["repository"],
        "revision": entry0["source"]["revision"],
        "component_root": block0["facts"].get("component_root"),
        # assessed = facts read from the pinned source; otherwise only the audit fields
        "facts_status": ((block0["facts"].get("coverage") or {}).get("all") or {}).get(
            "status"
        ),
        "member_stable_ids": [e["stable_id"] for e in entries],
        "judge_input": judge_input,
        "judge_input_bytes": _input_bytes(judge_input),
        "trimmed": trimmed,
    }


def _merged(spans: Iterable[list[int]]) -> list[list[int]]:
    out: list[list[int]] = []
    for lo, hi in sorted(spans):
        if out and lo <= out[-1][1] + 1:
            out[-1][1] = max(out[-1][1], hi)
        else:
            out.append([lo, hi])
    return out


def _is_doc(path: str) -> bool:
    name = PurePosixPath(path).name.lower()
    return name in _DOC_NAMES or PurePosixPath(name).suffix in _DOC_SUFFIXES


def plan_excerpt(
    item: Mapping[str, Any], finding_lines: Sequence[int], doc_rank: int
) -> dict[str, Any]:
    """What to send of one evidence file: whole, its head, or line windows.

    Documents get MAIN_DOC_BYTES (first) or SECOND_DOC_BYTES; other files OTHER_BYTES.
    A file over its budget with a located tool/entry-point definition or finding
    line is sent as windows around those lines (definitions first), not as a head.
    """
    size, total = item.get("bytes"), item.get("lines")
    limit = (
        (MAIN_DOC_BYTES if doc_rank == 0 else SECOND_DOC_BYTES)
        if _is_doc(item["path"])
        else OTHER_BYTES
    )
    if size is None or size <= limit:
        return {"mode": "full"}
    if item.get("doc"):
        return _plan_document(item["doc"], limit)
    last = total or 1
    wanted = [
        [max(1, a - ANCHOR_BEFORE), min(last, a + ANCHOR_AFTER)]
        for a in item.get("anchor_lines") or []
    ] + [
        [max(1, n - FINDING_RADIUS), min(last, n + FINDING_RADIUS)]
        for n in finding_lines
        if n
    ]
    spans: list[list[int]] = []
    for span in wanted:  # priority order; skip spans that break the window budget
        trial = _merged(spans + [span])
        if (
            len(trial) <= MAX_WINDOWS
            and sum(hi - lo + 1 for lo, hi in trial) <= MAX_WINDOW_LINES
        ):
            spans.append(span)
    if spans:
        return {
            "mode": "windows",
            "line_windows": _merged(spans),
            "max_bytes": WINDOW_BYTES,
        }
    return {"mode": "head", "bytes": limit}


def _plan_document(doc: Mapping[str, Any], limit: int) -> dict[str, Any]:
    """Head of a long document plus the judge-relevant sections that fit `limit`,
    then the disclosure windows those leave out, within the room left plus
    DISCLOSURE_BYTES (`disclosure_windows` lists them; max_bytes grows to match)."""
    spans = [list(doc["head_lines"])]
    used = DOC_HEAD_BYTES
    for lo, hi, size in doc.get("sections") or []:
        if used + size > limit:
            continue
        spans.append([lo, hi])
        used += size
    sent = _merged(spans)
    extra: list[list[int]] = []
    for lo, hi, size in doc.get("disclosure") or []:
        if any(a <= lo and hi <= b for a, b in sent):
            continue
        if used + size + WINDOW_MARK_BYTES > limit + DISCLOSURE_BYTES:
            continue
        extra.append([lo, hi])
        used += size + WINDOW_MARK_BYTES
    if not extra:
        return {"mode": "sections", "line_windows": sent, "max_bytes": limit}
    return {
        "mode": "sections",
        "line_windows": _merged(spans + extra),
        "max_bytes": limit + DISCLOSURE_BYTES,
        "disclosure_windows": extra,
    }


def annotate_evidence_plan(judge_input: dict[str, Any]) -> None:
    """Record in each evidence item exactly what the judge will be sent.

    A document's disclosure candidates are cut to the windows the plan sends, so
    an input whose excerpts do not change stays byte-identical (and keeps its
    judge result under input-hash reuse).
    """
    lines_by_file: dict[str, list[int]] = {}
    for f in judge_input["static_audit"].get("findings") or []:
        if f.get("file") and f.get("line"):
            lines_by_file.setdefault(str(f["file"]), []).append(int(f["line"]))
    doc_rank = 0
    for item in judge_input.get("evidence_files") or []:
        item["sent"] = plan_excerpt(item, lines_by_file.get(item["path"], []), doc_rank)
        doc_rank += _is_doc(item["path"])
        doc = item.get("doc")
        if doc and "disclosure" in doc:
            used = item["sent"].get("disclosure_windows") or []
            kept = [w for w in doc["disclosure"] if w[:2] in used]
            if kept:
                doc["disclosure"] = kept
            else:
                del doc["disclosure"]


def _excerpt(text: str, plan: Mapping[str, Any], size: int) -> str:
    """Apply a plan to the file text; every cut is marked inside the excerpt."""
    if plan["mode"] == "full":
        return text
    if plan["mode"] == "head":
        body = text.encode("utf-8")[: plan["bytes"]].decode("utf-8", errors="ignore")
        return (
            body
            + f"\n[... excerpt ends: first {plan['bytes']} of {size} bytes sent ...]"
        )
    rows = text.split("\n")
    header = ""
    if plan["mode"] == "sections":  # the outline is extra to the byte cap
        what = (
            "its head and the sections on install, usage, configuration, security, "
            "limitations and cost are sent below"
            if not plan.get("disclosure_windows")
            else "its head, the sections on install, usage, configuration, security, "
            "limitations and cost, and the lines elsewhere on permissions, data "
            "handling, credentials or network access are sent below"
        )
        header = (
            f"# ---- document of {len(rows)} lines; {what}; all headings: "
            + " | ".join(doc_sections(text)["outline"])
            + " ----\n"
        )
    parts: list[str] = []
    for lo, hi in plan["line_windows"]:
        parts.append(f"# ---- original lines {lo}-{hi} of {len(rows)} ----")
        parts.extend(rows[lo - 1 : hi])
    body = "\n".join(parts)
    cap = plan.get("max_bytes", WINDOW_BYTES)
    if len(body.encode("utf-8")) > cap:
        body = body.encode("utf-8")[:cap].decode("utf-8", errors="ignore")
        body += f"\n[... windows cut at {cap} bytes ...]"
    return header + body


def stage_evidence_files(
    source_path: Path,
    evidence_files: Sequence[Mapping[str, Any]],
    findings: Sequence[Mapping[str, Any]],
    target: Path,
    *,
    max_files: int = MAX_EVIDENCE_FILES,
) -> list[str]:
    """Copy the content to send to the judge into `target` (repo-relative paths).

    Each item is cut as its `sent` plan says (see `plan_excerpt`), so judge_input
    states exactly what the judge receives; items from older inputs without a plan
    are planned here the same way. Symlinks and paths outside the source are skipped.
    """
    base = source_path.resolve()
    lines_by_file: dict[str, list[int]] = {}
    for f in findings:
        if f.get("file") and f.get("line"):
            lines_by_file.setdefault(str(f["file"]), []).append(int(f["line"]))
    kept: list[str] = []
    doc_rank = 0
    for item in evidence_files:
        if len(kept) >= max_files:
            break
        src = base / item["path"]
        if not _inside(base, src):
            continue
        text, real = read_resolved(base, src, STAGE_READ_BYTES)
        size = real.stat().st_size
        plan = item.get("sent") or plan_excerpt(
            {**item, "bytes": size, "lines": text.count("\n") + 1},
            lines_by_file.get(item["path"], []),
            doc_rank,
        )
        doc_rank += _is_doc(item["path"])
        body = _excerpt(text, plan, size)
        if real != src:
            body = (
                "# ---- a symlink in the repository; this is the content of its "
                f"target {real.relative_to(base).as_posix()} ----\n" + body
            )
        dest = target / item["path"]
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_text(body, encoding="utf-8")
        kept.append(item["path"])
    return sorted(set(kept), key=lambda v: v.encode("utf-8"))[:32]
