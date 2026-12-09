// LOCKED: false

import { MEDICAL_MCPS_NATIVE_SOURCE as source } from '../runtime/python-mcp-native-object.js'

export const medicalPathwayCommonsGraphTool = 'pathwaycommons_graph'

export function medicalPathwayCommonsToolDescription(repository: string, revision: string, tool: string): string | undefined {
  if (repository.toLowerCase() !== source.repository || revision !== source.revision || tool !== medicalPathwayCommonsGraphTool) return undefined
  return 'Query a public Pathway Commons graph using entity IDs, gene symbols, or BioPAX URIs. Supports neighborhood, paths between, paths from source to target, and common stream queries in JSON-LD or text formats.'
}

export function medicalPathwayCommonsGraphSource(original: string): string {
  const start = original.indexOf('    async def graph(')
  const end = original.indexOf('    async def traverse(', start)
  if (start < 0 || end < start) throw new Error('Medical Pathway Commons graph repair anchors are missing')
  return original.slice(0, start) + `    async def graph(
        self,
        source: str | list[str],
        target: str | list[str] | None = None,
        kind: str = "neighborhood",
        limit: int = 1,
        format: str = "json",
    ) -> dict:
        """Query a Pathway Commons V2 graph in the requested format."""
        route = kind.strip().lower()
        if route not in {"neighborhood", "pathsbetween", "pathsfromto", "commonstream"}:
            raise ValueError("Unsupported Pathway Commons graph kind")
        encoding = format.strip().upper()
        if encoding == "JSON":
            encoding = "JSONLD"
        if encoding not in {"BIOPAX", "SIF", "TXT", "GSEA", "SBGN", "JSONLD"}:
            raise ValueError("Unsupported Pathway Commons graph format")

        def identifiers(values: str | list[str]) -> list[str]:
            values = [values] if isinstance(values, str) else values
            result = []
            for value in values:
                value = value.strip()
                prefix, separator, accession = value.partition(":")
                if separator and prefix.lower() in {"uniprot", "uniprotkb"}:
                    value = accession.strip().upper()
                if not value:
                    raise ValueError("Pathway Commons graph identifiers must be nonempty")
                result.append(value)
            if not result:
                raise ValueError("Supply at least one Pathway Commons graph identifier")
            return result

        payload = {"source": identifiers(source), "format": encoding, "limit": limit}
        if route == "pathsfromto" and target:
            payload["target"] = identifiers(target)
        body = await self._request("POST", endpoint=f"/v2/{route}", json_data=payload, return_json=False)
        data = body
        if encoding == "JSONLD":
            data = json.loads(body) if body.strip() else {"@graph": []}
            if not isinstance(data, (dict, list)):
                raise ValueError("Pathway Commons returned an invalid JSON-LD document")
        return self.format_response(data, {"kind": kind, "limit": limit})

` + original.slice(end)
}

export function medicalPathwayCommonsGraphServerSource(original: string): string {
  const start = original.indexOf(`@medmcps_tool(name="${medicalPathwayCommonsGraphTool}"`)
  const end = original.indexOf('@medmcps_tool(name="pathwaycommons_traverse"', start)
  if (start < 0 || end < start) throw new Error('Medical Pathway Commons graph tool is missing')
  const segment = original.slice(start, end)
  const validation = segment.indexOf('    # Validate CURIE format for source')
  const handler = segment.indexOf('    try:', validation)
  if (validation < 0 || handler < validation) throw new Error('Medical Pathway Commons graph validation anchors are missing')
  const declaration = segment.slice(0, validation)
    .replace('source: str,', 'source: str | list[str],')
    .replace('target: str | None', 'target: str | list[str] | None')
    .replace(/source: Source entity in CURIE format[^\n]+/, 'source: One or more Pathway Commons entity IDs, gene symbols, or BioPAX URIs.')
    .replace(/target: Target entity in CURIE format[^\n]+/, 'target: One or more target entity IDs or BioPAX URIs for pathsfromto.')
    .replace("'sif', 'txt', 'biopax', 'jsonld'", "'sif', 'txt', 'biopax', 'jsonld', 'gsea', 'sbgn'")
  return original.slice(0, start) + declaration + segment.slice(handler) + original.slice(end)
}
