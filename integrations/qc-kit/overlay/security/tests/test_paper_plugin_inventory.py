"""Paper plugin inventories: the formal-inventory folder is checked against every
recorded hash, each plugin becomes a pinned snapshot the source gate accepts, and the
converted entries go through the pipeline's own inventory conversion."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import subprocess
import sys
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

from csgate.v2.closure import source_gate

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"


def load_script(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name, SCRIPTS / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


cpi = load_script("convert_paper_plugin_inventory")


def _hex(seed: str, n: int) -> str:
    return hashlib.sha256(seed.encode()).hexdigest()[:n]


def _dump(value: Any) -> bytes:  # JSON.stringify(value, null, 2) + "\n"
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def plugin_files(name: str) -> dict[str, str]:
    """index.mjs, tests.mjs and paper.json as src/entry-add-paper.ts writes them."""
    paper = {
        "materials": [
            {
                "name": f"{name}.pdf",
                "sha256": _hex(name, 64),
                "source": f"/papers/{name}.pdf",
                "text": f"{name} 方法\n第二段",
            }
        ],
        "limitations": [f"{name} 只在模拟任务上验证"],
        "harness": {"role": "orchestration"},
    }
    return {
        "index.mjs": f"export default {{ name: '{name}' }}\n",
        "tests.mjs": "import assert from 'node:assert'\nassert.ok(true)\n",
        "paper.json": json.dumps(paper, ensure_ascii=False, indent=2),
    }


def make_formal(tmp: Path, plugins: dict[str, dict[str, str]]) -> tuple[Path, Path]:
    """data/formal-inventory and a paper plugin inventory over it, written the way
    the catalog CLI writes them (src/formal-inventory.ts, user-plugin-files.ts,
    generated-plugin-install.ts on `integrate`)."""
    data = tmp / "data"
    formal = data / "formal-inventory"
    entries, install = [], []
    for name, contents in plugins.items():
        short, version = _hex(name, 24), _hex("v" + name, 64)
        entry_id = f"dsh-plugin:user/added/{short}"
        files = [{"path": p, "content": c} for p, c in sorted(contents.items())]
        body = {
            "schemaVersion": 1,
            "entryId": entry_id,
            "entryVersion": version,
            "files": files,
        }
        digest = cpi.snapshot_digest(body)
        artifact = _dump({**body, "digest": digest})
        art_rel = f"artifacts/{short}/{version}.json"
        (formal / art_rel).parent.mkdir(parents=True)
        (formal / art_rel).write_bytes(artifact)
        folder = formal / "plugins" / short / version
        folder.mkdir(parents=True)
        for f in files:
            (folder / f["path"]).write_text(f["content"], encoding="utf-8", newline="\n")
        manifest = {
            "_locked": False,
            "schemaVersion": 1,
            "entryId": entry_id,
            "entryVersion": version,
            "description": f"{name} 插件",
            "harness": {"role": "orchestration"},
            "inventory": "../../../index.json",
            "files": [
                {"path": f["path"], "sha256": cpi.sha256(f["content"].encode())}
                for f in files
            ],
        }
        (folder / "manifest.json").write_bytes(_dump(manifest))
        source = f"user-plugin:{short}@{digest}"
        checks = formal / "checks" / short
        (checks / "c1").mkdir(parents=True)
        (checks / "independent").mkdir()
        policy = f"independent/{_hex('i' + name, 8)}.mjs"
        receipt = _dump({"plan": {"resolvedSource": source}})
        report = _dump(
            {"admissionVersion": 2, "entryId": entry_id, "entryVersion": version,
             "source": source, "receiptFile": "receipt.json",
             "receiptSha256": cpi.sha256(receipt),
             "independentCheck": {"integration": {"passed": True},
                                  "policy": {"file": policy}}}  # fmt: skip
        )
        (checks / "c1" / "result.json").write_bytes(report)
        (checks / "c1" / "receipt.json").write_bytes(receipt)
        (checks / policy).write_text("export const runtimeCheck = () => true\n")
        install.append(
            {
                "entryId": entry_id,
                "entryVersion": version,
                "type": "dsh-plugin",
                "source": source,
                "artifact": art_rel,
                "evidence": f"checks/{short}/c/result.json",
            }
        )
        rel = f"formal-inventory/plugins/{short}/{version}"
        entries.append(
            {
                "id": entry_id,
                "stable_id": "paper-plugin:" + _hex("s" + name, 64),
                "entry_version": version,
                "type": "dsh-plugin",
                "name": f"{name} 插件",
                "description": f"{name} 插件",
                "trust": "formal",
                "source": {
                    "kind": "literature",
                    "number": 1,
                    "label": name,
                    "title": f"{name} paper",
                    "url": f"https://arxiv.org/abs/{name}",
                    "pdf_sha256": _hex("p" + name, 64),
                },
                "locator": {
                    "definition_file": f"{rel}/index.mjs",
                    "manifest": f"{rel}/manifest.json",
                },
                "installation": {
                    "kind": "dsh-plugin",
                    "source": source,
                    "artifact": "formal-inventory/" + art_rel,
                    "artifact_sha256": cpi.sha256(artifact),
                    "artifact_digest": digest,
                    "installability": "ready",
                    "requires_allow_unreviewed": True,
                },
                "details": {"harness": {"role": "orchestration"}},
                "evidence": {
                    "admission_version": 2,
                    "status": "passed",
                    "checked_at": "2026-11-24T10:06:46.268Z",
                    "report": f"formal-inventory/checks/{short}/c1/result.json",
                    "report_sha256": cpi.sha256(report),
                    "independent_policy": f"formal-inventory/checks/{short}/{policy}",
                    "independent_policy_sha256": cpi.sha256(
                        (checks / policy).read_bytes()
                    ),
                    "native_session_replay": True,
                },
            }
        )
    index = _dump({"kind": "dsh-med-user-inventory", "entries": []})
    (formal / "index.json").write_bytes(index)
    install_doc = _dump(
        {"_locked": False, "schemaVersion": 1, "kind": "dsh-med-formal-install",
         "inventoryDigest": "d", "entries": install}  # fmt: skip
    )
    (formal / "install.json").write_bytes(install_doc)
    snapshot = {
        "formal_inventory": {
            "path": "formal-inventory/index.json",
            "sha256": cpi.sha256(index),
        },
        "formal_install_manifest": {
            "path": "formal-inventory/install.json",
            "sha256": cpi.sha256(install_doc),
        },
    }
    inventory = {
        "_locked": False,
        "schema_version": cpi.PAPER_SCHEMA,
        "snapshot": snapshot,
        "counts": {"entries": len(entries)},
        "entries": entries,
    }
    paper = data / "paper-plugin-inventory.json"
    paper.write_bytes(_dump(inventory))
    return paper, formal


def run(tmp: Path, paper: Path, formal: Path) -> dict[str, Any]:
    out = tmp / "out" / "entry-inventory.json"
    cpi.convert(paper, formal, out, tmp / "cache", None)
    return json.loads(out.read_text(encoding="utf-8"))


def test_snapshot_digest_matches_the_catalog_cli_stable_json(tmp_path: Path) -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("node not on PATH")
    value = {
        "schemaVersion": 1,
        "entryId": "dsh-plugin:user/added/" + "a" * 24,
        "entryVersion": "b" * 64,
        "files": [{"path": "index.mjs", "content": "x = '\\u4e2d' // 中文\n\t\"q\""}],
    }
    port = (  # src/stable-json.ts + src/snapshot-digest.ts on `integrate`
        "const {createHash}=require('node:crypto');"
        "const sort=v=>Array.isArray(v)?v.map(sort):v!==null&&typeof v==='object'?"
        "Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))"
        ".map(([k,c])=>[k,sort(c)])):v;"
        "const v=JSON.parse(require('node:fs').readFileSync(0,'utf8'));"
        "process.stdout.write(createHash('sha256')"
        ".update(JSON.stringify(sort(v),null,2)+'\\n').digest('hex'))"
    )
    done = subprocess.run(
        [node, "-e", port], input=json.dumps(value), capture_output=True, text=True
    )
    assert done.returncode == 0, done.stderr
    assert cpi.snapshot_digest(value) == done.stdout


def test_converted_plugins_are_pinned_snapshots_the_pipeline_accepts(
    tmp_path: Path,
) -> None:
    paper, formal = make_formal(tmp_path, {"alpha": plugin_files("alpha")})
    doc = run(tmp_path, paper, formal)
    (entry,) = doc["entries"]
    repo, commit = entry["source"]["repository"], entry["source"]["revision"]
    assert entry["stable_id"] == f"entry:{repo}:dsh-plugin:."
    assert entry["paper_plugin"]["stable_id"].startswith("paper-plugin:")
    assert entry["installation"]["artifact_sha256"] is None  # not an npm/PyPI artifact
    assert entry["installation"]["installation_verified"] is True  # admission report
    assert entry["installation"]["group_id"] == f"install:{repo}:dsh-plugin:."
    ref = source_gate.resolve_verified_source(repo, commit, (tmp_path / "cache",), ())
    assert getattr(ref, "kind", None) == "snapshot", ref
    snap = Path(ref.path)  # type: ignore[union-attr]
    names = {"index.mjs", "tests.mjs", "paper.json", "manifest.json"}
    assert names <= {p.name for p in snap.iterdir()}
    work = tmp_path / "t"  # an independent git computes the same tree id
    subprocess.run(["git", "init", "-q", str(work)], check=True)
    for name in names:
        shutil.copyfile(snap / name, work / name)
    subprocess.run(["git", "-C", str(work), "add", "."], check=True)
    tree = subprocess.run(
        ["git", "-C", str(work), "write-tree"],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    assert tree == ref.tree_hash  # type: ignore[union-attr]
    again = run(tmp_path, paper, formal)  # reproducible commit, snapshot reused
    assert again["entries"][0]["source"]["revision"] == commit


def test_entries_go_through_the_pipeline_inventory_conversion(tmp_path: Path) -> None:
    plugins = {n: plugin_files(n) for n in ("alpha", "beta")}
    plugins["beta"]["checks.mjs"] = "export const ok = true\n"
    paper, formal = make_formal(tmp_path, plugins)
    doc = run(tmp_path, paper, formal)
    shaped, _stats = load_script("convert_entry_inventory").convert(doc, None)
    repos = shaped["repositories"]
    assert len(repos) == 2
    for repo in repos:
        (component,) = repo["components"]["dsh-plugin"]
        assert component["component_id"] == "dsh-plugin:."
        assert component["install_facts"]["kind"] == "dsh-plugin"


def tamper_artifact(formal: Path) -> None:
    art = next((formal / "artifacts").rglob("*.json"))
    art.write_bytes(art.read_bytes().replace(b"alpha", b"alphb", 1))


def tamper_folder(formal: Path) -> None:
    (next((formal / "plugins").rglob("index.mjs"))).write_text("export default 1\n")


def extra_file(formal: Path) -> None:
    (next((formal / "plugins").rglob("index.mjs")).parent / "x.mjs").write_text("1\n")


def tamper_index(formal: Path) -> None:
    (formal / "index.json").write_text("{}\n")


def tamper_report(formal: Path) -> None:
    (next((formal / "checks").rglob("result.json"))).write_text("{}\n")


@pytest.mark.parametrize(
    "tamper, message",
    [
        (tamper_artifact, "sha256 differs"),
        (tamper_folder, "folder file differs"),
        (extra_file, "folder files"),
        (tamper_index, "index.json: missing or sha256 differs"),
        (tamper_report, "report .* missing or sha256 differs"),
    ],
)
def test_any_mismatch_stops_before_writing(
    tmp_path: Path, tamper: Any, message: str
) -> None:
    paper, formal = make_formal(tmp_path, {"alpha": plugin_files("alpha")})
    tamper(formal)
    with pytest.raises(cpi.FormalInventoryError, match=message):
        run(tmp_path, paper, formal)
    assert not (tmp_path / "out").exists() and not (tmp_path / "cache").exists()


def test_a_differing_snapshot_is_not_overwritten(tmp_path: Path) -> None:
    paper, formal = make_formal(tmp_path, {"alpha": plugin_files("alpha")})
    doc = run(tmp_path, paper, formal)
    source = doc["entries"][0]["source"]
    snap = (
        tmp_path
        / "cache"
        / source["repository"].replace("/", "__")
        / source["revision"]
    )
    (snap / "index.mjs").write_text("changed\n")
    with pytest.raises(cpi.FormalInventoryError, match="exists and differs"):
        run(tmp_path, paper, formal)
    assert (snap / "index.mjs").read_text() == "changed\n"


def test_entries_file_selects_a_subset(tmp_path: Path) -> None:
    paper, formal = make_formal(
        tmp_path, {n: plugin_files(n) for n in ("alpha", "beta", "gamma")}
    )
    inventory = json.loads(paper.read_text(encoding="utf-8"))
    ids = tmp_path / "ids.txt"
    ids.write_text(inventory["entries"][1]["stable_id"] + "\n")
    out = tmp_path / "out.json"
    cpi.convert(paper, formal, out, tmp_path / "cache", ids)
    (entry,) = json.loads(out.read_text(encoding="utf-8"))["entries"]
    assert entry["paper_plugin"]["stable_id"] == inventory["entries"][1]["stable_id"]


def test_generated_plugins_are_not_reported_missing_package_json(
    tmp_path: Path,
) -> None:
    from csgate.scanners.dsh import scan_dsh
    from csgate.v2.artifact_index import build_artifact_index

    def tree(name: str, manifest: dict[str, Any] | None, drop: str = "") -> Path:
        root = tmp_path / name
        root.mkdir()
        for path, content in plugin_files(name).items():
            if path != drop:
                (root / path).write_text(content, encoding="utf-8")
        if manifest is not None:
            (root / "manifest.json").write_bytes(_dump(manifest))
        return root

    def rules(root: Path) -> list[list[str]]:  # tree mode, and the closure scan's
        index = build_artifact_index(root, containment_root=root)
        return [
            [f.rule_id for f in scan_dsh(root)],
            [f.rule_id for f in scan_dsh(root, artifact_index=index)],
        ]

    files = [{"path": p, "sha256": "0" * 64} for p in plugin_files("x")]
    generated = {"schemaVersion": 1, "entryId": "dsh-plugin:user/added/" + "a" * 24}
    assert rules(tree("generated", {**generated, "files": files})) == [[], []]
    published = tree("published", {**generated, "files": files}, drop="paper.json")
    assert rules(published) == [[], []]  # the repository leaves paper.json out
    no_code = tree("no-code", {**generated, "files": files}, drop="tests.mjs")
    assert rules(no_code) == [["missing_package_json"]] * 2
    for name, manifest in (
        ("plain", None),
        ("other-manifest", {"schemaVersion": 1, "name": "x", "files": files}),
        ("lists-missing", {**generated, "files": [*files, {"path": "checks.mjs"}]}),
        ("no-paper", {**generated, "files": files[:2]}),
        ("foreign-file", {**generated, "files": [*files, {"path": "manifest.json"}]}),
        ("repeated", {**generated, "files": [*files, files[0]]}),
    ):
        assert rules(tree(name, manifest)) == [["missing_package_json"]] * 2, name


def converted_snapshot(tmp_path: Path) -> tuple[dict[str, Any], Path]:
    paper, formal = make_formal(tmp_path, {"alpha": plugin_files("alpha")})
    (entry,) = run(tmp_path, paper, formal)["entries"]
    src = entry["source"]
    snap = tmp_path / "cache" / src["repository"].replace("/", "__") / src["revision"]
    return entry, snap


def test_card_review_reads_the_generated_plugin_declaration(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from csgate.v2.user_card import review_spec, source_docs

    entry, snap = converted_snapshot(tmp_path)
    monkeypatch.setattr(source_docs, "source_root", lambda *_: snap)
    unit = {
        "unit_id": "u1",
        "repository": entry["source"]["repository"],
        "component_root": ".",
        "type": "dsh_plugin",
        "name": entry["name"],
        "description": entry["description"],
    }
    comp = source_docs.load_component(unit, entry["source"]["revision"], 60_000)
    assert comp.used == ["@plugin/declaration"]
    assert comp.files["@plugin/declaration"] == [
        f"entry: {entry['id']}",
        "files: index.mjs, paper.json, tests.mjs",
        "description: alpha 插件",
        "harness.role: orchestration",
        "paper: alpha.pdf",
        "limitation: alpha 只在模拟任务上验证",
    ]  # the paper text ("alpha 方法") is not a statement about the plugin
    quote = {"file": "@plugin/declaration", "line": 6, "quote": "只在模拟任务上验证"}
    assert source_docs.verify_evidence(comp, quote)
    user = review_spec.ReviewSpec().messages(comp)[1]["content"]
    assert "由论文生成的 DSH 插件" in user and "<<<FILE @plugin/declaration>>>" in user

    plain = tmp_path / "plain"  # any other tree reads as before
    plain.mkdir()
    (plain / "README.md").write_text("# Plain\nreads its own documentation\n")
    (plain / "manifest.json").write_text('{"schemaVersion": 1, "name": "plain"}\n')
    monkeypatch.setattr(source_docs, "source_root", lambda *_: plain)
    comp = source_docs.load_component({**unit, "unit_id": "u2"}, "r", 60_000)
    assert comp.used == ["README.md"]
    assert "由论文生成" not in review_spec.ReviewSpec().messages(comp)[1]["content"]


def test_judge_input_sends_the_generated_plugin_manifest(tmp_path: Path) -> None:
    from csgate.v2 import judge_ready

    entry, snap = converted_snapshot(tmp_path)
    entry = {**entry, "security_assessment": {}}  # static stage: no findings
    facts = judge_ready.extract_facts(snap, ".", entry)
    assert [f["path"] for f in facts["evidence_files"]] == [
        "index.mjs",
        "manifest.json",
    ]
    assert facts["maintainability"]["has_tests"] is True  # tests.mjs, required

    plain = tmp_path / "plain"  # same files without the manifest: as before
    plain.mkdir()
    for name in ("index.mjs", "tests.mjs", "paper.json"):
        shutil.copyfile(snap / name, plain / name)
    facts = judge_ready.extract_facts(plain, ".", entry)
    assert [f["path"] for f in facts["evidence_files"]] == ["index.mjs"]
    assert facts["maintainability"]["has_tests"] is False


def to_published(formal: Path) -> None:
    """The folder as the repository publishes it: plugins/ without paper.json, and
    checks/ (data/formal-inventory on `integrate`, 2026-11-25)."""
    shutil.rmtree(formal / "artifacts")
    for name in ("index.json", "install.json"):
        (formal / name).unlink()
    for paper in (formal / "plugins").rglob("paper.json"):
        paper.unlink()


def run_published(tmp: Path, paper: Path, formal: Path) -> dict[str, Any]:
    out = tmp / "out" / "entry-inventory.json"
    cpi.convert(paper, formal, out, tmp / "cache", None, published_subset=True)
    return json.loads(out.read_text(encoding="utf-8"))


def test_published_subset_converts_with_its_verification_recorded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from csgate.scanners.dsh import scan_dsh
    from csgate.v2.user_card import source_docs

    paper, formal = make_formal(tmp_path, {"alpha": plugin_files("alpha")})
    to_published(formal)
    with pytest.raises(cpi.FormalInventoryError, match="index.json"):
        run(tmp_path, paper, formal)  # the full check needs the full folder
    doc = run_published(tmp_path, paper, formal)
    assert doc["snapshot"]["verification"] == "published-subset"
    (entry,) = doc["entries"]
    assert entry["paper_plugin"]["verification"] == "published-subset"
    assert entry["installation"]["installation_verified"] is True
    repo, commit = entry["source"]["repository"], entry["source"]["revision"]
    ref = source_gate.resolve_verified_source(repo, commit, (tmp_path / "cache",), ())
    assert getattr(ref, "kind", None) == "snapshot", ref
    snap = Path(ref.path)  # type: ignore[union-attr]
    assert sorted(p.name for p in snap.iterdir() if p.name[0] != ".") == [
        "index.mjs",
        "manifest.json",
        "snapshot-manifest.json",
        "tests.mjs",
    ]
    meta = json.loads((snap / "snapshot-manifest.json").read_text(encoding="utf-8"))
    assert meta["source"]["verification"] == "published-subset"
    assert "paper.json is not published" in meta["source"]["unverified"]
    assert scan_dsh(snap) == []  # still recognised as a generated plugin
    monkeypatch.setattr(source_docs, "source_root", lambda *_: snap)
    unit = {"unit_id": "u", "repository": repo, "component_root": ".", "type": "x"}
    comp = source_docs.load_component({**unit, "name": "a"}, commit, 60_000)
    assert comp.files["@plugin/declaration"] == [
        f"entry: {entry['id']}",
        "files: index.mjs, paper.json (absent), tests.mjs",
        "description: alpha 插件",
        "harness.role: orchestration",
    ]


def test_published_subset_refuses_the_full_folder(tmp_path: Path) -> None:
    paper, formal = make_formal(tmp_path, {"alpha": plugin_files("alpha")})
    with pytest.raises(cpi.FormalInventoryError, match="convert without the subset"):
        run_published(tmp_path, paper, formal)


def edit_code(formal: Path, paper: Path) -> None:
    (next((formal / "plugins").rglob("index.mjs"))).write_text("export default 1\n")


def edit_manifest(formal: Path, paper: Path) -> None:
    path = next((formal / "plugins").rglob("manifest.json"))
    manifest = json.loads(path.read_text(encoding="utf-8"))
    path.write_bytes(_dump({**manifest, "description": "另一个插件"}))


def edit_receipt(formal: Path, paper: Path) -> None:
    (next((formal / "checks").rglob("receipt.json"))).write_text("{}\n")


def swap_evidence(formal: Path, paper: Path) -> None:
    """alpha's inventory row points at beta's (intact, hash-matching) report."""
    inventory = json.loads(paper.read_text(encoding="utf-8"))
    alpha, beta = inventory["entries"]
    alpha["evidence"] = beta["evidence"]
    paper.write_bytes(_dump(inventory))


@pytest.mark.parametrize(
    "tamper, message",
    [
        (edit_code, "sha256 differs from manifest.json"),
        (edit_manifest, "description differs"),
        (edit_receipt, "receipt missing or sha256 differs"),
        (swap_evidence, "the report names"),
    ],
)
def test_published_subset_mismatch_stops_before_writing(
    tmp_path: Path, tamper: Any, message: str
) -> None:
    paper, formal = make_formal(
        tmp_path, {n: plugin_files(n) for n in ("alpha", "beta")}
    )
    to_published(formal)
    tamper(formal, paper)
    with pytest.raises(cpi.FormalInventoryError, match=message):
        run_published(tmp_path, paper, formal)
    assert not (tmp_path / "out").exists() and not (tmp_path / "cache").exists()
