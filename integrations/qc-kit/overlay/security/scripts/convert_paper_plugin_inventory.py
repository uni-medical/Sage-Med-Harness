#!/usr/bin/env python3
"""Convert a paper plugin inventory and its formal-inventory folder into the entry
inventory the QC pipeline reads.

A paper plugin is a DSH plugin generated from a paper (`dsh-med-paper-plugin-
inventory-v1`, exported by the catalog CLI). Its files (index.mjs, tests.mjs,
paper.json, optional checks.mjs, and manifest.json) sit in
formal-inventory/plugins/<id>/<version>/ and, byte for byte, in the install artifact
formal-inventory/artifacts/<id>/<version>.json. The converter checks the folder
against every hash the inventory records, commits each plugin's files to a git tree
with a fixed author and date (the commit id is reproducible) and writes them as a
pinned source snapshot <cache>/paper-plugin__<id>/<commit>/, the form the pipeline's
source gate accepts. Each entry becomes a catalog-style dsh-plugin entry of
repository paper-plugin/<id> at that commit. Fields the catalog collector fills from
a source scan are left empty and marked not collected; the original entry is kept
under `paper_plugin`.

The repository publishes only part of the folder (plugins/ without paper.json, and
checks/). --published-subset converts that part: each plugin's code is checked
against its manifest.json, the manifest against the entry, and the admission report
and receipt against the inventory; the artifact digest, which covers paper.json,
cannot be recomputed. Snapshots and entries record which verification was done.

Usage (security/, safecheck conda Python):
    PYTHONPATH=src python scripts/convert_paper_plugin_inventory.py \\
        --paper-inventory <paper-plugin-inventory.json> \\
        --formal-inventory <data/formal-inventory> --output <entry-inventory.json> \\
        [--cache-root <source cache>] [--entries <file of paper stable ids>] \\
        [--published-subset]
Exit code 0 when every selected entry was checked and written, 2 on the first hash,
identity or file-set mismatch (nothing is written for that entry). An existing
snapshot is reused only when it is identical.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import re
import stat
import subprocess
import sys
import tempfile
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Any

from csgate.v2.closure.source_gate import DEFAULT_SNAPSHOT_ROOTS

LOG = logging.getLogger("convert_paper_plugin_inventory")
PAPER_SCHEMA = "dsh-med-paper-plugin-inventory-v1"
ENTRY_SCHEMA = "entry-inventory-demo-v0.14"  # the catalog inventory the pipeline reads
PREFIX = "formal-inventory/"  # recorded paths are relative to the catalog's data/
PLUGIN_FILES = frozenset({"index.mjs", "tests.mjs", "checks.mjs", "paper.json"})
REQUIRED_FILES = ("index.mjs", "tests.mjs", "paper.json")
MANIFEST = "manifest.json"
ENTRY_ID = re.compile(r"^dsh-plugin:user/added/([a-f0-9]{24})$")
HEX64 = re.compile(r"^[a-f0-9]{64}$")
OWNER = "paper-plugin"
GIT_NAME, GIT_EMAIL = "dsh-med formal inventory", "formal-inventory@dsh-med.invalid"
FULL = "full"  # artifact, install.json and index.json: every recorded hash checked
# the plugins and checks the repository publishes (data/formal-inventory/README.md on
# `integrate`): no artifacts, index.json, install.json or paper.json
PUBLISHED_SUBSET = "published-subset"
UNPUBLISHED = "paper.json"  # the frozen paper material
SUBSET_UNVERIFIED = (
    "artifact digest not recomputed: paper.json is not published; code files "
    "checked against manifest.json, the admission report against the inventory"
)


class FormalInventoryError(ValueError):
    """The formal-inventory folder does not match what the inventory records."""


@dataclass(frozen=True)
class PluginSource:
    """One checked paper plugin: its inventory entry and every file of its folder."""

    entry: dict[str, Any]
    short_id: str
    files: dict[str, bytes]  # manifest.json included
    admitted: bool  # the catalog CLI's installation and integration checks passed
    verification: str = FULL  # FULL or PUBLISHED_SUBSET


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sorted(value: Any) -> Any:
    if isinstance(value, list):
        return [_sorted(v) for v in value]
    if isinstance(value, dict):
        return {k: _sorted(value[k]) for k in sorted(value)}
    return value


def snapshot_digest(value: Any) -> str:
    """sha256 of the catalog CLI's stableJson (src/stable-json.ts on `integrate`):
    keys sorted recursively, two-space indent, one trailing newline. It sorts keys
    with localeCompare; for the ASCII keys of an artifact body that order equals
    Python's, and a different order shows up as a digest mismatch, never silently."""
    text = json.dumps(_sorted(value), indent=2, ensure_ascii=False) + "\n"
    return sha256(text.encode("utf-8"))


def _plain_path(path: Path) -> Path:
    """Reject existing links/reparse points before resolving a caller's path.

    Missing output components are allowed; every existing ancestor must be a
    directory and the leaf an ordinary file/directory. This is a local path
    precondition, not protection against another process replacing paths later.
    """
    absolute = path.absolute()
    for item in (*reversed(absolute.parents), absolute):
        try:
            info = item.lstat()
        except FileNotFoundError:
            continue
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & getattr(
            stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400
        ):
            raise FormalInventoryError(f"{item}: linked paths are not accepted")
        if item != absolute and not stat.S_ISDIR(info.st_mode):
            raise FormalInventoryError(f"{item}: path ancestor is not a directory")
        if not (stat.S_ISDIR(info.st_mode) or stat.S_ISREG(info.st_mode)):
            raise FormalInventoryError(f"{item}: not an ordinary file or directory")
    return absolute.resolve()


def formal_path(formal: Path, recorded: str) -> Path:
    """A path the inventory records (formal-inventory/...), kept inside the folder."""
    if not isinstance(recorded, str) or not recorded.startswith(PREFIX):
        raise FormalInventoryError(f"{recorded}: not under {PREFIX}")
    root = _plain_path(formal)
    path = _plain_path(root / recorded[len(PREFIX) :])
    if not path.is_relative_to(root):
        raise FormalInventoryError(f"{recorded}: leaves the formal-inventory folder")
    return path


def install_rows(inventory: dict[str, Any], formal: Path) -> dict[tuple[str, str], Any]:
    """index.json and install.json checked against the export's recorded hashes; the
    install rows by (entry id, entry version)."""
    snapshot = inventory["snapshot"]
    for key in ("formal_inventory", "formal_install_manifest"):
        ref = snapshot[key]
        path = formal_path(formal, ref["path"])
        if not path.is_file() or sha256(path.read_bytes()) != ref["sha256"]:
            raise FormalInventoryError(f"{path}: missing or sha256 differs from {key}")
    path = formal_path(formal, snapshot["formal_install_manifest"]["path"])
    install = json.loads(path.read_text(encoding="utf-8"))
    if install.get("kind") != "dsh-med-formal-install":
        raise FormalInventoryError(f"{path}: kind {install.get('kind')!r}")
    return {(r["entryId"], r["entryVersion"]): r for r in install["entries"]}


def _artifact_files(entry: dict[str, Any], formal: Path) -> dict[str, bytes]:
    """The install artifact's files after checking its hashes and identity."""
    inst, uid = entry["installation"], entry["stable_id"]
    path = formal_path(formal, inst["artifact"])
    raw = path.read_bytes() if path.is_file() else b""
    if sha256(raw) != inst["artifact_sha256"]:
        raise FormalInventoryError(f"{uid}: {path} missing or sha256 differs")
    artifact = json.loads(raw)
    body = {k: artifact.get(k) for k in ("schemaVersion", "entryId", "entryVersion")}
    body["files"] = artifact.get("files")
    if body["schemaVersion"] != 1 or body["entryId"] != entry["id"]:
        raise FormalInventoryError(f"{uid}: artifact identity {body['entryId']!r}")
    if body["entryVersion"] != entry["entry_version"]:
        raise FormalInventoryError(f"{uid}: artifact version differs")
    paths = [f["path"] for f in body["files"]]
    if len(set(paths)) != len(paths) or not set(paths) <= PLUGIN_FILES:
        raise FormalInventoryError(f"{uid}: artifact file set {sorted(paths)}")
    if not set(REQUIRED_FILES) <= set(paths):
        raise FormalInventoryError(f"{uid}: artifact lacks {REQUIRED_FILES}")
    digest = snapshot_digest(body)
    if not digest == artifact.get("digest") == inst["artifact_digest"]:
        raise FormalInventoryError(f"{uid}: artifact digest differs")
    short = entry["id"].split("/")[-1]
    if inst["source"] != f"user-plugin:{short}@{digest}":
        raise FormalInventoryError(f"{uid}: install source {inst['source']!r}")
    return {f["path"]: f["content"].encode("utf-8") for f in body["files"]}


def _folder_files(entry: dict[str, Any], formal: Path) -> dict[str, bytes]:
    """Every regular file of the plugin's source folder (no subfolders, no links)."""
    short, version = entry["id"].split("/")[-1], entry["entry_version"]
    folder = formal_path(formal, entry["locator"]["definition_file"]).parent
    if folder != (formal / "plugins" / short / version).resolve():
        raise FormalInventoryError(f"{entry['stable_id']}: locator {folder}")
    if formal_path(formal, entry["locator"]["manifest"]) != folder / MANIFEST:
        raise FormalInventoryError(f"{entry['stable_id']}: manifest locator")
    items = sorted(folder.iterdir()) if folder.is_dir() else []
    if not items or any(p.is_symlink() or not p.is_file() for p in items):
        raise FormalInventoryError(f"{entry['stable_id']}: {folder} empty or not flat")
    for item in items:
        _plain_path(item)
    return {p.name: p.read_bytes() for p in items}


def admission_passed(entry: dict[str, Any], formal: Path) -> bool:
    """The entry's admission report and independent check policy, checked against
    their recorded hashes, the report naming this entry and install source and its
    receipt matching; True when the report meets the catalog CLI's own Formal
    export condition (admission 2, installation and integration passed)."""
    uid, evidence = entry["stable_id"], entry.get("evidence") or {}
    for key in ("report", "independent_policy"):
        path = formal_path(formal, evidence[key])
        if not path.is_file() or sha256(path.read_bytes()) != evidence[f"{key}_sha256"]:
            raise FormalInventoryError(f"{uid}: {key} {path} missing or sha256 differs")
    report_path = formal_path(formal, evidence["report"])
    report = json.loads(report_path.read_bytes())
    named = (report.get("entryId"), report.get("entryVersion"), report.get("source"))
    if named != (entry["id"], entry["entry_version"], entry["installation"]["source"]):
        raise FormalInventoryError(f"{uid}: the report names {named}")
    receipt = _plain_path(report_path.parent / "receipt.json")
    if report.get("receiptFile") == receipt.name and (
        not receipt.is_file()
        or sha256(receipt.read_bytes()) != report.get("receiptSha256")
    ):
        raise FormalInventoryError(f"{uid}: receipt missing or sha256 differs")
    passed = (
        report.get("admissionVersion") == 2
        and report.get("receiptFile") == "receipt.json"
        and (report.get("independentCheck") or {}).get("integration", {}).get("passed")
        is True
    )
    if evidence.get("status") == "passed" and not passed:
        raise FormalInventoryError(f"{uid}: evidence says passed, the report does not")
    return passed


def _short_id(entry: dict[str, Any]) -> str:
    uid = entry["stable_id"]
    match = ENTRY_ID.fullmatch(entry.get("id", ""))
    if not match or entry.get("type") != "dsh-plugin":
        raise FormalInventoryError(f"{uid}: not a generated DSH plugin entry")
    if not HEX64.fullmatch(entry.get("entry_version", "")):
        raise FormalInventoryError(f"{uid}: entry_version is not 64 hex")
    return match.group(1)


def check_published(entry: dict[str, Any], formal: Path) -> PluginSource:
    """One entry's published folder: manifest.json names this entry with its
    description and harness, lists the catalog's file set, and every listed file
    but paper.json is there with the listed sha256; the admission report is checked
    against the inventory. The artifact digest cannot be recomputed (SUBSET_UNVERIFIED).
    """
    uid, short = entry["stable_id"], _short_id(entry)
    inst = entry["installation"]
    if inst["source"] != f"user-plugin:{short}@{inst['artifact_digest']}":
        raise FormalInventoryError(f"{uid}: install source {inst['source']!r}")
    files = _folder_files(entry, formal)
    manifest = json.loads(files.get(MANIFEST, b"{}"))
    if (manifest.get("entryId"), manifest.get("entryVersion")) != (
        entry["id"],
        entry["entry_version"],
    ):
        raise FormalInventoryError(f"{uid}: manifest.json identity differs")
    if manifest.get("description") != entry["description"]:
        raise FormalInventoryError(f"{uid}: manifest.json description differs")
    if manifest.get("harness") != (entry.get("details") or {}).get("harness"):
        raise FormalInventoryError(f"{uid}: manifest.json harness differs")
    rows = manifest.get("files", [])
    if not isinstance(rows, list) or any(
        not isinstance(f, dict)
        or not isinstance(f.get("path"), str)
        or not isinstance(f.get("sha256"), str)
        or not HEX64.fullmatch(f["sha256"])
        for f in rows
    ):
        raise FormalInventoryError(f"{uid}: invalid manifest.json file records")
    listed = {f["path"]: f["sha256"] for f in rows}
    if len(listed) != len(rows):
        raise FormalInventoryError(f"{uid}: duplicate manifest.json file path")
    if not set(REQUIRED_FILES) <= set(listed) <= PLUGIN_FILES:
        raise FormalInventoryError(f"{uid}: manifest.json lists {sorted(listed)}")
    if set(files) != (set(listed) - {UNPUBLISHED}) | {MANIFEST}:
        raise FormalInventoryError(f"{uid}: folder files {sorted(files)}")
    if any(sha256(files[n]) != listed[n] for n in files if n != MANIFEST):
        raise FormalInventoryError(f"{uid}: a file's sha256 differs from manifest.json")
    admitted = admission_passed(entry, formal)
    return PluginSource(entry, short, files, admitted, PUBLISHED_SUBSET)


def check_plugin(
    entry: dict[str, Any], formal: Path, rows: dict[tuple[str, str], Any]
) -> PluginSource:
    """One entry's artifact, install row and source folder, checked against each
    other and the inventory."""
    uid, short = entry["stable_id"], _short_id(entry)
    artifact = _artifact_files(entry, formal)
    row = rows.get((entry["id"], entry["entry_version"]))
    inst = entry["installation"]
    if row is None or row.get("type") != "dsh-plugin":
        raise FormalInventoryError(f"{uid}: no dsh-plugin row in install.json")
    if row["source"] != inst["source"] or PREFIX + row["artifact"] != inst["artifact"]:
        raise FormalInventoryError(f"{uid}: install.json row differs")
    files = _folder_files(entry, formal)
    if set(files) != set(artifact) | {MANIFEST}:
        raise FormalInventoryError(f"{uid}: folder files {sorted(files)}")
    if any(files[name] != data for name, data in artifact.items()):
        raise FormalInventoryError(f"{uid}: folder file differs from the artifact")
    manifest = json.loads(files[MANIFEST])
    listed = sorted((f["path"], f["sha256"]) for f in manifest.get("files", []))
    if listed != sorted((n, sha256(d)) for n, d in artifact.items()):
        raise FormalInventoryError(f"{uid}: manifest.json file hashes differ")
    if (manifest.get("entryId"), manifest.get("entryVersion")) != (
        entry["id"],
        entry["entry_version"],
    ):
        raise FormalInventoryError(f"{uid}: manifest.json identity differs")
    return PluginSource(entry, short, files, admission_passed(entry, formal))


class GitTrees:
    """Reproducible commits of plugin files in one scratch object store: no work
    tree, no user or system git config, fixed author and date."""

    def __init__(self, store: Path) -> None:
        self.env = {
            "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
            "HOME": str(store),
            "LC_ALL": "C",
            "GIT_DIR": str(store),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_AUTHOR_NAME": GIT_NAME,
            "GIT_AUTHOR_EMAIL": GIT_EMAIL,
            "GIT_COMMITTER_NAME": GIT_NAME,
            "GIT_COMMITTER_EMAIL": GIT_EMAIL,
        }
        self._git("init", "--bare", "-q", str(store))

    def _git(self, *args: str, data: bytes = b"", **extra: str) -> str:
        done = subprocess.run(
            ["git", *args],
            input=data,
            env={**self.env, **extra},
            capture_output=True,
            check=True,
        )
        return done.stdout.decode().strip()

    def commit(
        self, files: dict[str, bytes], message: str, when: str
    ) -> tuple[str, str]:
        """(commit, tree) of the files as one flat tree."""
        rows = []
        for name in sorted(files):
            blob = self._git("hash-object", "-w", "--stdin", data=files[name])
            rows.append(f"100644 blob {blob}\t{name}\n")
        tree = self._git("mktree", data="".join(rows).encode())
        commit = self._git(
            "commit-tree",
            tree,
            "-m",
            message,
            GIT_AUTHOR_DATE=when,
            GIT_COMMITTER_DATE=when,
        )
        return commit, tree


def _epoch(checked_at: str) -> int:
    return int(datetime.fromisoformat(checked_at.replace("Z", "+00:00")).timestamp())


def _same_snapshot(
    target: Path, files: dict[str, bytes], meta: dict[str, bytes]
) -> bool:
    target = _plain_path(target)
    if not target.is_dir():
        return False
    items = list(target.iterdir())
    for item in items:
        _plain_path(item)
        if not item.is_file():
            return False
    found = {p.name: p.read_bytes() for p in items}
    return found == {**files, **meta}


def write_snapshot(
    cache: Path, src: PluginSource, commit: str, tree: str, completed_at: int
) -> Path:
    """The plugin's files as a ready snapshot in the fetcher's format; an existing
    snapshot must be identical."""
    repository = f"{OWNER}/{src.short_id}"
    cache = _plain_path(cache)
    target = _plain_path(cache / f"{OWNER}__{src.short_id}" / commit)
    inst = src.entry["installation"]
    manifest: dict[str, Any] = {
        "blocked_symlinks": [],
        "file_hashes": {n: sha256(d) for n, d in sorted(src.files.items())},
        "repository": repository,
        "source": {
            "kind": "formal-inventory",
            "entry_id": src.entry["id"],
            "entry_version": src.entry["entry_version"],
            "artifact": inst["artifact"],
            "artifact_sha256": inst["artifact_sha256"],
            "artifact_digest": inst["artifact_digest"],
            "verification": src.verification,
            **({"unverified": SUBSET_UNVERIFIED} if src.verification != FULL else {}),
        },
        "sparse_paths": None,
        "status": "ready",
        "target_commit": commit,
        "total_bytes": sum(len(d) for d in src.files.values()),
        "total_files": len(src.files),
        "tree_hash": tree,
    }
    complete = {
        "repository": repository,
        "target_commit": commit,
        "tree_hash": tree,
        "completed_at": completed_at,
    }
    meta = {
        "snapshot-manifest.json": (json.dumps(manifest, indent=2) + "\n").encode(),
        ".complete": (json.dumps(complete, indent=2) + "\n").encode(),
    }
    if target.exists():
        if not _same_snapshot(target, src.files, meta):
            raise FormalInventoryError(f"{target} exists and differs; not overwritten")
        return target
    _plain_path(target.parent).mkdir(parents=True, exist_ok=True)
    _plain_path(target.parent)
    staging = Path(tempfile.mkdtemp(prefix=".snapshot-", dir=target.parent))
    for name, data in {**src.files, **meta}.items():  # .complete written last
        with (staging / name).open("xb") as handle:
            handle.write(data)
    _plain_path(target)
    staging.rename(target)
    return target


def catalog_entry(src: PluginSource, commit: str) -> dict[str, Any]:
    """A catalog-style dsh-plugin entry; scan-derived fields left empty, marked
    not collected, and the original entry kept under `paper_plugin`."""
    entry, short = src.entry, src.short_id
    repository = f"{OWNER}/{short}"
    files = sorted(src.files)
    entrypoints = [{"name": short, "target": "index.mjs"}]
    return {
        "stable_id": f"entry:{repository}:dsh-plugin:.",
        "id": entry["id"],
        "type": "dsh-plugin",
        "name": entry["name"],
        "description": entry["description"],
        "url": entry["source"].get("url"),
        "license": None,
        "source": {
            "repository": repository,
            "revision": commit,
            "url": entry["source"].get("url"),
        },
        "installation": {
            "kind": "dsh-plugin",
            "group_id": f"install:{repository}:dsh-plugin:.",
            "revision": commit,
            # verified by the catalog CLI's admission; the QC sandbox never ran it:
            # empty platform records, which the panels report as not_collected
            "installation_verified": src.admitted,
            "sandbox_preinstall": {"linux": {}, "windows": {}},
            "qa_outcome": None,
            "missing_fields": [],
            "package": None,
            "version": None,
            "manifest": MANIFEST,
            "entrypoints": entrypoints,
            "dependency_files": [],
            "dependency_requirements": [],
            "environment_variable_refs": [],
            "artifact_url": None,
            "artifact_sha256": None,  # set would mean an external npm/PyPI artifact
            "artifact_integrity_sha512": None,
        },
        "locator": {"definition_file": "index.mjs", "definition_symbol": None},
        "interface": {
            "input": {"evidence_refs": [], "schema": None, "schema_ref": None},
            "output": {"evidence_refs": [], "schema": None, "schema_ref": None},
        },
        "details": entry.get("details") or {},
        "evidence": [],
        "collection": {"issues": []},
        "security_review": {
            "schema_version": 1,
            "assessment_status": "not-assessed",
            "artifact_files": [],
            "dependency_lock": {
                "lockfile_version": None,
                "manager": None,
                "path": None,
                "sha256": None,
            },
            "distribution": {
                "kind": "dsh-plugin",
                "collection_status": "not-collected",
                "artifact_hashes": [],
                "dependency_lock": None,
                "dependency_requirements": [],
                "entrypoints": entrypoints,
                "missing_fields": [],
                "platform_artifacts": [],
                "resolved_version": None,
            },
            "environment_variable_refs": [],
            "missing_evidence": [],
            "runtime_declarations": {
                "collection_status": "not-collected",
                "candidate_source_file_count": len(files),
                "scanned_source_file_count": 0,
                "environment_variable_refs": [],
                "network_endpoints": [],
                "evidence": [],
            },
            "source": {
                "component_evidence": [MANIFEST, "index.mjs"],
                "package_fingerprint": None,
                "repository_revision": commit,
            },
            "source_files": files,
            "tool_interface": None,
        },
        "paper_plugin": {
            k: entry.get(k)
            for k in ("stable_id", "id", "entry_version", "trust", "source")
        }
        | {"installation": entry["installation"], "evidence": entry.get("evidence")}
        | {"verification": src.verification},
    }


def selected_entries(
    inventory: dict[str, Any], ids_file: Path | None
) -> list[dict[str, Any]]:
    entries = inventory["entries"]
    if not isinstance(entries, list) or any(not isinstance(e, dict) for e in entries):
        raise FormalInventoryError("paper inventory entries must be objects")
    ids = [e["stable_id"] for e in entries]
    if any(not isinstance(uid, str) for uid in ids):
        raise FormalInventoryError("paper inventory stable_id must be a string")
    if len(set(ids)) != len(ids):
        raise FormalInventoryError("duplicate stable_id in the paper inventory")
    # The output stable_id and source repository are derived from the generated
    # id, not the paper stable_id or version; two versions would collide too.
    output_ids = [_short_id(e) for e in entries]
    if len(set(output_ids)) != len(output_ids):
        raise FormalInventoryError("duplicate generated output identity in the paper inventory")
    if (inventory.get("counts") or {}).get("entries") not in (None, len(entries)):
        raise FormalInventoryError("counts.entries differs from the entries listed")
    if ids_file is None:
        return entries
    wanted = [x for x in ids_file.read_text(encoding="utf-8").split() if x]
    missing = sorted(set(wanted) - set(ids))
    if missing:
        raise FormalInventoryError(f"--entries not in the inventory: {missing[:3]}")
    return [e for e in entries if e["stable_id"] in set(wanted)]


def convert(
    paper: Path,
    formal: Path,
    output: Path,
    cache: Path,
    ids_file: Path | None,
    published_subset: bool = False,
) -> dict[str, Any]:
    paper, formal = _plain_path(paper), _plain_path(formal)
    output, cache = _plain_path(output), _plain_path(cache)
    ids_file = _plain_path(ids_file) if ids_file is not None else None
    staged = _plain_path(output.with_name(output.name + ".partial"))
    if output == paper or output == ids_file or output.is_relative_to(formal):
        raise FormalInventoryError("output must not overwrite the input inventory or Formal files")
    if (
        cache.parent == cache
        or cache.is_relative_to(formal)
        or output.is_relative_to(cache)
        or cache.is_relative_to(output)
    ):
        raise FormalInventoryError("cache must be separate from Formal files and the output file")
    if cache.exists() and not cache.is_dir():
        raise FormalInventoryError(f"{cache}: cache is not a directory")
    if output.exists() and not output.is_file():
        raise FormalInventoryError(f"{output}: output is not an ordinary file")
    if staged.exists():
        raise FormalInventoryError(f"{staged}: existing partial output is not overwritten")
    raw = paper.read_bytes()
    inventory = json.loads(raw)
    if not isinstance(inventory, dict) or inventory.get("schema_version") != PAPER_SCHEMA:
        raise FormalInventoryError("not a paper plugin inventory object with the expected schema")
    entries = selected_entries(inventory, ids_file)
    if published_subset:
        full = formal_path(formal, inventory["snapshot"]["formal_inventory"]["path"])
        if full.exists():  # never check less than the folder allows
            raise FormalInventoryError(f"{full} exists: convert without the subset")
        sources = [check_published(e, formal) for e in entries]
    else:
        rows = install_rows(inventory, formal)
        sources = [check_plugin(e, formal, rows) for e in entries]
    verification = PUBLISHED_SUBSET if published_subset else FULL
    converted = []
    with tempfile.TemporaryDirectory(prefix="paper-plugin-git-") as store:
        trees = GitTrees(Path(store))
        for src in sources:
            when = _epoch(src.entry["evidence"]["checked_at"])
            message = f"{src.entry['id']}@{src.entry['entry_version']}"
            commit, tree = trees.commit(src.files, message, f"{when} +0000")
            write_snapshot(cache, src, commit, tree, when)
            converted.append(catalog_entry(src, commit))
    snapshot = inventory["snapshot"]
    document = {
        "_locked": False,
        "schema_version": ENTRY_SCHEMA,
        "snapshot": {
            "id": f"paper-plugins-{sha256(raw)[:12]}",
            "kind": "paper-plugin-formal-inventory",
            "source_scanned_on": None,
            "input_sha256": sha256(raw),
            "paper_inventory_schema": PAPER_SCHEMA,
            "formal_inventory": snapshot["formal_inventory"],
            "formal_install_manifest": snapshot["formal_install_manifest"],
            "verification": verification,
            **({"unverified": SUBSET_UNVERIFIED} if published_subset else {}),
        },
        "counts": {
            "entry_count": len(converted),
            "by_type": {"dsh-plugin": len(converted)},
        },
        "collection_policy": {
            "source": "scripts/convert_paper_plugin_inventory.py: files checked "
            "against the formal-inventory hashes; scan-derived fields not collected",
        },
        "entries": converted,
    }
    _plain_path(output.parent).mkdir(parents=True, exist_ok=True)
    _plain_path(staged)
    with staged.open("x", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(document, ensure_ascii=False, indent=2) + "\n")
    _plain_path(output)
    staged.replace(output)
    roles = [(e["details"].get("harness") or {}).get("role") for e in converted]
    return {"entries": len(converted), "roles": {r: roles.count(r) for r in set(roles)}}


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--paper-inventory", type=Path, required=True)
    ap.add_argument("--formal-inventory", type=Path, required=True)
    ap.add_argument("--output", type=Path, required=True)
    ap.add_argument("--cache-root", type=Path, default=DEFAULT_SNAPSHOT_ROOTS[0])
    ap.add_argument("--entries", type=Path, default=None)
    ap.add_argument(
        "--published-subset",
        action="store_true",
        help="the folder as the repository publishes it: plugins/ and checks/ only",
    )
    return ap.parse_args()


def main() -> int:
    args = parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    try:
        summary = convert(
            args.paper_inventory,
            args.formal_inventory,
            args.output,
            args.cache_root,
            args.entries,
            args.published_subset,
        )
    except (FormalInventoryError, OSError, KeyError, TypeError, json.JSONDecodeError) as exc:
        LOG.error("stopped: %s", exc)
        return 2
    LOG.info("wrote %s: %s", args.output, json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
