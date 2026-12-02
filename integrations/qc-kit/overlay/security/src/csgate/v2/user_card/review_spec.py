"""Card review: request messages and validation of the model's reply.

One request per component returns, each claim backed by a quote that is checked
mechanically against the pinned documentation (source_docs.verify_evidence):
  - function: primary category (fixed list) + 1–3 concrete sub-labels (open vocabulary:
    a seed sub-label when one fits, otherwise a new short one, marked new);
  - cost: cost drivers and cost disclosures (fixed type lists, "其他:<x>" allowed); the
    cost axis score is computed from these by cost_score, not by the model;
  - medical: 医学相关内容 items A1–D6 under strict rules, plus deterministic subject
    gates (a quote must name the item's subject: a patient for C2, a database for B4).
Seed sub-labels come from a taxonomy JSON (empty in the discovery wave) and are part of
the fixed system text, so the vocabulary can be revised between waves.

A tool split out of its MCP server is reviewed as that tool: the user message says so,
and sub-label and medical evidence must quote the tool's own definition file
(``@tool/<name>``); cost and author statements may quote the server's documents. The
system text and every other component's message are unchanged.

A plugin the catalog CLI generated from papers has no README; the user message says
that its declaration (``@plugin/declaration``) is its documentation.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from csgate.generated_plugin import DECLARATION
from csgate.v2.user_card import review_prompt as rp
from csgate.v2.user_card.source_docs import Component, code_lines, verify_evidence

TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{3,}")
MD_HEADING = re.compile(r"^#{1,6}\s")
CJK = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")


def b4_gate(quotes: list[str]) -> bool:
    if any(rp.B4_SOURCE.search(q) or rp.B4_ACRONYM.search(q) for q in quotes):
        return True
    if any(rp.B4_GENERAL.search(q) for q in quotes):
        return False
    return any(rp.B4_TERM.search(q) for q in quotes)


def subject_ok(code: str, quotes: list[str]) -> bool:
    if code == "B4":
        return b4_gate(quotes)
    gate = rp.SUBJECT_RE.get(code)
    return gate is None or any(gate.search(q) for q in quotes)


def visible_len(q: str) -> int:
    """Length with CJK characters counted twice (each carries about two Latin ones)."""
    q = re.sub(r"\s", "", q)
    return len(q) + len(CJK.findall(q))


def weak_quote(c: Component, e: dict[str, Any], allow_heading: bool = False) -> bool:
    """A markdown heading (outside code blocks), a table header row or a near-empty
    quote is not evidence of a capability. Headings are allowed for sub-labels."""
    if visible_len(e.get("quote", "")) < 12:
        return True
    lines = c.files[e["file"]]
    line = lines[e["line"] - 1].strip()
    if (
        not allow_heading
        and MD_HEADING.match(line)
        and e["line"] not in code_lines(c, e["file"])
    ):
        return True
    nxt = lines[e["line"]] if e["line"] < len(lines) else ""
    return line.startswith("|") and bool(TABLE_SEP.match(nxt))


def checked_evidence(
    c: Component, e: object, allow_heading: bool = False
) -> dict[str, Any] | None:
    if not isinstance(e, dict):
        return None
    e = dict(e)
    # verify_evidence resolves e["file"] to the full component path
    if not verify_evidence(c, e) or weak_quote(c, e, allow_heading):
        return None
    return {
        "file": e["file"],
        "line": e["line"],
        "quote": e["quote"],
        "in_code": e["line"] in code_lines(c, e["file"]),
    }


def typed_rows(
    c: Component,
    rows: object,
    vocab: list[str],
    cap: int,
    errors: list[str],
    what: str,
) -> list[dict[str, Any]]:
    out = []
    for r in (rows or [])[:cap] if isinstance(rows, list) else []:
        t = str(r.get("type", "")).strip()
        if t not in vocab and not t.startswith("其他:"):
            errors.append(f"{what}: type out of vocab {t!r}")
            continue
        ev = checked_evidence(c, r.get("evidence"))
        if ev is None:
            errors.append(f"{what} {t}: evidence rejected")
            continue
        out.append({"type": t, "evidence": ev})
    return out


def function_part(
    c: Component, fn: dict[str, Any], errors: list[str]
) -> dict[str, Any]:
    primary = fn.get("primary")
    if primary not in rp.FUNCTION_TYPES:
        errors.append(f"function.primary out of vocab {primary!r}")
        primary = None
    secondary = (
        fn.get("secondary") if fn.get("secondary") in rp.FUNCTION_TYPES else None
    )
    subs = []
    for s in (fn.get("sub_labels") or [])[: rp.LIMITS["sub_labels"]]:
        label = str(s.get("label", "")).strip()
        ev = checked_evidence(c, s.get("evidence"), allow_heading=True)
        if not label or len(label) > 20:
            errors.append(f"sub_label bad: {label!r}")
        elif ev is None:
            errors.append(f"sub_label {label}: evidence rejected")
        elif c.tool_file and ev["file"] != c.tool_file:
            errors.append(f"sub_label {label}: evidence not from the tool definition")
        else:
            subs.append(
                {
                    "label": label,
                    "new": bool(s.get("new")),
                    "definition": s.get("definition", ""),
                    "evidence": ev,
                }
            )
    return {"primary": primary, "secondary": secondary, "sub_labels": subs}


def medical_items(
    c: Component, med: dict[str, Any], errors: list[str]
) -> list[dict[str, Any]]:
    items = []
    for it in (med.get("items") or [])[: rp.LIMITS["medical"]]:
        code = it.get("code")
        if code not in rp.MEDICAL:
            errors.append(f"medical code out of vocab {code!r}")
            continue
        raw = (it.get("evidence") or [])[: rp.LIMITS["evidence"]]
        evs = [e for e in (checked_evidence(c, x) for x in raw) if e]
        if not evs:
            errors.append(f"{code}: evidence rejected")
            continue
        if c.tool_file:
            evs = [e for e in evs if e["file"] == c.tool_file]
            if not evs:
                errors.append(f"{code}: evidence not from the tool definition")
                continue
        if not subject_ok(code, [e["quote"] for e in evs]):
            errors.append(f"{code}: no quote names the subject (gate)")
            continue
        items.append(
            {
                "code": code,
                "text": it.get("text", ""),
                "evidence": evs,
                "expert_review": code in rp.EXPERT_REVIEW,
            }
        )
    return items


def validate(c: Component, reply: dict[str, Any]) -> dict[str, Any]:
    """Keep only claims whose quotes check out; each dropped claim is in errors."""
    errors: list[str] = []
    function = function_part(c, reply.get("function") or {}, errors)
    cost = reply.get("cost") or {}
    drivers = typed_rows(
        c,
        cost.get("drivers"),
        rp.COST_DRIVERS,
        rp.LIMITS["drivers"],
        errors,
        "driver",
    )
    discl = typed_rows(
        c,
        cost.get("disclosures"),
        rp.COST_DISCLOSURES,
        rp.LIMITS["disclosures"],
        errors,
        "disclosure",
    )
    med = reply.get("medical") or {}
    items = medical_items(c, med, errors)
    none = bool(med.get("no_medical_content")) and not items
    if med.get("no_medical_content") and items:
        errors.append("no_medical_content=true but items asserted")
    stmts = []
    for s in (reply.get("author_statements") or [])[: rp.LIMITS["statements"]]:
        ev = checked_evidence(c, s.get("evidence"))
        if ev:
            stmts.append({"text": s.get("text", ""), "evidence": ev})
    audience = reply.get("audience")
    audience = audience if audience in rp.AUDIENCES else "未说明"
    return {
        "unit_id": c.unit_id,
        "function": function,
        "cost": {"drivers": drivers, "disclosures": discl},
        "medical": {
            "items": items,
            "no_medical_content": none,
            "none_reason": med.get("none_reason", "") if none else "",
        },
        "audience": audience,
        "author_statements": stmts,
        "expert_review": any(i["expert_review"] for i in items),
        "valid": not errors and function["primary"] is not None,
        "errors": errors,
        # flat fields used by the runner's health checks
        "no_medical_content": none,
        "items": items,
    }


@dataclass(frozen=True)
class ReviewSpec:
    """The fixed system text for one taxonomy version, plus the reply checker."""

    taxonomy: dict[str, Any] = field(default_factory=dict)
    taxonomy_path: str | None = None

    @classmethod
    def from_taxonomy_file(cls, path: Path | None) -> ReviewSpec:
        if path is None:
            return cls()
        return cls(json.loads(path.read_text("utf-8")), str(path))

    @property
    def prompt_text(self) -> str:
        return rp.SYSTEM_PROMPT + "\n\n" + rp.instructions(self.taxonomy)

    def messages(self, c: Component) -> list[dict[str, str]]:
        """All fixed text in the system message (identical prefix across requests, so
        cacheable); the user message carries only the component."""
        desc = (c.description or "").strip() or "（无简介）"
        scope = ""
        if c.tool_file:
            scope = (
                f"审核对象：MCP 服务 {c.server_unit_id} 中的一个工具，只审核这个工具。"
                f"`{c.tool_file}` 是扫描得到的该工具定义（名称、描述、参数、输出）；"
                "其余文件是整个服务的说明，只作背景。功能子标签与医学相关内容只按"
                f"这个工具本身做的事判断，证据必须引用 `{c.tool_file}`，"
                "引用其他文件的会被退回；成本与作者声明可以引用服务的说明。\n"
            )
        elif DECLARATION in c.files:
            scope = (
                "审核对象：由论文生成的 DSH 插件，没有 README。"
                f"`{DECLARATION}` 是从它的 manifest.json 与 paper.json（有时没有）"
                "读出的声明（简介、装配角色，以及 paper.json 中所依据的论文与局限），"
                "每行一条，就是它的说明文件。\n"
            )
        user = (
            f"{scope}组件名称：{c.name}\n组件简介：{desc}\nunit_id：{c.unit_id}\n\n"
            f"=== 说明文件开始 ===\n{c.numbered_doc}\n=== 说明文件结束 ==="
        )
        return [
            {"role": "system", "content": self.prompt_text},
            {"role": "user", "content": user},
        ]

    def validate(self, c: Component, reply: dict[str, Any]) -> dict[str, Any]:
        return validate(c, reply)
