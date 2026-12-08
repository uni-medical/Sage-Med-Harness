// LOCKED: false
import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readIntakeFile } from '../entry/entry-intake-state.js'
import { EVERYCURE_MCP } from '../runtime/python-mcp-native-object.js'

const digest = (text: Uint8Array | string): string => createHash('sha256').update(text).digest('hex')
type FixedFile = keyof typeof EVERYCURE_MCP.originalFiles

export function repairedEveryCureSource(path: FixedFile, original: string, facts: { classes: Record<string, string>; predicates: Record<string, string> }): string {
  if (digest(original) !== EVERYCURE_MCP.originalFiles[path]) throw new Error(`EveryCure source differs from the fixed revision: ${path}`)
  if (path === 'medical_mcps/api_clients/neo4j_client.py') {
    const start = original.indexOf('                records = []')
    const end = original.indexOf('                return records', start) + '                return records'.length
    return (original.slice(0, start) + '                return [_plain_graph_value(dict(record)) for record in result]' + original.slice(end))
      .replace('from neo4j import GraphDatabase', 'from neo4j import GraphDatabase, READ_ACCESS\nfrom neo4j.graph import Node, Path, Relationship')
      .replaceAll('driver.session(database=db_name)', 'driver.session(database=db_name, default_access_mode=READ_ACCESS)')
      .replace('class Neo4jClient:', `def _plain_graph_value(value: Any) -> Any:
    if isinstance(value, Node):
        return {"id": value.id, "labels": list(value.labels), "properties": _plain_graph_value(dict(value))}
    if isinstance(value, Relationship):
        return {"id": value.id, "type": value.type, "start_node": value.start_node.id,
                "end_node": value.end_node.id, "properties": _plain_graph_value(dict(value))}
    if isinstance(value, Path):
        return {"nodes": [node.id for node in value.nodes], "relationships": [rel.id for rel in value.relationships]}
    if isinstance(value, dict):
        return {key: _plain_graph_value(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_plain_graph_value(item) for item in value]
    return value


class Neo4jClient:`)
  }
  if (path === 'medical_mcps/servers/neo4j_server.py') {
    return original.replace('                relationships.append(record["r"])', `                relation = record["r"]
                relationships.extend(relation if isinstance(relation, list) else [relation])`)
      .replace('if neighbor_id and neighbor_id not in seen_neighbor_ids:', 'if neighbor_id is not None and neighbor_id not in seen_neighbor_ids:')
      .replace('if rel_id and rel_id not in seen_rel_ids:', 'if rel_id is not None and rel_id not in seen_rel_ids:')
  }
  return `"""Biolink labels and predicates for the reviewed EveryCure source."""

import re

_LABELS = ${JSON.stringify(facts.classes)}
_PREDICATES = ${JSON.stringify(facts.predicates)}


def normalize_node_label(label: str) -> str:
    if not re.fullmatch(r"(?:biolink:)?[A-Za-z][A-Za-z0-9_]*", label):
        raise ValueError("Invalid node label")
    base = label.removeprefix("biolink:")
    return "Entity" if base == "Entity" else f"biolink:{base}"


def normalize_relationship_type(rel_type: str) -> str:
    if not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", rel_type):
        raise ValueError("Invalid relationship type")
    return rel_type


def validate_node_type(node_type: str) -> tuple[bool, str | None]:
    normalized = _LABELS.get(node_type.removeprefix("biolink:"))
    return normalized is not None, normalized


def validate_relationship_type(rel_type: str) -> tuple[bool, str | None]:
    normalized = _PREDICATES.get(rel_type)
    return normalized is not None, normalized


def get_common_node_types() -> list[str]:
    return sorted(set(_LABELS.values()))


def get_common_relationship_types() -> list[str]:
    return sorted(set(_PREDICATES.values()))
`
}

export async function prepareReviewedEveryCure(root: string): Promise<Record<string, string>> {
  const modelPath = resolve(dirname(fileURLToPath(import.meta.url)), '../../data/sources/everycure-biolink-model.json')
  const model = (await readIntakeFile(modelPath, false, 16 * 1024))!
  if (digest(model) !== EVERYCURE_MCP.biolinkSha256) throw new Error('EveryCure Biolink metadata differs from its fixed snapshot')
  const facts = JSON.parse(model.toString('utf8')) as Parameters<typeof repairedEveryCureSource>[2]
  const evidence: Record<string, string> = { 'biolink-metadata': EVERYCURE_MCP.biolinkSha256 }
  const adapted = await Promise.all((Object.keys(EVERYCURE_MCP.originalFiles) as FixedFile[]).map(async path => {
    const target = join(root, path)
    const original = (await readIntakeFile(target, false, 256 * 1024))!.toString('utf8')
    const content = repairedEveryCureSource(path, original, facts)
    const checksum = digest(content)
    if (checksum !== EVERYCURE_MCP.adaptedFiles[path]) throw new Error(`Unexpected EveryCure repair output: ${path}`)
    evidence[path + ':original'] = EVERYCURE_MCP.originalFiles[path]
    evidence[path + ':adapted'] = checksum
    return {target, content}
  }))
  for (const file of adapted) await writeFile(file.target, file.content)
  return evidence
}
