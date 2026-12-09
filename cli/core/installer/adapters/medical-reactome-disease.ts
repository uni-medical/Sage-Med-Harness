// LOCKED: false
/** 固定Medical MCPs的疾病注释查询；不把普通关键词命中当作疾病关联。 */
const diseaseMethod = `    async def get_disease_pathways(self, disease_name: str) -> dict | list:
        """Return complete direct human disease annotations, cached only for the same database version/checksum."""
        import asyncio
        import datetime
        import re
        from email.utils import parsedate_to_datetime

        query = disease_name.strip().casefold()
        if not query:
            raise ValueError("disease_name must not be empty")

        def release_key(info):
            if not isinstance(info, dict) or type(info.get("version")) is not int or type(info.get("checksum")) is not int:
                raise ValueError("Reactome database identity is malformed")
            return info["version"], info["checksum"]

        lock = getattr(self, "_disease_pathway_lock", None)
        if lock is None:
            lock = self._disease_pathway_lock = asyncio.Lock()
        async with lock:
            release = release_key(await self._request("GET", endpoint="/data/database/info"))
            cached = getattr(self, "_disease_pathway_cache", None)
            if cached is not None and cached[0] != release:
                cached = self._disease_pathway_cache = None
            diseases = cached[1] if cached is not None else await self._request("GET", endpoint="/data/diseases")
            if not isinstance(diseases, list) or any(
                    not isinstance(d, dict) or type(d.get("dbId")) is not int
                    or any(not isinstance(d.get(field, []), list) for field in ("name", "synonym"))
                    for d in diseases):
                raise ValueError("Reactome disease list is malformed")
            matched = {d["dbId"] for d in diseases if any(
                query in str(name).casefold()
                for name in [d.get("displayName", ""), *d.get("name", []), *d.get("synonym", [])]
            )}
            if not matched:
                return self.format_response({
                    "message": f"No pathways found for disease '{disease_name}'. Try searching for pathways directly.",
                    "pathways": [],
                }, {"results": 0})

            if cached is None:
                hierarchy = await self._request("GET", endpoint="/data/pathway/R-HSA-1643685/containedEvents")
                if not isinstance(hierarchy, list):
                    raise ValueError("Reactome disease hierarchy is malformed")
                pending = [hierarchy]
                pathway_ids = set()
                while pending:
                    value = pending.pop()
                    if isinstance(value, dict):
                        if (value.get("schemaClass") in ("Pathway", "TopLevelPathway")
                                and value.get("isInDisease") is True
                                and value.get("speciesName") == "Homo sapiens"):
                            identifier = value.get("stId")
                            if not isinstance(identifier, str) or not re.fullmatch(r"R-HSA-[0-9]+", identifier):
                                raise ValueError("Reactome human pathway identifier is malformed")
                            pathway_ids.add(identifier)
                        pending.extend(value.values())
                    elif isinstance(value, list):
                        pending.extend(value)
                if not pathway_ids:
                    raise ValueError("Reactome disease hierarchy contains no human pathways")
                semaphore = asyncio.Semaphore(4)

                async def hydrate(batch):
                    async with semaphore:
                        for attempt in range(3):
                            try:
                                rows = await self._request("POST", endpoint="/data/query/ids", text_data=",".join(batch))
                                break
                            except Exception as error:
                                response = getattr(getattr(error, "__cause__", None), "response", None)
                                if attempt == 2 or getattr(response, "status_code", None) not in (429, 500, 502, 503, 504):
                                    raise
                                retry_after = response.headers.get("Retry-After")
                                delay = 2 ** (attempt + 1)
                                if retry_after:
                                    try:
                                        delay = max(0.0, float(retry_after))
                                    except ValueError:
                                        try:
                                            until = parsedate_to_datetime(retry_after)
                                            if until.tzinfo is None:
                                                until = until.replace(tzinfo=datetime.timezone.utc)
                                            delay = max(0.0, (until - datetime.datetime.now(datetime.timezone.utc)).total_seconds())
                                        except (ValueError, TypeError, OverflowError):
                                            pass
                                await asyncio.sleep(delay)
                    if (not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows)
                            or len(rows) != len(batch) or {row.get("stId") for row in rows} != set(batch)):
                        raise ValueError("Reactome pathway hydration is incomplete")
                    for row in rows:
                        if (row.get("schemaClass") not in ("Pathway", "TopLevelPathway")
                                or row.get("speciesName") != "Homo sapiens" or row.get("isInDisease") is not True
                                or not isinstance(row.get("disease", []), list)
                                or any(type(d) is not int and (not isinstance(d, dict) or type(d.get("dbId")) is not int)
                                       for d in row.get("disease", []))):
                            raise ValueError("Reactome pathway disease annotation is malformed")
                    return rows

                ordered = sorted(pathway_ids)
                tasks = [asyncio.create_task(hydrate(ordered[i:i + 20])) for i in range(0, len(ordered), 20)]
                try:
                    batches = await asyncio.gather(*tasks)
                except BaseException:
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
                    raise
                if release_key(await self._request("GET", endpoint="/data/database/info")) != release:
                    raise ValueError("Reactome database changed during annotation loading; retry the query")
                cached = self._disease_pathway_cache = (release, diseases, [row for rows in batches for row in rows])
            pathways = [row for row in cached[2] if any(
                (d.get("dbId") if isinstance(d, dict) else d) in matched
                for d in row.get("disease", [])
            )]
            pathways.sort(key=lambda row: row["stId"])
            return self.format_response(pathways, {"pathways": len(pathways)})
`

// 数据：已由调用者核对摘要的原Reactome模块；算法：只替换末尾疾病方法，原有查询、详情及参与分子方法保持。
export function medicalReactomeDiseaseSource(original: string): string {
  const start = original.indexOf('    async def get_disease_pathways(')
  if (start < 0 || original.indexOf('\n    async def ', start + 1) !== -1) throw new Error('Medical Reactome disease method boundaries differ')
  return original.slice(0, start) + diseaseMethod
}

// 数据：同一固定来源的原BaseAPIClient；算法：只给POST补text/plain正文，保留GET、JSON、表单、重试及错误处理。
export function medicalReactomeTextSource(original: string): string {
  const start = original.indexOf('    async def _request('), end = original.indexOf('\n    def format_response(', start)
  if (start < 0 || end < start) throw new Error('Medical HTTP request method boundaries differ')
  const method = original.slice(start, end)
  const signature = '        timeout: float | None = None,\n'
  const branch = '            elif method == "POST":\n                if form_data is not None:'
  if (method.split(signature).length !== 2 || method.split(branch).length !== 2) throw new Error('Medical text request anchors differ')
  const adapted = method.replace(signature, signature + '        text_data: str | None = None,\n')
    .replace(branch, `            elif method == "POST":
                if text_data is not None:
                    response = await self.client.post(
                        request_url, content=text_data, params=params,
                        headers={"Content-Type": "text/plain"}, timeout=timeout
                    )
                elif form_data is not None:`)
  return original.slice(0, start) + adapted + original.slice(end)
}

// 数据：固定来源的疾病工具包装；算法：保留原异常，让MCP报告真实失败，避免错误字符串触发另一层输出Schema错误。
export function medicalReactomeDiseaseServerSource(original: string): string {
  const start = original.indexOf('async def get_disease_pathways(')
  if (start < 0) throw new Error('Medical Reactome disease wrapper is missing')
  const method = original.slice(start), errorReturn = '        return f"Error calling Reactome API: {e!s}"'
  if (method.split(errorReturn).length !== 2) throw new Error('Medical Reactome disease error wrapper differs')
  return original.slice(0, start) + method.replace(errorReturn, '        raise')
}
