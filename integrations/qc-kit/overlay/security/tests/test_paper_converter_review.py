"""Independent converter boundary tests; synthetic files only, no plugin execution.

Set QC_REVIEW_SECURITY_ROOT to a reviewed, isolated QC security/ directory. This
file intentionally fails for unsafe behavior; missing symlink privileges skip only
the specific symlink test. No model, network, dependency installer or Host is used.
"""

from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import os
import sys
from pathlib import Path

import pytest


def _reviewed_fixtures():
    value = os.environ.get("QC_REVIEW_SECURITY_ROOT")
    if not value:
        raise RuntimeError("QC_REVIEW_SECURITY_ROOT must name the reviewed QC security directory")
    root = Path(value).resolve(strict=True)
    source = root / "tests" / "test_paper_plugin_inventory.py"
    if not source.is_file():
        raise RuntimeError(f"required pinned upstream fixture module is missing: {source}")
    sys.path.insert(0, str(root / "src"))
    spec = importlib.util.spec_from_file_location("paper_converter_review_fixture", source)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def fx():
    return _reviewed_fixtures()


def _published(fx, tmp_path: Path):
    paper, formal = fx.make_formal(tmp_path, {"alpha": fx.plugin_files("alpha")})
    fx.to_published(formal)
    return paper, formal


def _convert(fx, tmp_path: Path, paper: Path, formal: Path, *, output=None, cache=None):
    return fx.cpi.convert(
        paper,
        formal,
        output or tmp_path / "out" / "entry-inventory.json",
        cache or tmp_path / "cache",
        None,
        published_subset=True,
    )


def _dump(path: Path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _symlink_or_skip(link: Path, target: Path, *, directory=False):
    try:
        link.symlink_to(target, target_is_directory=directory)
    except OSError as exc:
        if exc.errno in {1, 13, 38, 95} or getattr(exc, "winerror", None) == 1314:
            pytest.skip(f"symlink privilege or support unavailable: {exc}")
        raise


def test_published_code_hash_mismatch_rejects_before_writes(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    next((formal / "plugins").rglob("index.mjs")).write_text("export default 'changed'\n")
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal)
    assert not (tmp_path / "out").exists()
    assert not (tmp_path / "cache").exists()


def test_different_source_stable_ids_cannot_duplicate_output_identity(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    inventory = json.loads(paper.read_text(encoding="utf-8"))
    duplicate = copy.deepcopy(inventory["entries"][0])
    duplicate["stable_id"] = "paper-plugin:" + hashlib.sha256(b"different-record").hexdigest()
    inventory["entries"].append(duplicate)
    inventory["counts"]["entries"] = 2
    _dump(paper, inventory)
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal)
    assert not (tmp_path / "out").exists()
    assert not (tmp_path / "cache").exists()


def test_repeated_published_manifest_file_is_not_silently_collapsed(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    manifest_file = next((formal / "plugins").rglob("manifest.json"))
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))
    manifest["files"].append(copy.deepcopy(manifest["files"][0]))
    _dump(manifest_file, manifest)
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal)
    assert not (tmp_path / "out").exists()
    assert not (tmp_path / "cache").exists()


def _written_snapshot(tmp_path):
    document = json.loads((tmp_path / "out" / "entry-inventory.json").read_text(encoding="utf-8"))
    source = document["entries"][0]["source"]
    return tmp_path / "cache" / source["repository"].replace("/", "__") / source["revision"]


def test_extra_snapshot_directory_must_not_be_reused(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    _convert(fx, tmp_path, paper, formal)
    snapshot = _written_snapshot(tmp_path)
    extra = snapshot / "extra"
    extra.mkdir()
    payload = extra / "unrecorded.mjs"
    payload.write_text("export const syntheticUnrecorded = 1\n")
    output = tmp_path / "second" / "inventory.json"
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal, output=output)
    assert not output.exists()
    assert payload.read_text() == "export const syntheticUnrecorded = 1\n"


def test_output_partial_link_cannot_overwrite_a_sentinel(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    output = tmp_path / "out" / "inventory.json"
    output.parent.mkdir()
    sentinel = tmp_path / "sentinel.txt"
    original = b"do not change this synthetic sentinel\n"
    sentinel.write_bytes(original)
    _symlink_or_skip(output.with_name(output.name + ".partial"), sentinel)
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal, output=output)
    assert sentinel.read_bytes() == original
    assert not output.exists()


def test_cache_parent_link_cannot_redirect_writes(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    outside = tmp_path / "outside-cache"
    outside.mkdir()
    cache = tmp_path / "linked-cache"
    _symlink_or_skip(cache, outside, directory=True)
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal, cache=cache)
    assert list(outside.iterdir()) == []
    assert not (tmp_path / "out").exists()


def test_existing_snapshot_file_link_is_not_a_pinned_file(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    _convert(fx, tmp_path, paper, formal)
    snapshot = _written_snapshot(tmp_path)
    original = snapshot / "index.mjs"
    other = tmp_path / "external-index.mjs"
    other.write_bytes(original.read_bytes())
    original.unlink()
    _symlink_or_skip(original, other)
    output = tmp_path / "second" / "inventory.json"
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal, output=output)
    assert not output.exists()
    assert original.is_symlink()


def test_formal_internal_directory_link_is_not_silently_resolved(fx, tmp_path):
    paper, formal = _published(fx, tmp_path)
    physical = formal / "actual-plugins"
    (formal / "plugins").rename(physical)
    _symlink_or_skip(formal / "plugins", physical, directory=True)
    with pytest.raises(fx.cpi.FormalInventoryError):
        _convert(fx, tmp_path, paper, formal)
    assert not (tmp_path / "out").exists()
    assert not (tmp_path / "cache").exists()


def test_optional_paper_link_cannot_supply_external_declaration(fx, tmp_path):
    from csgate import generated_plugin

    _paper, formal = _published(fx, tmp_path)
    folder = next((formal / "plugins").rglob("manifest.json")).parent
    external = tmp_path / "external-paper.json"
    sentinel = "SYNTHETIC_EXTERNAL_PAPER_SENTINEL"
    _dump(external, {"materials": [{"name": sentinel}], "limitations": [sentinel]})
    _symlink_or_skip(folder / "paper.json", external)
    manifest = generated_plugin.tree_manifest(folder)
    if manifest is None:
        return  # Rejecting this non-regular source is a safe outcome.
    try:
        lines = generated_plugin.declaration_lines(folder, manifest)
    except (ValueError, OSError):
        return  # An explicit source-path rejection is also a safe outcome.
    assert sentinel not in "\n".join(lines), "optional paper symlink must never provide model input"
