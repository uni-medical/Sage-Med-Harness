"""The pinned Apple Health MCP DuckDB queries use the upstream tool signatures."""

import os
from pathlib import Path
from typing import Any

import duckdb

from app.schemas.record import HealthRecordSearchParams, IntervalType
from app.services.health.sql_helpers import get_table, join_string


def _query(statement: str, parameters: list[Any] | None = None) -> list[dict[str, Any]]:
    path = Path(os.environ.get("DUCKDB_FILENAME") or "applehealth.duckdb")
    if not path.is_file():
        raise ValueError("Set DUCKDB_FILENAME to an existing local DuckDB file")
    with duckdb.connect(str(path), read_only=True, config={"enable_external_access": False}) as database:
        return database.sql(statement, params=parameters).df().to_dict(orient="records")


def _where(filters: list[tuple[str, Any]]) -> tuple[str, list[Any]]:
    active = [(predicate, value) for predicate, value in filters if value is not None and value != ""]
    if not active:
        return "", []
    return " WHERE " + " AND ".join(predicate for predicate, _ in active), [value for _, value in active]


def _date_filters(table: str, date_from: str | None, date_to: str | None) -> list[tuple[str, Any]]:
    return [(f"{table}.startDate >= ?", date_from), (f"{table}.startDate <= ?", date_to)]


def _aggregate_columns(table: str) -> list[tuple[str, str]]:
    if table == "workouts":
        return [("workouts.duration", "workouts.durationUnit"), ("stats.sum", "stats.unit")]
    return [("records.value", "records.unit")]


def get_health_summary_from_duckdb() -> list[dict[str, Any]]:
    records = _query("SELECT type, COUNT(*) AS count FROM records GROUP BY type ORDER BY count DESC")
    workouts = _query("SELECT type, COUNT(*) AS count FROM workouts GROUP BY type ORDER BY count DESC")
    return records + workouts


def search_health_records_from_duckdb(params: HealthRecordSearchParams) -> list[dict[str, Any]]:
    table = get_table(params.record_type or "")
    value_column = "stats.sum" if table == "workouts" else "records.value"
    filters = [
        (f"{table}.type = ?", params.record_type),
        (f"{table}.sourceName = ?", params.source_name),
        *_date_filters(table, params.date_from, params.date_to),
        (f"{value_column} >= ?", params.value_min),
        (f"{value_column} <= ?", params.value_max),
    ]
    if table == "workouts":
        filters.extend([
            ("workouts.duration >= ?", params.min_workout_duration),
            ("workouts.duration <= ?", params.max_workout_duration),
        ])
    where, bound = _where(filters)
    statement = f"SELECT * FROM {table} {join_string(table)}{where} ORDER BY {table}.startDate DESC LIMIT ?"
    return _query(statement, [*bound, params.limit])


def get_statistics_by_type_from_duckdb(record_type: str) -> list[dict[str, Any]]:
    table = get_table(record_type)
    stat_type = "stats.type" if table == "workouts" else "records.type"
    results = []
    for value, unit in _aggregate_columns(table):
        results.extend(_query(
            f"""SELECT {table}.type, {stat_type} AS stat_type, COUNT(*) AS count,
                AVG({value}) AS average, SUM({value}) AS sum, MIN({value}) AS min, MAX({value}) AS max,
                {unit} AS unit
                FROM {table} {join_string(table)}
                WHERE {table}.type = ? GROUP BY {table}.type, {stat_type}, {unit}""",
            [record_type],
        ))
    return results


def get_trend_data_from_duckdb(
    record_type: str,
    interval: IntervalType = "month",
    date_from: str | None = None,
    date_to: str | None = None,
) -> list[dict[str, Any]]:
    table = get_table(record_type)
    where, bound = _where([(f"{table}.type = ?", record_type), *_date_filters(table, date_from, date_to)])
    results = []
    for value, unit in _aggregate_columns(table):
        results.extend(_query(
            f"""SELECT {table}.type, {table}.sourceName, time_bucket(CAST(? AS INTERVAL), {table}.startDate) AS interval,
                AVG({value}) AS average, SUM({value}) AS sum, MIN({value}) AS min, MAX({value}) AS max,
                COUNT(*) AS count, {unit} AS unit
                FROM {table} {join_string(table)}{where}
                GROUP BY interval, {table}.type, {table}.sourceName, {unit} ORDER BY interval ASC""",
            [f"1 {interval}", *bound],
        ))
    return results


def search_values_from_duckdb(
    record_type: str | None,
    value: str,
    date_from: str | None = None,
    date_to: str | None = None,
) -> list[dict[str, Any]]:
    table = get_table(record_type or "")
    value_predicate = "stats.sum = TRY_CAST(? AS DOUBLE)" if table == "workouts" else "records.textValue = ?"
    where, bound = _where([(f"{table}.type = ?", record_type), *_date_filters(table, date_from, date_to)])
    conjunction = " AND " if where else " WHERE "
    statement = f"SELECT * FROM {table} {join_string(table)}{where}{conjunction}{value_predicate} ORDER BY {table}.startDate DESC"
    return _query(statement, [*bound, value])
