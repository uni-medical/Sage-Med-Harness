"""Prepare the optional local QC release; never execute QC, install or publish.

Use the original verified asset and this small pinned overlay. Existing qc.sh and
csgate interfaces are retained; ordinary CLI/plugin users do not need this kit.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import stat
import tarfile
from pathlib import Path, PurePosixPath

BASE_SHA = "711fa99a82f5544e549461cdfb5cfb199cc665e297c4d9a2f9e7e5b5daaab4e2"
BASE_COMMIT = "b327789ef8c5ff6e0185dd224305cae2ebd88365"
OVERLAY_COMMIT = "cf9572b2b63e7a6efd76bcedb3dd633af8253eb6"
NAME = "dsh-med-qc-20261202-ecosystem.2"
# Same-length replacements for maintainer-machine paths carried in the original example data.
SCRUB = ((b"/bulk/sjh/", b"/bulk/usr/"),)
HERE = Path(__file__).resolve().parent


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def dump(value) -> bytes:
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def safe_name(name: str) -> str:
    parts = PurePosixPath(name.rstrip("/")).parts
    if not parts or PurePosixPath(name).is_absolute() or "\\" in name or ":" in name or any(p in {".", ".."} for p in parts):
        raise ValueError("unsafe archive/source path: " + name)
    return "/".join(parts)


def plain(path: Path) -> Path:
    absolute = path.absolute()
    for item in (*reversed(absolute.parents), absolute):
        if not item.exists() and not item.is_symlink():
            continue
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise ValueError("linked build path: " + str(item))
    return absolute.resolve()


def prepare(original: Path, out: Path) -> dict:
    original, out = plain(original), plain(out)
    repository = HERE.parents[1]
    if out == Path(out.anchor) or out.is_relative_to(repository) or out.exists():
        raise ValueError("output must be a new absolute directory outside the checkout")
    if sha(original.read_bytes()) != BASE_SHA:
        raise ValueError("original QC release hash differs")
    files: dict[str, bytes] = {}
    modes: dict[str, int] = {}
    links: dict[str, str] = {}
    all_names = set()
    total = 0
    with tarfile.open(original, "r:gz") as source:
        for member in source:
            name = safe_name(member.name)
            if name in all_names or not (name == "dsh-med-qc-20261125" or name.startswith("dsh-med-qc-20261125/")):
                raise ValueError("duplicate or foreign archive entry")
            all_names.add(name)
            rel = name.partition("/")[2]
            if member.isdir():
                continue
            if member.issym():
                target = member.linkname
                if not target or "\\" in target or ":" in target or PurePosixPath(target).is_absolute():
                    raise ValueError("unsafe original link")
                resolved = os.path.normpath(str(PurePosixPath(rel).parent / target)).replace("\\", "/")
                if resolved.startswith("../") or resolved == "..":
                    raise ValueError("original link escapes root")
                links[rel] = target
            elif member.isfile() and not member.islnk():
                total += member.size
                if total > 1024 * 1024 * 1024:
                    raise ValueError("unpacked size exceeds bound")
                files[rel] = source.extractfile(member).read()
                modes[rel] = 0o755 if member.mode & 0o111 else 0o644
            else:
                raise ValueError("unexpected archive object")
    for line in files["SHA256SUMS"].decode().splitlines():
        digest, name = line.split("  ", 1)
        if sha(files[safe_name(name)]) != digest:
            raise ValueError("original file checksum differs: " + name)
    scrubbed = []
    for rel in sorted(files):
        data = files[rel]
        for old, new in SCRUB:
            data = data.replace(old, new)
        if data != files[rel]:
            scrubbed.append({"path": rel, "baseSha256": sha(files[rel]), "sha256": sha(data)})
            files[rel] = data
    changes = []
    for item in sorted((HERE / "overlay").rglob("*")):
        if item.is_dir():
            continue
        plain(item)
        if not item.is_file():
            raise ValueError("overlay is not an ordinary file")
        rel = safe_name(item.relative_to(HERE / "overlay").as_posix())
        before = sha(files[rel]) if rel in files else None
        files[rel] = item.read_bytes()
        modes[rel] = 0o644
        changes.append({"path": rel, "baseSha256": before, "sha256": sha(files[rel])})
    lock_path = "security/configs/tree-sitter-parsers.lock.json"
    lock = json.loads(files[lock_path])
    removed = [name for name in files if name.startswith("vendor/tree-sitter-language-pack-cache/") and "/bundles/" in name]
    if len(removed) != 1:
        raise ValueError("review a changed parser bundle layout")
    removed_records = [{"path": n, "bytes": len(files[n]), "sha256": sha(files[n])} for n in removed]
    for name in removed:
        files.pop(name)
        lock["files"].pop(name.removeprefix("vendor/tree-sitter-language-pack-cache/"))
    lock["offline_verified"] = False
    lock["derivation"] = {"scope": "five existing QC grammars; unused whole-language bundle omitted", "nativeImportAndParseRerun": False}
    files[lock_path] = dump(lock)
    notices = json.loads((HERE / "notices/manifest.json").read_text("utf-8"))
    for record in notices["files"]:
        name = safe_name(record["file"])
        data = plain(HERE / "notices" / PurePosixPath(name).name).read_bytes()
        if sha(data) != record["sha256"]:
            raise ValueError("notice changed: " + name)
        files[name] = data
        if "binary" in record:
            binary = "vendor/tree-sitter-language-pack-cache/tree-sitter-language-pack/v1.20.0/libs/" + record["binary"]
            if sha(files[binary]) != record["binarySha256"]:
                raise ValueError("grammar binary differs: " + binary)
    files["LICENSES/parsers/manifest.json"] = dump(notices)
    # LF on every platform: a Windows checkout would otherwise change the kit digest.
    files["LICENSE"] = (repository / "LICENSE").read_bytes().replace(b"\r\n", b"\n")
    files["UPSTREAM-README.md"] = files["README.md"]
    files["README.md"] = (HERE / "README-kit.md").read_bytes()
    provenance = {"schemaVersion": 1, "name": NAME, "baseArchiveSha256": BASE_SHA, "baseSourceCommit": BASE_COMMIT, "qcOverlaySourceCommit": OVERLAY_COMMIT, "integrateSourceCommit": "828a358c62007fedf596d083fb254c8c04834e67", "localChanges": True, "scrubbed": scrubbed, "overlay": changes, "upstreamOverlayFiles": json.loads((HERE / "upstream-source.json").read_text("utf-8")), "removed": removed_records, "parserNotices": "LICENSES/parsers/manifest.json", "executedQc": False, "modelRequests": 0}
    files["SOURCE_COMMITS.json"] = dump(provenance)
    build = json.loads(files["BUILD.json"])
    build["name"] = NAME
    build["derivative"] = provenance
    for row in removed_records:
        build["tree_sitter"].pop(row["path"].removeprefix("vendor/tree-sitter-language-pack-cache/"))
    files["BUILD.json"] = dump(build)
    files.pop("SHA256SUMS")
    files["SHA256SUMS"] = "".join(f"{sha(data)}  {name}\n" for name, data in sorted(files.items())).encode()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.mkdir()
    archive = out / (NAME + ".tar.gz")
    with archive.open("xb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as zipped, tarfile.open(fileobj=zipped, mode="w", format=tarfile.PAX_FORMAT) as target:
        for name, data in sorted(files.items()):
            info = tarfile.TarInfo(NAME + "/" + name)
            info.size, info.mode, info.mtime = len(data), modes.get(name, 0o644), 0
            target.addfile(info, io.BytesIO(data))
        for name, link in sorted(links.items()):
            info = tarfile.TarInfo(NAME + "/" + name)
            info.type, info.linkname, info.mode, info.mtime = tarfile.SYMTYPE, link, 0o777, 0
            target.addfile(info)
    data = archive.read_bytes()
    result = {"archive": archive.name, "bytes": len(data), "sha256": sha(data), "files": len(files), "links": len(links), "removedBytes": sum(row["bytes"] for row in removed_records), "provenance": provenance}
    (out / "release-result.json").write_bytes(dump(result))
    (out / (archive.name + ".sha256")).write_text(f"{result['sha256']}  {archive.name}\n", encoding="utf-8", newline="\n")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base-archive", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if not args.out.is_absolute():
        parser.error("--out must be absolute")
    result = prepare(args.base_archive, args.out)
    print(json.dumps({key: value for key, value in result.items() if key != "provenance"}))
