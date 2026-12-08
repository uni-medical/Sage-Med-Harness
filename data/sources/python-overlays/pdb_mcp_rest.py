import json
import re

import httpx
from mcp.types import TextContent

from protein_data_bank_mcp.rest_api.constants import PDB_API_URL


_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}")
_CORE_ALIASES = {
    "non_polymer_entity": "nonpolymer_entity",
    "non_polymer_entity_instance": "nonpolymer_entity_instance",
}
_CORE_ARGUMENTS = {
    "assembly": 2,
    "branched_entity": 2,
    "branched_entity_instance": 2,
    "chemcomp": 1,
    "drugbank": 1,
    "entry": 1,
    "entry_groups": 1,
    "group_provenance": 1,
    "interface": 3,
    "nonpolymer_entity": 2,
    "nonpolymer_entity_instance": 2,
    "polymer_entity": 2,
    "polymer_entity_groups": 1,
    "polymer_entity_instance": 2,
    "pubmed": 1,
    "uniprot": 2,
}


def _request_path(suffix: str) -> str:
    if suffix.startswith("/core/"):
        resource, *identifiers = suffix.removeprefix("/core/").split("/")
        resource = _CORE_ALIASES.get(resource, resource)
        if _CORE_ARGUMENTS.get(resource) != len(identifiers) or any(
            _IDENTIFIER.fullmatch(identifier) is None for identifier in identifiers
        ):
            raise ValueError("Invalid RCSB Data API identifiers")
        return "/".join(("", "core", resource, *identifiers))
    # The pinned package also defines internal schema and holdings readers.
    if not suffix.startswith(("/schema/", "/holdings/")):
        raise ValueError("Unknown RCSB Data API route")
    return suffix


async def fetch_data(api_suffix: str) -> TextContent:
    url = f"{PDB_API_URL}{_request_path(api_suffix)}"
    body = bytearray()
    timeout = httpx.Timeout(30.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False) as client:
        async with client.stream("GET", url) as response:
            response.raise_for_status()
            async for chunk in response.aiter_bytes(65536):
                body.extend(chunk)
                if len(body) > 32 * 1024 * 1024:
                    raise ValueError("RCSB Data API response exceeds 32 MiB")
    payload = json.loads(body)
    if not isinstance(payload, (dict, list)):
        raise ValueError("RCSB Data API returned an unexpected JSON value")
    return TextContent(type="text", text=json.dumps(payload, indent=2))
