"""Component documentation from the pinned source, and quote checking against it.

The card review sends each component's documentation to the model as line-numbered
files and checks every quote it returns against the cited file and line of the same
text. Both sides use this module, so the prompt and the checker see identical lines.

Documentation of a component: the main document (SKILL.md for skills; README for the
others, falling back to the repository README), then every other Markdown file under
the component root in path order, until the character limit. Secret-looking values
(``sk-…`` keys) are masked before anything leaves the machine; the checker reads the
same masked lines, so quotes still match.

A tool split out of its MCP server (units-table row with ``tool``) gets its scanned
definition first, as the file ``@tool/<name>`` (name, description, parameters, output,
one fact per line); the server's documentation follows as background.

A plugin the catalog CLI generated from papers has no README: its declaration from
manifest.json and paper.json (csgate.generated_plugin) comes first, as the file
``@plugin/declaration``.
"""

from __future__ import annotations

import re
import threading
from dataclasses import dataclass, field
from functools import cache
from pathlib import Path
from typing import Any

from csgate import generated_plugin
from csgate.v2.closure import source_gate

WS = re.compile(r"\s+")
MARKUP = re.compile(r"[`*]")  # inline markdown the model tends to drop when quoting
LEAD = re.compile(r"^(?:[-*+•>|]\s*|\d+[.)]\s+)+")  # list bullets added or dropped
SECRET = re.compile(
    r"(?<![A-Za-z0-9])sk-(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9](?:[A-Za-z0-9_-]{18,}[A-Za-z0-9])"
)


@dataclass
class Component:
    unit_id: str
    name: str
    description: str
    files: dict[str, list[str]]  # repo-relative path -> lines
    used: list[str]  # files included in the doc, in order
    numbered_doc: str
    # per-file line numbers inside fenced code blocks, filled on first use
    fence_lines: dict[str, set[int]] = field(default_factory=dict, repr=False)
    # split MCP tool: path of its definition file and the server's unit ID
    tool_file: str | None = None
    server_unit_id: str | None = None


TOOL_PREFIX = "@tool/"


def tool_lines(tool: dict[str, Any]) -> list[str]:
    """The scanned tool definition as text lines; every original line stays one line."""
    lines = [f"name: {tool['name']}", f"server: {tool['server_unit_id']}"]
    if tool.get("definition_file"):
        lines.append(f"definition_file: {tool['definition_file']}")
    desc = [ln.strip() for ln in (tool.get("description") or "").splitlines()]
    desc = [ln for ln in desc if ln] or ["（无描述）"]
    lines += ["description: " + desc[0], *desc[1:]]
    if tool.get("params"):
        lines.append("parameters:")
    for p in tool.get("params") or []:
        req = "required" if p["required"] else "optional"
        head = f"- {p['name']} ({p['type'] or 'any'}, {req})"
        text = " ".join((p.get("description") or "").split())
        lines.append(f"{head}: {text}" if text else head)
    for text in tool.get("output") or []:
        lines.append("output: " + " ".join(text.split()))
    return [redact(ln) for ln in lines]


class SourceMissing(Exception):
    """The pinned source of a component cannot be found or verified."""


class _RedactionCount:
    def __init__(self) -> None:
        self.lines = 0
        self._lock = threading.Lock()

    def add(self, n: int) -> None:
        with self._lock:
            self.lines += n


REDACTED = _RedactionCount()


def redact(line: str) -> str:
    out, n = SECRET.subn("sk-<REDACTED>", line)
    if n:
        REDACTED.add(1)
    return out


def source_roots(
    security_root: Path | None,
) -> tuple[tuple[Path, ...], tuple[Path, ...]]:
    """Snapshot and workspace roots of the pinned-source store under a security/ tree
    (default: the tree this package is imported from)."""
    if security_root is None:
        return (
            source_gate.DEFAULT_SNAPSHOT_ROOTS,
            source_gate.DEFAULT_WORKSPACE_ROOTS,
        )
    base = source_gate.SECURITY_ROOT
    return (
        tuple(
            security_root / p.relative_to(base)
            for p in source_gate.DEFAULT_SNAPSHOT_ROOTS
        ),
        tuple(
            security_root / p.relative_to(base)
            for p in source_gate.DEFAULT_WORKSPACE_ROOTS
        ),
    )


@cache
def source_root(repository: str, revision: str, security_root: Path | None) -> Path:
    snapshots, workspaces = source_roots(security_root)
    ref = source_gate.resolve_verified_source(
        repository, revision, snapshots, workspaces
    )
    path = getattr(ref, "path", None)
    if not path:
        raise SourceMissing(f"{repository}@{revision}: {ref}")
    return Path(path)


def pick_files(root: Path, croot: Path, kind: str) -> list[Path]:
    names = (["SKILL.md", "skill.md"] if kind == "agent_skill" else []) + [
        "README.md",
        "readme.md",
        "README.rst",
        "README",
    ]
    main = next(
        (croot / n for n in names if (croot / n).is_file()),
        next((root / n for n in names if (root / n).is_file()), None),
    )
    files = [main] if main else []
    if croot.is_dir():
        files += sorted(
            p
            for p in croot.rglob("*.md")
            if p.is_file() and ".git" not in p.parts and p != main
        )
    return files


def load_component(
    unit: dict[str, Any],
    revision: str,
    doc_limit: int,
    security_root: Path | None = None,
) -> Component:
    """Line-numbered documentation of one unit (a units-table row) at its revision."""
    root = source_root(unit["repository"], revision, security_root)
    files: dict[str, list[str]] = {}
    used: list[str] = []
    parts: list[str] = []
    size = 0
    tool = unit.get("tool")
    tool_file = None
    if tool:
        tool_file = TOOL_PREFIX + tool["name"]
        lines = tool_lines(tool)
        files[tool_file] = lines
        used.append(tool_file)
        numbered = "\n".join(f"{i:>4}: {ln}" for i, ln in enumerate(lines, 1))
        parts.append(f"<<<FILE {tool_file}>>>\n" + numbered)
    croot = root / unit["component_root"]
    manifest = None if tool else generated_plugin.tree_manifest(croot)
    if manifest is not None:
        lines = [
            redact(ln) for ln in generated_plugin.declaration_lines(croot, manifest)
        ]
        files[generated_plugin.DECLARATION] = lines
        used.append(generated_plugin.DECLARATION)
        numbered = "\n".join(f"{i:>4}: {ln}" for i, ln in enumerate(lines, 1))
        parts.append(f"<<<FILE {generated_plugin.DECLARATION}>>>\n" + numbered)
    for f in pick_files(root, croot, unit["type"]):
        text = f.read_text(encoding="utf-8", errors="replace")
        if size and size + len(text) > doc_limit:
            break
        rel = str(f.relative_to(root))
        lines = [redact(ln) for ln in text.splitlines()]
        files[rel] = lines
        used.append(rel)
        numbered = "\n".join(f"{i:>4}: {ln}" for i, ln in enumerate(lines, 1))
        parts.append(f"<<<FILE {rel}>>>\n" + numbered)
        size += len(text)
    return Component(
        unit["unit_id"],
        unit["name"],
        (tool or {}).get("description") or unit.get("description") or "",
        files,
        used,
        "\n".join(parts),
        tool_file=tool_file,
        server_unit_id=(tool or {}).get("server_unit_id"),
    )


def normalize(s: str) -> str:
    """Same on quote and source: drop backticks and asterisks, collapse spaces."""
    return WS.sub(" ", MARKUP.sub("", s)).strip()


def resolve_file(c: Component, cited: object) -> str | None:
    """Exact path, else the single component file whose path ends with the cited one."""
    if not isinstance(cited, str) or not cited.strip():
        return None
    cited = cited.strip()
    if cited.startswith("<<<FILE"):  # model copied the whole marker line
        cited = cited[len("<<<FILE") :].rstrip(">").strip()
    if cited in c.files:  # exact first: paths may start with a dot dir (.claude/)
        return cited
    while cited.startswith(
        "./"
    ):  # drop only a literal "./", never the dot of ".claude"
        cited = cited[2:]
    if cited in c.files:
        return cited
    hits = [f for f in c.files if f == cited or f.endswith("/" + cited)]
    return hits[0] if len(hits) == 1 else None  # ambiguous (two README.md) -> reject


def verify_evidence(c: Component, ev: dict[str, Any], window: int = 1) -> bool:
    """True when the quote is on the cited line (± window); stores the resolved path."""
    path = resolve_file(c, ev.get("file"))
    if path is None:
        return False
    ev["file"] = path
    lines = c.files.get(path)
    if not lines:
        return False
    ln = ev.get("line")
    if not isinstance(ln, int) or not 1 <= ln <= len(lines):
        return False
    q = LEAD.sub("", normalize(ev.get("quote", "")))
    if len(q) < 4:
        return False
    lo, hi = max(1, ln - window), min(len(lines), ln + window)
    hay = normalize(" ".join(lines[lo - 1 : hi]))
    return q in hay


def code_lines(c: Component, path: str) -> set[int]:
    """1-based line numbers inside ``` / ~~~ fenced blocks of a markdown file."""
    if path not in c.fence_lines:
        inside, out = False, set()
        for i, ln in enumerate(c.files[path], 1):
            if ln.lstrip().startswith(("```", "~~~")):
                inside = not inside
                out.add(i)
            elif inside:
                out.add(i)
        c.fence_lines[path] = out
    return c.fence_lines[path]
