"""IEEE literature deposited with Crossref, with open full text from PMC."""

import hashlib
import json
import os
import re
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from xml.etree import ElementTree

from requests.exceptions import ConnectionError, Timeout

from .crossref import CrossRefSearcher


CROSSREF_IEEE = "https://api.crossref.org/members/263/works"
PMC_ID_CONVERTER = "https://pmc.ncbi.nlm.nih.gov/tools/idconv/api/v1/articles/"
PMC_ARCHIVE = "https://pmc-oa-opendata.s3.amazonaws.com"
PMCID = re.compile(r"PMC[1-9][0-9]{0,11}")
DOI = re.compile(r"10\.[0-9]{4,9}/[-a-z0-9._;()/:]+")


def _ieee_doi(value):
    if not isinstance(value, str):
        raise ValueError("Use the IEEE DOI returned in paper_id by search_ieee.")
    value = value.strip().lower().removeprefix("https://doi.org/").removeprefix("doi:").strip()
    if len(value) > 240 or not DOI.fullmatch(value):
        raise ValueError("Use the IEEE DOI returned in paper_id by search_ieee.")
    return value


def _download_directory(value):
    if not isinstance(value, str) or not value or len(value) > 1024:
        raise ValueError("Provide a directory inside the IEEE tool's working directory.")
    root = Path.cwd().resolve()
    target = Path(value)
    if target.is_absolute():
        target = target.relative_to(root)
    if target.drive or target.root or ".." in target.parts:
        raise ValueError("The download directory must stay inside the IEEE tool's working directory.")
    for directory in target.parts:
        root /= directory
        root.mkdir(exist_ok=True)
        if root.is_symlink() or not root.is_dir():
            raise ValueError("The download directory must be a regular directory.")
    return root


def _records(parent, field):
    rows = parent.get(field) if isinstance(parent, dict) else None
    if not isinstance(rows, list):
        raise ValueError("The public literature service did not return a record list.")
    return rows


class IEEEOpenAccessSearcher(CrossRefSearcher):
    def _get_bytes(self, url, max_bytes, params=None, accept="application/json"):
        deadline = time.monotonic() + 40
        for attempt in range(2):
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"The literature service at {urlsplit(url).hostname} timed out.")
            try:
                with self.session.get(
                    url, params=params, headers={"Accept": accept}, stream=True,
                    allow_redirects=False, timeout=(min(8, remaining), min(12, remaining)),
                ) as response:
                    if response.status_code in (429, 502, 503, 504) and attempt == 0:
                        header = response.headers.get("Retry-After", "1")
                        if header.isascii() and header.isdigit() and len(header) <= 2:
                            seconds = int(header)
                            if seconds <= 5 and seconds < deadline - time.monotonic():
                                response.close()
                                time.sleep(seconds)
                                continue
                    if response.status_code != 200:
                        raise IOError(f"The literature service at {urlsplit(url).hostname} returned HTTP {response.status_code}.")
                    data = bytearray()
                    for block in response.iter_content(chunk_size=65536):
                        if time.monotonic() > deadline or len(data) + len(block) > max_bytes:
                            raise IOError("The public literature response exceeded its size or time limit.")
                        data.extend(block)
                    return bytes(data)
            except (ConnectionError, Timeout) as error:
                if attempt == 0 and time.monotonic() + 1 < deadline:
                    time.sleep(1)
                    continue
                raise IOError(f"Could not connect to the literature service at {urlsplit(url).hostname}.") from error

    def _get_json(self, url, params=None):
        result = json.loads(self._get_bytes(url, 6_000_000, params))
        if not isinstance(result, dict):
            raise ValueError("The public literature service returned invalid metadata.")
        return result

    def search(self, query, max_results=10, **kwargs):
        if not isinstance(query, str) or not query.strip() or len(query) > 2048:
            raise ValueError("Provide a keyword query of up to 2048 characters.")
        if type(max_results) is not int or not 0 <= max_results <= 1000:
            raise ValueError("max_results must be an integer from 0 to 1000.")
        if max_results == 0:
            return []
        try:
            doi = _ieee_doi(query)
        except ValueError:
            match = {"query.bibliographic": query, "sort": "relevance"}
        else:
            match = {"filter": f"doi:{doi}"}
        result = self._get_json(CROSSREF_IEEE, {**match, "rows": max_results})
        papers = []
        for item in _records(result.get("message"), "items")[:max_results]:
            if not isinstance(item, dict) or str(item.get("member")) != "263":
                continue
            paper = self._parse_crossref_item(item)
            if paper is None or not paper.doi:
                continue
            paper.source = "ieee"
            paper.pdf_url = ""
            paper.extra["metadata_source"] = "Crossref (IEEE member 263)"
            papers.append(paper)
        return papers

    def _pmc_accession(self, doi):
        member = self._get_json(CROSSREF_IEEE, {"filter": f"doi:{doi}", "rows": 1})
        if not any(
            isinstance(item, dict) and str(item.get("member")) == "263"
            and str(item.get("DOI", "")).lower() == doi for item in _records(member.get("message"), "items")
        ):
            raise ValueError("Crossref does not identify this DOI as an IEEE work.")
        result = self._get_json(PMC_ID_CONVERTER, {
            "ids": doi, "idtype": "doi", "format": "json", "tool": "sagemed-cli",
        })
        if result.get("status") != "ok":
            raise ValueError("The PMC ID Converter returned an unsuccessful DOI lookup.")
        for item in _records(result, "records"):
            if not isinstance(item, dict) or str(item.get("doi", "")).lower() != doi:
                continue
            pmcid = item.get("pmcid")
            if isinstance(pmcid, str) and PMCID.fullmatch(pmcid):
                return pmcid
        raise FileNotFoundError("The PMC ID Converter does not list a record for this IEEE DOI.")

    def _archive_record(self, doi):
        pmcid = self._pmc_accession(doi)
        listing = self._get_bytes(PMC_ARCHIVE + "/", 256_000, {
            "list-type": 2, "prefix": pmcid + ".", "delimiter": "/", "max-keys": 100,
        }, accept="application/xml")
        if b"<!DOCTYPE" in listing:
            raise ValueError("PMC archive listing has an unexpected XML declaration.")
        xml = ElementTree.fromstring(listing)
        if xml.findtext("{*}IsTruncated") != "false":
            raise ValueError("PMC archive returned a partial version listing.")
        pattern = re.compile(re.escape(pmcid) + r"\.([1-9][0-9]{0,5})/")
        versions = []
        for prefix in xml.findall("{*}CommonPrefixes/{*}Prefix"):
            match = pattern.fullmatch(prefix.text or "")
            if match:
                versions.append(int(match.group(1)))
        for version in sorted(set(versions), reverse=True):
            identifier = f"{pmcid}.{version}"
            record = self._get_json(f"{PMC_ARCHIVE}/metadata/{identifier}.json")
            if (record.get("pmcid") == pmcid and record.get("version") == version
                    and str(record.get("doi", "")).lower() == doi and record.get("is_pmc_openaccess") is True
                    and record.get("license_code") and record.get("pdf_url")):
                return identifier, record
        raise FileNotFoundError("The PMC Open Access archive has no released PDF for this IEEE DOI.")

    def _archive_asset(self, identifier, record, extension, max_bytes):
        source = record.get({"pdf": "pdf_url", "txt": "text_url"}[extension])
        if not isinstance(source, str) or len(source) > 512:
            raise FileNotFoundError("PMC did not release the requested version of this article.")
        parsed = urlsplit(source)
        expected_path = f"/{identifier}/{identifier}.{extension}"
        params = parse_qs(parsed.query)
        digests = params.get("md5", [])
        if (parsed.scheme != "s3" or parsed.netloc != "pmc-oa-opendata" or parsed.path != expected_path
                or parsed.fragment or len(digests) != 1 or not re.fullmatch(r"[a-f0-9]{32}", digests[0])):
            raise ValueError("PMC reported an unexpected archive object or checksum.")
        accept = "application/pdf" if extension == "pdf" else "text/plain"
        payload = self._get_bytes(PMC_ARCHIVE + expected_path, max_bytes, accept=accept)
        if hashlib.md5(payload, usedforsecurity=False).hexdigest() != digests[0]:
            raise IOError("The article did not match the checksum published with the PMC archive object.")
        return payload

    def _save_pdf(self, directory, identifier, record):
        payload = self._archive_asset(identifier, record, "pdf", 32 * 1024 * 1024)
        if not payload.startswith(b"%PDF-"):
            raise IOError("The released PMC file is not a PDF.")
        output = directory / f"ieee_{identifier}.pdf"
        if output.is_symlink():
            raise ValueError("The PDF destination cannot be a symbolic link.")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=directory, suffix=".tmp", delete=False) as handle:
                temporary = Path(handle.name)
                handle.write(payload)
            os.replace(temporary, output)
        finally:
            if temporary:
                temporary.unlink(missing_ok=True)
        return str(output)

    def download_pdf(self, paper_id, save_path="./downloads"):
        doi = _ieee_doi(paper_id)
        directory = _download_directory(save_path)
        identifier, record = self._archive_record(doi)
        return self._save_pdf(directory, identifier, record)

    def read_paper(self, paper_id, save_path="./downloads"):
        doi = _ieee_doi(paper_id)
        directory = _download_directory(save_path)
        identifier, record = self._archive_record(doi)
        text = self._archive_asset(identifier, record, "txt", 2_000_000).decode("utf-8").strip()
        if not text:
            raise IOError("The released PMC text is empty.")
        self._save_pdf(directory, identifier, record)
        return text
