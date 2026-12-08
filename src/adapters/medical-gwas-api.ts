// LOCKED: false

import { MEDICAL_MCPS_NATIVE_SOURCE as source } from '../runtime/python-mcp-native-object.js'

const descriptions = new Map([
  ['gwas_get_association', 'Get a published GWAS Catalog association by numeric association ID.'],
  ['gwas_get_study', 'Get published GWAS Catalog study metadata by GCST accession.'],
  ['gwas_get_trait', 'Get a GWAS Catalog ontology trait by its ontology ID.'],
  ['gwas_get_variant', 'Get a GWAS Catalog variant by dbSNP rsID.'],
  ['gwas_search_associations', 'Search published GWAS Catalog associations by variant rsID, study accession, or ontology trait name or ID.'],
  ['gwas_search_studies', 'Search published GWAS Catalog studies by reported trait text or GCST accession with an optional ontology trait filter.'],
  ['gwas_search_traits', 'Search GWAS Catalog ontology traits by name or ontology ID.'],
  ['gwas_search_variants', 'Search GWAS Catalog variants by dbSNP rsID.'],
])

export function medicalGwasToolDescription(repository: string, revision: string, name: string): string | undefined {
  return repository.toLowerCase() === source.repository && revision === source.revision ? descriptions.get(name) : undefined
}

// The fixed upstream wheel still uses the retired GWAS REST API. Preserve the
// MCP client methods and result envelopes while translating the V2 resources.
export const medicalGwasV2Client = `"""Client for the GWAS Catalog REST API v2."""

import re

from .base_client import BaseAPIClient


_RS_ID = re.compile(r"rs[0-9]+", re.IGNORECASE)
_STUDY_ID = re.compile(r"GCST[0-9]+", re.IGNORECASE)
_TRAIT_ID = re.compile(r"[A-Za-z][A-Za-z0-9]*[_:][A-Za-z0-9]*[0-9][A-Za-z0-9]*")
_ASSOCIATION_ID = re.compile(r"[0-9]+")

# V2 and v1 identities, collection keys, and equivalent record fields.
_RESOURCES = {
    "associations": ("associations", "associations", "association_id", {
        "id": "association_id", "pvalue": "p_value", "pvalueText": "pvalue_description",
        "riskFrequency": "risk_frequency", "pvalueMantissa": "pvalue_mantissa",
        "pvalueExponent": "pvalue_exponent",
    }),
    "single-nucleotide-polymorphisms": ("snps", "singleNucleotidePolymorphisms", "rs_id", {
        "rsId": "rs_id", "lastUpdateDate": "last_update_date", "minorAllele": "minor_allele",
    }),
    "studies": ("studies", "studies", "accession_id", {
        "accessionId": "accession_id", "pubmedId": "pubmed_id",
        "initialSampleSize": "initial_sample_size", "replicationSampleSize": "replication_sample_size",
    }),
    "efo-traits": ("efo_traits", "efoTraits", "efo_id", {"trait": "efo_trait", "efoTrait": "efo_trait"}),
}


def _identifier(value: str, pattern: re.Pattern, label: str) -> str:
    value = value.strip()
    if not pattern.fullmatch(value):
        raise ValueError(f"Invalid GWAS {label}")
    return value


def _trait_filter(value: str | None) -> dict[str, str]:
    if value is None or not (value := value.strip()):
        return {}
    if _TRAIT_ID.fullmatch(value):
        return {"efo_id": value.replace(":", "_")}
    return {"efo_trait": value}


def _association_query(value: str | None) -> dict[str, str]:
    if value is None or not (value := value.strip()):
        return {}
    if _RS_ID.fullmatch(value):
        return {"rs_id": value.lower()}
    if _STUDY_ID.fullmatch(value):
        return {"accession_id": value.upper()}
    return _trait_filter(value)


def _legacy_fields(resource: str, row: dict) -> dict:
    _, _, identity, aliases = _RESOURCES[resource]
    if not isinstance(row, dict) or not isinstance(row.get(identity), (str, int)):
        raise ValueError(f"Invalid GWAS response for {resource}")
    return {**row, **{old: row[new] for old, new in aliases.items() if new in row}}


class GWASClient(BaseAPIClient):
    def __init__(self):
        super().__init__(
            base_url="https://www.ebi.ac.uk/gwas/rest/api/v2",
            api_name="GWAS Catalog",
            timeout=30.0,
        )

    async def _detail(self, resource: str, identifier: str) -> dict:
        data = await self._request("GET", endpoint=f"/{resource}/{identifier}")
        return self.format_response(_legacy_fields(resource, data))

    async def _search(self, resource: str, filters: dict, size: int, page: int) -> dict:
        if size < 1 or page < 0:
            raise ValueError("GWAS size must be positive and page must be zero or greater")
        data = await self._request("GET", endpoint=f"/{resource}", params={**filters, "size": size, "page": page})
        if not isinstance(data, dict) or not isinstance(data.get("page"), dict):
            raise ValueError(f"Invalid GWAS page for {resource}")
        upstream_key, legacy_key, _, _ = _RESOURCES[resource]
        embedded = data.get("_embedded", {})
        if not isinstance(embedded, dict) or (embedded and upstream_key not in embedded):
            raise ValueError(f"Invalid GWAS collection for {resource}")
        rows = embedded.get(upstream_key, [])
        if not isinstance(rows, list):
            raise ValueError(f"Invalid GWAS collection for {resource}")
        result = {**data, "_embedded": {legacy_key: [_legacy_fields(resource, row) for row in rows]}}
        metadata = {"page": page}
        if resource in ("associations", "single-nucleotide-polymorphisms"):
            metadata["results"] = len(rows)
        return self.format_response(result, metadata)

    async def get_association(self, association_id: str) -> dict:
        identifier = _identifier(association_id, _ASSOCIATION_ID, "association ID")
        return await self._detail("associations", identifier)

    async def search_associations(
        self, query: str | None = None, variant_id: str | None = None,
        study_id: str | None = None, trait: str | None = None, size: int = 20, page: int = 0,
    ) -> dict:
        filters = _trait_filter(trait)
        if variant_id and variant_id.strip():
            filters["rs_id"] = _identifier(variant_id, _RS_ID, "variant ID").lower()
        if study_id and study_id.strip():
            filters["accession_id"] = _identifier(study_id, _STUDY_ID, "study ID").upper()
        for key, value in _association_query(query).items():
            if key in filters and filters[key].casefold() != value.casefold():
                raise ValueError("GWAS query conflicts with an explicit filter")
            filters.setdefault(key, value)
        return await self._search("associations", filters, size, page)

    async def get_variant(self, variant_id: str) -> dict:
        identifier = _identifier(variant_id, _RS_ID, "variant ID").lower()
        return await self._detail("single-nucleotide-polymorphisms", identifier)

    async def search_variants(self, query: str | None = None, size: int = 20, page: int = 0) -> dict:
        filters = {"rs_id": _identifier(query, _RS_ID, "variant ID").lower()} if query and query.strip() else {}
        return await self._search("single-nucleotide-polymorphisms", filters, size, page)

    async def get_study(self, study_id: str) -> dict:
        identifier = _identifier(study_id, _STUDY_ID, "study ID").upper()
        return await self._detail("studies", identifier)

    async def search_studies(
        self, query: str | None = None, trait: str | None = None, size: int = 20, page: int = 0,
    ) -> dict:
        filters = _trait_filter(trait)
        if query and (query := query.strip()):
            if _STUDY_ID.fullmatch(query):
                filters["accession_id"] = query.upper()
            else:
                filters["disease_trait"] = query
        return await self._search("studies", filters, size, page)

    async def get_trait(self, trait_id: str) -> dict:
        identifier = _identifier(trait_id, _TRAIT_ID, "ontology trait ID").replace(":", "_")
        return await self._detail("efo-traits", identifier)

    async def search_traits(self, query: str | None = None, size: int = 20, page: int = 0) -> dict:
        return await self._search("efo-traits", _trait_filter(query), size, page)
`

export function medicalGwasV2ToolDescriptions(original: string): string {
  return original.replace('query: General search query. Optional', 'query: rsID, study accession, or ontology trait name or ID. Optional')
    .replaceAll('trait: Trait name. Optional', 'trait: Ontology trait name or ID. Optional')
    .replaceAll('/singleNucleotidePolymorphisms endpoint', '/single-nucleotide-polymorphisms endpoint')
    .replace('query: Search query. Optional', 'query: Reported trait text or study accession. Optional')
    .replace('trait_id: EFO trait ID', 'trait_id: Ontology trait ID, for example OBA_VT0001253 or EFO_0004339')
    .replace('query: Search query (trait name). Optional', 'query: Ontology trait name or ID. Optional')
}
