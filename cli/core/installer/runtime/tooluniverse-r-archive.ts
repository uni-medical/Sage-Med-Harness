// Extract only the reviewed R files into a new provider. Debian maintainer scripts are outside the data member.
export const toolUniverseRExtract = String.raw`from hashlib import sha256
import json
from pathlib import Path, PurePosixPath
import shutil
import subprocess
import sys
import tarfile

root, downloads, plan_file = map(Path, sys.argv[1:4])
plan = json.loads(plan_file.read_text(encoding="utf-8"))
runtime = root / "runtime"
sources = root / "sources"
runtime.mkdir()
sources.mkdir()


def member_path(entry):
    name = entry.name.removeprefix("./").rstrip("/")
    if name in ("", "."):
        return None
    path = PurePosixPath(name)
    if (len(name.encode("utf-8")) > 1024 or path.is_absolute() or path.as_posix() != name
            or ".." in path.parts or any(c in name for c in "\\:\0\r\n")):
        raise ValueError("Unexpected path in reviewed R archive")
    return name


def copy_regular(src, info, destination):
    if not info.isreg() or info.size < 0 or info.size > 96 * 1024 * 1024:
        raise ValueError("Expected a bounded regular file in the reviewed R archive")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with src.extractfile(info) as embedded, destination.open("xb") as out:
        shutil.copyfileobj(embedded, out, 1024 * 1024)
    if destination.stat().st_size != info.size:
        raise ValueError("Incomplete reviewed R archive file")
    if info.mode & 0o111:
        destination.chmod(0o755)


def debian_payload(row):
    path = downloads / row["filename"]
    native = {source: name for name, source in row.get("copies", {}).items()}
    pending = set(native)
    assets = row.get("assets", [])
    pending_assets = set(assets)
    links = row.get("links", {})
    seen = set()
    expanded = 0
    proc = subprocess.Popen(["/usr/bin/dpkg-deb", "--fsys-tarfile", str(path)], stdout=subprocess.PIPE)
    try:
        with tarfile.open(fileobj=proc.stdout, mode="r|") as tar:
            for info in tar:
                name = member_path(info)
                if name is None:
                    continue
                if name in seen or len(seen) > 12000:
                    raise ValueError("Unexpected member count or duplicate in reviewed R package")
                seen.add(name)
                expanded += info.size
                if expanded > 512 * 1024 * 1024:
                    raise ValueError("Reviewed R package exceeds its archive limit")
                if name in native:
                    copy_regular(tar, info, runtime / "native" / native[name])
                    pending.remove(name)
                elif not info.isdir() and any(name.startswith(prefix) for prefix in assets):
                    copy_regular(tar, info, runtime / name)
                    pending_assets.difference_update(prefix for prefix in assets if name.startswith(prefix))
                elif not native and not assets and (name.startswith(("usr/lib/R/", "usr/share/R/", "etc/R/"))
                                                     or name == "usr/share/doc/" + row["package"] + "/copyright"):
                    if info.issym() and links.get(name) == info.linkname:
                        continue
                    if not info.isdir():
                        copy_regular(tar, info, runtime / name)
        while proc.stdout.read(64 * 1024):
            pass
        if proc.wait() != 0 or pending or pending_assets:
            raise ValueError("Reviewed Debian package did not provide the required R files")
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.stdout.close()
        proc.wait()


for row in plan["debs"]:
    try:
        debian_payload(row)
    except (OSError, ValueError, tarfile.TarError) as error:
        raise RuntimeError("Could not read pinned package " + row["package"]) from error

r = runtime / "usr/lib/R"
r_config = r / "etc"
for name in ("Makeconf", "Renviron", "Renviron.site", "Rprofile.site", "ldpaths", "repositories"):
    original = r_config / "Renviron.ucf" if name == "Renviron" else runtime / "etc/R" / name
    with original.open("rb") as src, (r_config / name).open("xb") as dest:
        shutil.copyfileobj(src, dest)

launcher = r / "bin/R"
base = launcher.read_bytes()
if sha256(base).hexdigest() != "7e81c985bf0207a38b4a7b9cf407bc7417daec3896a022f5e47fea0f7c6d7cc2":
    raise ValueError("Unexpected Ubuntu R launcher")
for before, after in (
    (b"R_HOME_DIR=/usr/lib/R\n", b'R_HOME_DIR="' + bytes([36]) + b'{R_HOME:?managed R home required}"\n'),
    (b"R_SHARE_DIR=/usr/share/R/share\n", b'R_SHARE_DIR="' + bytes([36]) + b'{R_SHARE_DIR:?managed R share required}"\n'),
    (b"R_INCLUDE_DIR=/usr/share/R/include\n", b'R_INCLUDE_DIR="' + bytes([36]) + b'{R_INCLUDE_DIR:?managed R include required}"\n'),
    (b"R_DOC_DIR=/usr/share/R/doc\n", b'R_DOC_DIR="' + bytes([36]) + b'{R_DOC_DIR:?managed R doc required}"\n'),
):
    base = base.replace(before, after)
if sha256(base).hexdigest() != "60927eb82361c2c3aaf868c6eeb004c1f22082be441830f76ccea2ae9b46cc35":
    raise ValueError("Unexpected R launcher relocation")
launcher.write_bytes(base)

for row in plan["sources"]:
    source = downloads / row["filename"]
    required_prefix = row["root"] + "/"
    seen = set()
    expanded = 0
    with tarfile.open(source, mode="r:gz") as tar:
        for info in tar:
            name = member_path(info)
            if name == row["root"] and info.isdir():
                continue
            if name is None or not name.startswith(required_prefix) or name in seen:
                raise ValueError("Unexpected path or duplicate in pinned R source")
            seen.add(name)
            expanded += info.size
            if len(seen) > 3000 or expanded > 32 * 1024 * 1024:
                raise ValueError("R source exceeds its archive limit")
            if not info.isdir():
                copy_regular(tar, info, sources / name)
    if not (sources / row["root"] / "DESCRIPTION").is_file():
        raise ValueError("Pinned R source has no package manifest")
`
