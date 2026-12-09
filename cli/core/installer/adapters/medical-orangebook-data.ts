// LOCKED: false
/** 数据：固定Medical源码；算法：只有缺省数据完全缺失时从官方完整JSON构建原查询使用的三张表。 */
export function medicalOrangeBookSource(original: string): string {
  const marker = '\ndef _load_tilde_file(path: Path) -> list[dict[str, str]]:\n'
  const missing = '        logger.warning("Orange Book file not found: %s", path)\n        return []'
  if (original.split(marker).length !== 2 || original.split(missing).length !== 2) throw new Error('Medical Orange Book data adapter anchors differ')
  return original.replace(marker, OPENFDA_TABLES + marker).replace(missing, `        if os.environ.get("ORANGE_BOOK_DIR") or any((_OB_DIR / name).exists() for name in ("products.txt", "patent.txt", "exclusivity.txt")):
            raise FileNotFoundError(f"Orange Book dataset is incomplete: {path}")
        return _openfda_tables()[path.name]`)
}

const OPENFDA_TABLES = `
_OPENFDA_TABLES: dict[str, list[dict[str, str]]] | None = None


def _openfda_tables() -> dict[str, list[dict[str, str]]]:
    """Load one complete official monthly snapshot; never turn missing data into no-match."""
    import hashlib
    import io
    import json
    import urllib.parse
    import urllib.request
    import zipfile
    global _OPENFDA_TABLES
    if _OPENFDA_TABLES is not None:
        return _OPENFDA_TABLES
    def fetch(url):
        request = urllib.request.Request(url, headers={"User-Agent": "medical-mcps/0.1.27 DSH-OrangeBook-adapter"})
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.read()
    metadata = json.loads(fetch("https://api.fda.gov/download.json"))["results"]["drug"]["orangebook"]
    total = metadata["total_records"]
    if type(total) is not int or total <= 0 or not metadata["partitions"]:
        raise ValueError("Invalid official Orange Book download manifest")
    records, provenance = [], []
    for part in metadata["partitions"]:
        url = part["file"]
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme != "https" or parsed.netloc != "download.open.fda.gov" or not parsed.path.startswith("/drug/orangebook/") or not parsed.path.endswith(".json.zip") or parsed.query or parsed.fragment:
            raise ValueError("Orange Book download is not an official FDA artifact")
        content = fetch(url)
        with zipfile.ZipFile(io.BytesIO(content)) as archive:
            names = [name for name in archive.namelist() if name.endswith(".json")]
            if len(names) != 1:
                raise ValueError("Orange Book archive must contain one JSON dataset")
            dataset = json.loads(archive.read(names[0]))["results"]
        if not isinstance(dataset, list) or len(dataset) != part["records"]:
            raise ValueError("Orange Book partition count differs from its manifest")
        records.extend(dataset)
        provenance.append({"url": url, "sha256": hashlib.sha256(content).hexdigest(), "records": len(dataset)})
    if len(records) != total:
        raise ValueError("Orange Book complete snapshot count differs from its manifest")
    tables: dict[str, list[dict[str, str]]] = {"products.txt": [], "patent.txt": [], "exclusivity.txt": []}
    seen = set()
    for record in records:
        products = record["products"]
        if len(products) != 1:
            raise ValueError("Orange Book record has ambiguous product identity")
        product = products[0]
        key = {"Appl_Type": product["application_type"], "Appl_No": product["application_number"], "Product_No": record["product_number"]}
        identity = tuple(key.values())
        if identity in seen or not all(isinstance(value, str) and value for value in identity):
            raise ValueError("Orange Book product identity is missing or duplicated")
        seen.add(identity)
        ingredients = product["active_ingredients"]
        if not ingredients:
            raise ValueError("Orange Book product ingredients are missing")
        tables["products.txt"].append({**key, "Ingredient": "; ".join(item["name"] for item in ingredients),
            "Trade_Name": product["brand_name"], "Applicant": product["application_name"], "Applicant_Full_Name": product["application_full_name"],
            "Strength": "; ".join(item.get("strength", "") for item in ingredients), "DF;Route": product["dosage_form"] + "; " + product["route"],
            "TE_Code": "; ".join(product.get("therapeutic_equivalence_codes", [])), "Approval_Date": record.get("approval_date", ""),
            "RLD": "Yes" if product["reference_listed_drug"] else "No"})
        for patent in record.get("patents", []):
            tables["patent.txt"].append({**key, "Patent_No": patent["patent_number"], "Patent_Expire_Date_Text": patent["expiration_date"],
                "Patent_Use_Code": patent.get("patent_use_code", ""), "Drug_Substance_Flag": "Y" if patent.get("drug_substance_flag") else "",
                "Drug_Product_Flag": "Y" if patent.get("drug_product_flag") else "", "Delist_Flag": "Y" if patent.get("patent_delist_flag") else ""})
        for exclusivity in record.get("exclusivity", []):
            tables["exclusivity.txt"].append({**key, "Exclusivity_Code": exclusivity["exclusivity_code"], "Exclusivity_Date": exclusivity["exclusivity_expiration_date"]})
    logger.info("OpenFDA Orange Book source %s", json.dumps({"exportDate": metadata["export_date"], "records": total, "artifacts": provenance}, separators=(",", ":")))
    _OPENFDA_TABLES = tables
    return tables

`
