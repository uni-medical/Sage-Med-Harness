"""Plugins the catalog CLI generates from papers (its formal inventory).

Such a plugin is a flat folder of index.mjs, tests.mjs, paper.json and optionally
checks.mjs, plus the manifest.json that lists them; it has no package.json and no
README (src/user-plugin-files.ts and src/generated-plugin-install.ts on `integrate`).
The DSH scanner, the Judge input and the card review recognise it by its manifest;
every other tree is read as before.
"""

from __future__ import annotations

import json
import re
import stat
from collections.abc import Callable
from pathlib import Path
from typing import Any

ENTRY_ID = re.compile(r"^dsh-plugin:user/added/[a-f0-9]{24}$")
REQUIRED_FILES = frozenset({"index.mjs", "tests.mjs", "paper.json"})
ALLOWED_FILES = REQUIRED_FILES | {"checks.mjs"}
# the frozen paper material: listed, but left out where the repository publishes the
# plugins (data/formal-inventory/README.md on `integrate`); every code file is there
PAPER = "paper.json"
# card review: the plugin's own statements, one per line (like @tool/<name>)
DECLARATION = "@plugin/declaration"


def _plain_file(path: Path) -> bool:
    """Ordinary file with no linked/junction ancestor; never resolve first."""
    absolute = path.absolute()
    for item in (*reversed(absolute.parents), absolute):
        try:
            info = item.lstat()
        except OSError:
            return False
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & getattr(
            stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400
        ):
            return False
        if item == absolute:
            return stat.S_ISREG(info.st_mode)
        if not stat.S_ISDIR(info.st_mode):
            return False
    return False


def parse_manifest(
    text: str | None, present: Callable[[str], bool]
) -> dict[str, Any] | None:
    """The manifest when it declares a generated plugin, else None: schema 1, a
    user/added entry id, and the catalog's file set (distinct names from
    ALLOWED_FILES, REQUIRED_FILES among them), every listed file but PAPER present."""
    try:
        manifest = json.loads(text) if text else None
    except json.JSONDecodeError:
        return None
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1:
        return None
    if not ENTRY_ID.fullmatch(str(manifest.get("entryId", ""))):
        return None
    files = manifest.get("files")
    if not isinstance(files, list):
        return None
    paths = [f.get("path") if isinstance(f, dict) else None for f in files]
    names = {p for p in paths if isinstance(p, str)}
    if len(names) != len(paths) or not REQUIRED_FILES <= names <= ALLOWED_FILES:
        return None
    return manifest if all(present(p) for p in names - {PAPER}) else None


def tree_manifest(root: Path) -> dict[str, Any] | None:
    """parse_manifest over a folder; links are not followed."""

    def present(name: str) -> bool:
        return _plain_file(root / name)

    if not present("manifest.json"):
        return None
    text = (root / "manifest.json").read_text("utf-8", errors="replace")
    return parse_manifest(text, present)


def _field(key: str, value: object) -> list[str]:
    """`key: first line`, then each further non-empty line on its own."""
    text = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
    rows = [ln.strip() for ln in text.splitlines() if ln.strip()] or ["（空）"]
    return [f"{key}: {rows[0]}", *rows[1:]]


def declaration_lines(root: Path, manifest: dict[str, Any]) -> list[str]:
    """What the plugin states about itself, one fact per line: entry, files,
    description and harness from manifest.json; the paper names and the limitations
    from paper.json when it is there. The paper text is left out: it describes the
    paper, not the plugin. A paper.json that does not parse raises (the catalog
    checked it)."""
    names = sorted(f["path"] for f in manifest["files"])
    shown = [n if _plain_file(root / n) else f"{n} (absent)" for n in names]
    lines = [f"entry: {manifest['entryId']}", "files: " + ", ".join(shown)]
    lines += _field("description", manifest.get("description") or "")
    harness = manifest.get("harness")
    for key, value in sorted((harness if isinstance(harness, dict) else {}).items()):
        if isinstance(value, list) and all(isinstance(v, str) for v in value):
            value = ", ".join(value)
        lines += _field(f"harness.{key}", value)
    if not _plain_file(root / PAPER):
        return lines
    paper = json.loads((root / PAPER).read_text("utf-8"))
    for material in paper.get("materials") or []:
        lines += _field("paper", material.get("name") or material.get("sha256"))
    for limitation in paper.get("limitations") or []:
        lines += _field("limitation", limitation)
    return lines
