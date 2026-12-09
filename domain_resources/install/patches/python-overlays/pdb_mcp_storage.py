import json
import re
from pathlib import Path
from tempfile import TemporaryDirectory

import httpx
from Bio.Data.PDBData import protein_letters_3to1
from Bio.PDB import PDBParser


def get_residue_chains(entry_id: str) -> str:
    """Read the residue chains of a public RCSB entry in legacy PDB format."""
    if re.fullmatch(r"[0-9][A-Za-z0-9]{3}", entry_id) is None:
        raise ValueError("entry_id must be a four-character legacy PDB identifier")

    url = f"https://files.rcsb.org/download/{entry_id.upper()}.pdb"
    with TemporaryDirectory(prefix="dsh-med-pdb-") as directory:
        path = Path(directory) / "structure.pdb"
        with httpx.stream("GET", url, timeout=30.0, follow_redirects=False) as response:
            response.raise_for_status()
            size = 0
            with path.open("xb") as coordinates:
                for chunk in response.iter_bytes(65536):
                    size += len(chunk)
                    if size > 128 * 1024 * 1024:
                        raise ValueError("RCSB PDB coordinate file exceeds 128 MiB")
                    coordinates.write(chunk)
        structure = PDBParser(QUIET=True).get_structure(entry_id, str(path))

    chains = {}
    for chain in structure.get_chains():
        chains[chain.id] = "".join(
            protein_letters_3to1.get(residue.resname, "X")
            for residue in chain.get_residues()
        )
    if not chains:
        raise ValueError("RCSB PDB coordinate file contains no chains")
    return json.dumps(chains, indent=2)
