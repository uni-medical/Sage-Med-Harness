import { createHash } from 'node:crypto'
import { readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { APPLE_HEALTH_CLICKHOUSE, APPLE_HEALTH_MCP_SOURCE } from '../adapters/apple-health-mcp-runtime.js'
import { readIntakeFile } from '../entry/entry-intake-state.js'

const queryModulePath = 'app/services/health/clickhouse.py'
const routerModulePath = 'app/mcp/v1/mcp.py'

// The original tool signatures and response format come from the pinned MIT
// Apple Health MCP source. Keep values in ClickHouse's parameter map and join
// fixed clauses with spaces. Opening the local database belongs to the query.
const adapted = `from json import JSONDecodeError, loads
from pathlib import Path
from time import monotonic, sleep
from typing import Any

from chdb.session import Session

from app.config import settings
from app.schemas.record import HealthRecordSearchParams, IntervalType, RecordType

TABLE = "{db:Identifier}.{tbl:Identifier}"
INTERVALS = {"day": "DAY", "week": "WEEK", "month": "MONTH", "year": "YEAR"}


def _open_session(directory: Path) -> Session:
    deadline = monotonic() + 10
    # Each MCP Entry may have its own process. Retry chDB's own directory lock
    # while another query closes its session.
    while True:
        try:
            return Session(str(directory) + "?mode=ro")
        except RuntimeError as error:
            if "Another server instance in same directory is already running" not in str(error):
                raise
            if monotonic() >= deadline:
                raise RuntimeError("The directory in CH_DIRNAME is in use by another chDB process") from error
            sleep(0.1)


def _inquire(statement: str, parameters: dict[str, Any]) -> dict[str, Any]:
    directory = Path(settings.CH_DIRNAME).expanduser().resolve()
    # chDB interprets the part after '?' as connection options.
    if not directory.is_dir() or "?" in str(directory):
        raise ValueError("Set CH_DIRNAME to an existing local chDB directory without '?' in its path")
    bound = {**parameters, "db": settings.CH_DB_NAME, "tbl": settings.CH_TABLE_NAME}
    with _open_session(directory) as session:
        result = str(session.query(statement, fmt="JSON", params=bound))
    try:
        return loads(result)
    except JSONDecodeError as error:
        return {"error": str(error)}


def _date_filters(date_from: str | None, date_to: str | None) -> list[tuple[str, str, Any]]:
    return [
        ("startDate >= parseDateTimeBestEffort({date_from:String})", "date_from", date_from),
        ("startDate <= parseDateTimeBestEffort({date_to:String})", "date_to", date_to),
    ]


def _where(filters: list[tuple[str, str, Any]]) -> tuple[str, dict[str, Any]]:
    active = [(clause, name, value) for clause, name, value in filters if value is not None and value != ""]
    where = " WHERE " + " AND ".join(clause for clause, _, _ in active) if active else ""
    return where, {name: value for _, name, value in active}


def get_health_summary_from_ch() -> dict[str, Any]:
    return _inquire("SELECT type, COUNT(*) FROM " + TABLE + " GROUP BY type", {})


def search_health_records_from_ch(params: HealthRecordSearchParams) -> dict[str, Any]:
    where, bound = _where([
        ("type = {record_type:String}", "record_type", params.record_type),
        ("sourceName = {source_name:String}", "source_name", params.source_name),
        *_date_filters(params.date_from, params.date_to),
        ("value >= {value_min:Float64}", "value_min", params.value_min),
        ("value <= {value_max:Float64}", "value_max", params.value_max),
    ])
    return _inquire("SELECT * FROM " + TABLE + where + " LIMIT {limit:UInt64}", {**bound, "limit": params.limit})


def get_statistics_by_type_from_ch(record_type: RecordType | str) -> dict[str, Any]:
    return _inquire(
        "SELECT type, COUNT(*), AVG(value), SUM(value), MIN(value), MAX(value) FROM "
        + TABLE + " WHERE type = {record_type:String} GROUP BY type",
        {"record_type": record_type},
    )


def get_trend_data_from_ch(
    record_type: RecordType | str,
    interval: IntervalType = "month",
    date_from: str | None = None,
    date_to: str | None = None,
) -> dict[str, Any]:
    where, bound = _where([
        ("type = {record_type:String}", "record_type", record_type),
        *_date_filters(date_from, date_to),
    ])
    unit = INTERVALS[interval]
    return _inquire(
        f"SELECT device, toStartOfInterval(startDate, INTERVAL 1 {unit}) AS interval, "
        "AVG(value) AS average, SUM(value) AS sum, MIN(value) AS min, MAX(value) AS max, COUNT(*) AS count FROM "
        + TABLE + where + " GROUP BY interval, device ORDER BY interval ASC",
        bound,
    )


def search_values_from_ch(
    record_type: RecordType | str | None,
    value: str,
    date_from: str | None = None,
    date_to: str | None = None,
) -> dict[str, Any]:
    where, bound = _where([
        ("type = {record_type:String}", "record_type", record_type),
        *_date_filters(date_from, date_to),
    ])
    predicates = " WHERE textvalue = {value:String}"
    if where:
        predicates += " AND " + where.removeprefix(" WHERE ")
    return _inquire("SELECT * FROM " + TABLE + predicates, {**bound, "value": value})
`

// The historical target serves the ClickHouse entries. Its router should not
// initialize the unrelated Parquet reader on the same DSH Profile.
const clickHouseRouter = `from fastmcp import FastMCP

from app.mcp.v1.tools import ch_reader

mcp_router = FastMCP(name="Main MCP")
mcp_router.mount(ch_reader.ch_reader_router)
`

const sha256 = (value: Buffer | string): string => createHash('sha256').update(value).digest('hex')
function reviewedModule(path: keyof typeof APPLE_HEALTH_CLICKHOUSE.sourceEvidence, content: string) {
  return { path, content, originalSha256: APPLE_HEALTH_CLICKHOUSE.sourceEvidence[path], adaptedSha256: sha256(content) }
}
const queries = reviewedModule(queryModulePath, adapted)
const router = reviewedModule(routerModulePath, clickHouseRouter)
const modules = [queries, router]
export const appleHealthClickHouseQueryPolicy = `apple-health-clickhouse-bound-queries-${sha256(JSON.stringify(modules.map(module => module.adaptedSha256)))}`
export const previousAppleHealthClickHouseQueryPolicy = 'apple-health-clickhouse-bound-queries-931858b084a740b14eb011ac81be249d9073eaec9931ede56beabdbed27715e4'

export function isFixedAppleHealthClickHouse(repository: string, revision: string): boolean {
  return repository.toLowerCase() === `https://github.com/${APPLE_HEALTH_MCP_SOURCE.repository}` && revision === APPLE_HEALTH_CLICKHOUSE.revision
}

export async function prepareAppleHealthClickHouseQueries(selected: string): Promise<Record<string, string>> {
  for (const module of modules) {
    const bytes = await readIntakeFile(join(selected, module.path), false, 128 * 1024)
    if (bytes === undefined || sha256(bytes) !== module.originalSha256) throw new Error('Apple Health ClickHouse modules differ from their fixed source')
  }
  for (const module of modules) await writeFile(join(selected, module.path), module.content)
  return { policy: appleHealthClickHouseQueryPolicy, path: queries.path, originalSha256: queries.originalSha256,
    adaptedSha256: queries.adaptedSha256, routerPath: router.path, routerOriginalSha256: router.originalSha256,
    routerAdaptedSha256: router.adaptedSha256 }
}

export async function verifyAppleHealthClickHouseQueries(provider: string): Promise<void> {
  const lib = join(provider, 'venv', 'lib')
  const versions = (await readdir(lib).catch(() => [])).filter(name => /^python3\.\d+$/.test(name))
  const sites = [join(provider, 'venv', 'Lib', 'site-packages'), ...versions.map(name => join(lib, name, 'site-packages'))]
  for (const site of sites) {
    const checks = await Promise.all(modules.map(async module => {
      const bytes = await readIntakeFile(join(site, module.path), true, 128 * 1024)
      return bytes === undefined ? undefined : sha256(bytes) === module.adaptedSha256
    }))
    if (checks.every(check => check === undefined)) continue
    if (checks.some(check => check !== true)) {
      throw new Error('Installed Apple Health ClickHouse modules differ from their reviewed copy')
    }
    return
  }
  throw new Error('Reviewed Apple Health ClickHouse modules are missing from the installed source')
}
