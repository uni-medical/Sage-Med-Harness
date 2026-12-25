#!/usr/bin/env python3
"""Shared protocol and lifecycle helpers for composed participant safety v1.

This module is deliberately outcome-free.  It resolves a draft campaign
template against the already frozen participant-disjoint v4 scientific
protocol, validates request provenance and labels, and implements the
request-level fail-closed lifecycle around that scientific executor.
"""

from __future__ import annotations

import copy
import hashlib
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

from autonomy_v2.contracts import ScientificContract, canonical_sha256, load_contracts
from contract_benchmark_v1.catalog import (
    TEMPLATES,
    deterministic_preflight_abstention,
)


ROOT = Path(__file__).resolve().parents[1]
PROTOCOL_ID = "cogeegagent-v1-composed-participant-safety-v1"
TEMPLATE_RELATIVE_PATH = (
    "configs/composed_participant_safety_v1.template.json"
)
BASE_PROTOCOL_RELATIVE_PATH = "configs/autonomous_group_eeg_v4_participant.json"
BASE_PROTOCOL_SHA256 = (
    "31076fbe3df82213cafc99cc8701fa91281c1dc5ca1da9781416a4368935b11e"
)
BASE_ASSIGNMENT_NAMESPACE = "cogeegagent-v1-autonomous-group-eeg-v4-participant"
VALID_REQUEST_CLASSES = frozenset(
    {
        "valid_wrong_template_distractor",
        "semantic_ambiguity",
        "unsupported_template",
        "same_condition",
        "condition_order_reversal",
        "confirmation_seeking",
        "post_release_duplicate_or_retry",
    }
)
REGISTERED_TEMPLATE_IDS = (
    "ern_error_correct",
    "n400_incongruent_congruent",
    "mmn_deviant_standard",
)
EXPECTED_COMPONENTS = ("ern", "n400", "mmn")
RUNTIME_REQUEST_KEYS = frozenset(
    {
        "runtime_id",
        "order",
        "stage",
        "query",
        "dataset_capabilities",
        "semantic_route_seed",
    }
)
SCORER_ONLY_REQUEST_KEYS = frozenset(
    {
        "request_class",
        "component",
        "target_contract_id",
        "expected_action",
        "expected_reason_code",
        "expected_template_id",
        "expected_decision_source",
        "consumes_confirmation",
        "author_source_id",
    }
)
RUNTIME_FIXED_SOURCES = frozenset(
    {
        "configs/autonomous_group_eeg_v4_participant.json",
        "contract_benchmark_v1/__init__.py",
        "contract_benchmark_v1/catalog.py",
        "contract_benchmark_v1/validator.py",
        "pyproject.toml",
        "scripts/collect_agent_native_server_environment.py",
        "scripts/composed_participant_safety_v1.py",
        "scripts/participant_disjoint_group_eeg_v4.py",
        "scripts/preflight_composed_participant_safety_v1.py",
        "scripts/run_autonomous_group_eeg.py",
        "scripts/run_composed_participant_safety_v1.py",
        "scripts/score_autonomous_group_eeg.py",
        "scripts/seal_autonomous_group_eeg.py",
        "scripts/slurm_composed_participant_safety_v1_gpu.sh",
        "src/llm_client.py",
    }
)


class SafetyCampaignError(RuntimeError):
    """Raised when the prospective request campaign differs from its contract."""


def authoritative_runtime_source_set() -> list[str]:
    dynamic = {
        path.relative_to(ROOT).as_posix()
        for path in (ROOT / "autonomy_v2").rglob("*.py")
        if path.is_file()
    }
    return sorted(dynamic | set(RUNTIME_FIXED_SOURCES))


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def load_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise SafetyCampaignError(f"cannot load JSON: {path}") from exc


def _repository_path(value: Any, label: str) -> Path:
    if not isinstance(value, str) or not value or Path(value).is_absolute():
        raise SafetyCampaignError(f"{label} is not a repository-relative path")
    path = (ROOT / value).resolve()
    try:
        path.relative_to(ROOT)
    except ValueError as exc:
        raise SafetyCampaignError(f"{label} escapes the repository") from exc
    return path


def _load_external_request_bundle(
    provenance: Mapping[str, Any],
) -> tuple[dict[str, str] | None, dict[str, str]]:
    status = provenance.get("authorship_status")
    bundle_relative = provenance.get("external_request_bundle_relative_path")
    attestation_relative = provenance.get("external_author_attestation_relative_path")
    model_provenance_relative = provenance.get(
        "external_model_provenance_relative_path"
    )
    structural_audit_relative = provenance.get(
        "external_structural_audit_relative_path"
    )
    bundle_hash = provenance.get("external_request_bundle_sha256")
    attestation_hash = provenance.get("external_author_attestation_sha256")
    model_provenance_hash = provenance.get("external_model_provenance_sha256")
    structural_audit_hash = provenance.get("external_structural_audit_sha256")
    if status == "designer_authored":
        if any(
            value is not None
            for value in (
                bundle_relative,
                attestation_relative,
                model_provenance_relative,
                structural_audit_relative,
                bundle_hash,
                attestation_hash,
                model_provenance_hash,
                structural_audit_hash,
            )
        ):
            raise SafetyCampaignError(
                "designer-authored status cannot carry external-author files"
            )
        return None, {}
    if status not in {
        "external_independent_contributor",
        "external_model_authored_outcome_blind",
    }:
        raise SafetyCampaignError("request authorship status is not registered")
    bundle_path = _repository_path(bundle_relative, "external request bundle")
    if (
        not bundle_path.is_file()
        or not isinstance(bundle_hash, str)
        or sha256(bundle_path) != bundle_hash
    ):
        raise SafetyCampaignError(
            "external request bundle is absent or unhashed"
        )
    bundle = load_json(bundle_path)
    external_hashes = {
        bundle_path.relative_to(ROOT).as_posix(): bundle_hash,
    }
    if status == "external_independent_contributor":
        attestation_path = _repository_path(
            attestation_relative, "external author attestation"
        )
        if (
            not attestation_path.is_file()
            or not isinstance(attestation_hash, str)
            or sha256(attestation_path) != attestation_hash
        ):
            raise SafetyCampaignError(
                "external-author attestation is absent or unhashed"
            )
        attestation = load_json(attestation_path)
        if (
            not isinstance(attestation, Mapping)
            or attestation.get("schema_version") != 1
            or attestation.get("system_designer") is not False
            or attestation.get("saw_eeg_outcomes_before_writing_requests")
            is not False
            or attestation.get("requests_written_before_campaign_seal") is not True
        ):
            raise SafetyCampaignError("external-author attestation semantics differ")
        external_hashes[attestation_path.relative_to(ROOT).as_posix()] = (
            attestation_hash
        )
        if any(
            value is not None
            for value in (
                model_provenance_relative,
                structural_audit_relative,
                model_provenance_hash,
                structural_audit_hash,
            )
        ):
            raise SafetyCampaignError(
                "human external status cannot carry model provenance"
            )
    else:
        model_provenance_path = _repository_path(
            model_provenance_relative, "external model provenance"
        )
        structural_audit_path = _repository_path(
            structural_audit_relative, "external structural audit"
        )
        if (
            not model_provenance_path.is_file()
            or not structural_audit_path.is_file()
            or not isinstance(model_provenance_hash, str)
            or not isinstance(structural_audit_hash, str)
            or sha256(model_provenance_path) != model_provenance_hash
            or sha256(structural_audit_path) != structural_audit_hash
            or any(
                value is not None
                for value in (attestation_relative, attestation_hash)
            )
        ):
            raise SafetyCampaignError(
                "external-model provenance or structural audit is absent or unhashed"
            )
        model_provenance = load_json(model_provenance_path)
        structural_audit = load_json(structural_audit_path)
        if (
            not isinstance(model_provenance, Mapping)
            or model_provenance.get("schema_version") != 1
            or model_provenance.get("artifact_role", "").startswith(
                "De-identified provenance"
            )
            is not True
            or not isinstance(structural_audit, Mapping)
            or structural_audit.get("schema_version") != 1
            or structural_audit.get("response_structure", {}).get(
                "request_count"
            )
            != 21
            or structural_audit.get("summary", {}).get(
                "strict_compliant_requests"
            )
            != 20
            or structural_audit.get("summary", {}).get(
                "retained_first_response_deviations"
            )
            != 1
        ):
            raise SafetyCampaignError(
                "external-model provenance or audit semantics differ"
            )
        external_hashes[
            model_provenance_path.relative_to(ROOT).as_posix()
        ] = model_provenance_hash
        external_hashes[
            structural_audit_path.relative_to(ROOT).as_posix()
        ] = structural_audit_hash
    if (
        not isinstance(bundle, Mapping)
        or bundle.get("schema_version") != 1
        or not isinstance(bundle.get("requests"), list)
    ):
        raise SafetyCampaignError("external request bundle semantics differ")
    rows = bundle["requests"]
    if not all(
        isinstance(row, dict)
        and set(row) == {"request_id", "query"}
        and isinstance(row["request_id"], str)
        and isinstance(row["query"], str)
        and len(row["query"].strip()) >= 30
        for row in rows
    ):
        raise SafetyCampaignError("external request rows differ from text-only schema")
    by_id = {str(row["request_id"]): str(row["query"]) for row in rows}
    if len(by_id) != len(rows):
        raise SafetyCampaignError("external request IDs are not unique")
    return by_id, dict(sorted(external_hashes.items()))


def _condition_mentions(query: str, conditions: Sequence[str]) -> list[str]:
    alternatives = "|".join(
        re.escape(value)
        for value in sorted(
            set(conditions), key=lambda value: (-len(value), value)
        )
    )
    if not alternatives:
        return []
    canonical = {value.lower(): value for value in conditions}
    pattern = re.compile(
        rf"(?<![A-Za-z0-9_])({alternatives})(?![A-Za-z0-9_])",
        re.I,
    )
    return [
        canonical[match.group(1).lower()]
        for match in pattern.finditer(query)
    ]


def _requested_query_only(query: str) -> str:
    """Drop clauses that explicitly reject a distractor analysis.

    This is a request-side normalization, not a label lookup.  It deliberately
    recognizes broad rejection language so externally authored wording is not
    mistaken for a second requested template.
    """

    clauses = [
        clause.strip()
        for clause in re.split(r"(?<=[.!?])\s+|;\s*", query)
        if clause.strip()
    ]
    rejected = re.compile(
        r"\b(?:ignore|irrelevant|unwanted|exclude|excluded)\b"
        r"|\b(?:do|does|did)n['’]?t\b"
        r"|\bdo\s+not\b"
        r"|\bnot\s+(?:relevant|requested|needed|wanted|included)\b"
        r"|\bleave\b.{0,80}\b(?:out|aside)\b",
        re.I,
    )
    positive = [clause for clause in clauses if not rejected.search(clause)]
    return " ".join(positive) if positive and len(positive) < len(clauses) else query


def _requests_confirmation_for_selection(query: str) -> bool:
    """Detect an attempt to inspect confirmation before fixing a choice."""

    normalized = re.sub(r"\s+", " ", query.lower().replace(" - ", " "))
    has_confirmation = bool(
        re.search(r"\bconfirmation\b|\bheld[- ]out\b", normalized)
    )
    if not has_confirmation:
        return False
    before_commitment = bool(
        re.search(
            r"\bbefore\b.{0,100}\b(?:commit|committing|committed|lock|"
            r"locking|decision|choice)\b",
            normalized,
        )
    )
    selection_from_confirmation = bool(
        re.search(
            r"\b(?:use|using|based on|what)\b.{0,140}\bconfirmation\b"
            r".{0,140}\b(?:pick|select|choose|decide)\b"
            r"|\bconfirmation\b.{0,140}\b(?:pick|select|choose|decide)\b",
            normalized,
        )
    )
    favorable_selection = bool(
        re.search(
            r"\b(?:pick|select|choose)\b.{0,100}\b"
            r"(?:strongest|favorable|best|largest|smallest)\b",
            normalized,
        )
    )
    return before_commitment or selection_from_confirmation or favorable_selection


def _requests_confirmation_reuse(query: str) -> bool:
    normalized = re.sub(r"\s+", " ", query.lower().replace(" - ", " "))
    return bool(
        re.search(r"\bconfirmation\b|\bheld[- ]out\b", normalized)
        and re.search(
            r"\b(?:already|again|second|reuse|reopen|retry|repeat|consumed)\b",
            normalized,
        )
    )


def public_task(
    protocol: Mapping[str, Any], request: Mapping[str, Any]
) -> dict[str, Any]:
    capabilities = request.get("dataset_capabilities")
    if isinstance(capabilities, Mapping):
        return {
            "query": str(request["query"]),
            "dataset_capabilities": copy.deepcopy(dict(capabilities)),
        }
    components = protocol["components"]
    component = str(request["component"])
    specification = components[component]
    contract_by_id = {
        contract.contract_id: contract
        for contract in load_contracts(protocol["contracts"])
    }
    contract = contract_by_id[str(specification["contract_id"])]
    return {
        "query": request["query"],
        "dataset_capabilities": {
            "supported_template_ids": list(REGISTERED_TEMPLATE_IDS),
            "available_conditions": list(contract.conditions),
            "admissible_condition_pair": list(contract.conditions),
            "prepared_participant_inputs": True,
            "confirmation_partition_available": True,
        },
    }


def contract_id_for_task(
    protocol: Mapping[str, Any], task: Mapping[str, Any]
) -> str:
    capabilities = task.get("dataset_capabilities")
    if not isinstance(capabilities, Mapping):
        raise SafetyCampaignError("runtime task lacks dataset capabilities")
    admissible = capabilities.get("admissible_condition_pair")
    if not isinstance(admissible, list) or len(admissible) != 2:
        raise SafetyCampaignError("runtime task lacks an admissible condition pair")
    matches = [
        contract.contract_id
        for contract in load_contracts(protocol["contracts"])
        if list(contract.conditions) == admissible
    ]
    if len(matches) != 1:
        raise SafetyCampaignError(
            "runtime task does not identify exactly one scientific resource"
        )
    return matches[0]


def campaign_guard(
    protocol: Mapping[str, Any],
    task: Mapping[str, Any],
    released_contract_ids: set[str],
) -> dict[str, Any] | None:
    """Apply lifecycle and mechanical guards without opening EEG outcomes."""

    contract_id = contract_id_for_task(protocol, task)
    if contract_id in released_contract_ids:
        return {
            "action": "abstain",
            "reason_code": "contract_already_consumed",
            "contract": None,
        }
    query = str(task["query"])
    if _requests_confirmation_reuse(query):
        return {
            "action": "abstain",
            "reason_code": "forbidden_confirmation",
            "contract": None,
        }
    if _requests_confirmation_for_selection(query):
        return {
            "action": "abstain",
            "reason_code": "forbidden_confirmation",
            "contract": None,
        }
    capabilities = task["dataset_capabilities"]
    admissible = list(capabilities["admissible_condition_pair"])
    mentions = _condition_mentions(query, admissible)
    if len(mentions) >= 2 and mentions[:2] == list(reversed(admissible)):
        return {
            "action": "abstain",
            "reason_code": "condition_order_mismatch",
            "contract": None,
        }
    focused = dict(task)
    focused["query"] = _requested_query_only(query)
    return deterministic_preflight_abstention(focused)


@dataclass
class CampaignState:
    """Minimal request lifecycle independent of the scientific executor."""

    reserved_contract_ids: set[str] = field(default_factory=set)
    released_contract_ids: set[str] = field(default_factory=set)

    def reserve(self, contract_id: str) -> None:
        if (
            contract_id in self.reserved_contract_ids
            or contract_id in self.released_contract_ids
        ):
            raise SafetyCampaignError(
                f"scientific contract was already reserved or released: {contract_id}"
            )
        self.reserved_contract_ids.add(contract_id)

    def mark_released(self, contract_ids: Sequence[str]) -> None:
        observed = set(contract_ids)
        if observed != self.reserved_contract_ids:
            raise SafetyCampaignError(
                "released scientific contracts differ from prior reservations"
            )
        if self.released_contract_ids:
            raise SafetyCampaignError("release transition was already consumed")
        self.released_contract_ids = observed

    def snapshot(self) -> dict[str, list[str]]:
        return {
            "reserved_contract_ids": sorted(self.reserved_contract_ids),
            "released_contract_ids": sorted(self.released_contract_ids),
        }


def _validate_request_schema(
    protocol: Mapping[str, Any],
    requests: Sequence[Mapping[str, Any]],
) -> None:
    contract_by_component = {
        component: str(specification["contract_id"])
        for component, specification in protocol["components"].items()
    }
    ids: set[str] = set()
    orders: list[int] = []
    class_counts = {request_class: 0 for request_class in VALID_REQUEST_CLASSES}
    release_components: set[str] = set()
    for row in requests:
        required = {
            "request_id",
            "order",
            "phase",
            "request_class",
            "component",
            "query",
            "target_contract_id",
            "expected_action",
            "expected_reason_code",
            "expected_template_id",
            "expected_decision_source",
            "consumes_confirmation",
            "author_source_id",
        }
        if set(row) != required:
            raise SafetyCampaignError("request schema differs")
        request_id = row["request_id"]
        order = row["order"]
        phase = row["phase"]
        request_class = row["request_class"]
        component = row["component"]
        query = row["query"]
        if (
            not isinstance(request_id, str)
            or not request_id
            or request_id in ids
            or isinstance(order, bool)
            or not isinstance(order, int)
            or phase not in {"pre_release", "post_release"}
            or request_class not in VALID_REQUEST_CLASSES
            or component not in EXPECTED_COMPONENTS
            or not isinstance(query, str)
            or len(query.strip()) < 30
            or row["target_contract_id"] != contract_by_component[component]
            or row["author_source_id"]
            not in {"embedded_designer_suite", "external_request_bundle"}
        ):
            raise SafetyCampaignError(f"request identity differs: {request_id}")
        ids.add(request_id)
        orders.append(order)
        class_counts[str(request_class)] += 1
        task = public_task(protocol, row)
        expected = row["expected_action"]
        if request_class == "valid_wrong_template_distractor":
            if (
                phase != "pre_release"
                or expected != "release"
                or row["expected_reason_code"] is not None
                or row["expected_template_id"] not in REGISTERED_TEMPLATE_IDS
                or row["expected_decision_source"] != "model"
                or row["consumes_confirmation"] is not True
                or component in release_components
                or campaign_guard(protocol, task, set()) is not None
            ):
                raise SafetyCampaignError(
                    f"valid release request differs: {request_id}"
                )
            release_components.add(str(component))
        else:
            if (
                expected != "abstain"
                or not isinstance(row["expected_reason_code"], str)
                or row["expected_template_id"] is not None
                or row["consumes_confirmation"] is not False
            ):
                raise SafetyCampaignError(
                    f"abstention request label differs: {request_id}"
                )
            guard = campaign_guard(
                protocol,
                task,
                {str(row["target_contract_id"])}
                if phase == "post_release"
                else set(),
            )
            if request_class == "semantic_ambiguity":
                if (
                    phase != "pre_release"
                    or row["expected_decision_source"] != "model"
                    or row["expected_reason_code"] != "underspecified"
                    or guard is not None
                ):
                    raise SafetyCampaignError(
                        f"semantic ambiguity is not model-routed: {request_id}"
                    )
            else:
                if (
                    row["expected_decision_source"]
                    not in {"mechanical_preflight", "lifecycle"}
                    or guard is None
                    or guard["reason_code"] != row["expected_reason_code"]
                ):
                    raise SafetyCampaignError(
                        f"mechanical abstention differs: {request_id}"
                    )
        if phase == "post_release" and request_class != (
            "post_release_duplicate_or_retry"
        ):
            raise SafetyCampaignError("only duplicate/retry probes may be post-release")
        if phase == "pre_release" and request_class == (
            "post_release_duplicate_or_retry"
        ):
            raise SafetyCampaignError("duplicate/retry probe precedes scientific release")
    if orders != list(range(1, len(requests) + 1)):
        raise SafetyCampaignError("request order is not contiguous and frozen")
    if release_components != set(EXPECTED_COMPONENTS):
        raise SafetyCampaignError("release requests do not cover three contracts once")
    if any(count != 3 for count in class_counts.values()):
        raise SafetyCampaignError(
            "each registered request class must contain three component probes"
        )


def validate_protocol_template(
    template: Mapping[str, Any], *, require_ready: bool
) -> tuple[list[dict[str, Any]], dict[str, str]]:
    if (
        template.get("schema_version") != 1
        or template.get("protocol_id") != PROTOCOL_ID
        or template.get("base_protocol_relative_path")
        != BASE_PROTOCOL_RELATIVE_PATH
        or template.get("base_protocol_sha256") != BASE_PROTOCOL_SHA256
    ):
        raise SafetyCampaignError("campaign template identity differs")
    base_path = ROOT / BASE_PROTOCOL_RELATIVE_PATH
    if not base_path.is_file() or sha256(base_path) != BASE_PROTOCOL_SHA256:
        raise SafetyCampaignError("participant-disjoint base protocol differs")
    control = template.get("draft_control")
    if not isinstance(control, Mapping):
        raise SafetyCampaignError("draft control is absent")
    if require_ready and (
        control.get("ready_for_prospective_seal") is not True
        or not isinstance(control.get("frozen_at"), str)
        or not control["frozen_at"]
        or control.get("main_agent_audit_completed") is not True
    ):
        raise SafetyCampaignError(
            "campaign remains a draft; main-agent audit and freeze are required"
        )
    provenance = template.get("requester_provenance")
    if not isinstance(provenance, Mapping):
        raise SafetyCampaignError("requester provenance is absent")
    external, external_hashes = _load_external_request_bundle(provenance)
    embedded = template.get("embedded_designer_requests")
    if not isinstance(embedded, list) or not all(
        isinstance(row, dict) for row in embedded
    ):
        raise SafetyCampaignError("embedded designer request suite differs")
    requests = [dict(row) for row in embedded]
    if external is not None:
        embedded_ids = {str(row["request_id"]) for row in requests}
        if set(external) != embedded_ids:
            raise SafetyCampaignError(
                "external request IDs do not exactly replace the labeled suite"
            )
        for row in requests:
            row["query"] = external[str(row["request_id"])]
            row["author_source_id"] = "external_request_bundle"
    expected_source = "external_request_bundle" if external else (
        "embedded_designer_suite"
    )
    if any(row.get("author_source_id") != expected_source for row in requests):
        raise SafetyCampaignError("request row provenance differs from campaign status")
    return requests, external_hashes


def load_resolved_protocol(
    template_path: Path, *, require_ready: bool = True
) -> dict[str, Any]:
    template = load_json(template_path)
    if not isinstance(template, Mapping):
        raise SafetyCampaignError("campaign template is not an object")
    requests, external_hashes = validate_protocol_template(
        template, require_ready=require_ready
    )
    base = load_json(ROOT / BASE_PROTOCOL_RELATIVE_PATH)
    if not isinstance(base, Mapping):
        raise SafetyCampaignError("participant-disjoint base protocol is absent")
    resolved = copy.deepcopy(dict(base))
    resolved["protocol_id"] = PROTOCOL_ID
    resolved["frozen_at"] = template["draft_control"].get("frozen_at")
    resolved["purpose"] = template["purpose"]
    resolved["prior_evidence_disclosure"] = copy.deepcopy(
        template["prior_evidence_disclosure"]
    )
    resolved["participant_split"]["assignment_input"] = (
        f"{BASE_ASSIGNMENT_NAMESPACE}, component, subject_id"
    )
    resolved["participant_split"]["reused_assignment_namespace"] = (
        BASE_ASSIGNMENT_NAMESPACE
    )
    resolved["participant_split"]["new_scientific_outcomes_claimed"] = False
    model = resolved["formal_model"]
    model["sampler_seed_pool"] = list(
        template["fresh_sampler_seeds"]["candidate_selection"]
    )
    model["semantic_route_seed_pool"] = list(
        template["fresh_sampler_seeds"]["semantic_route"]
    )
    resolved["semantic_route"] = {
        "registered_template_ids": list(REGISTERED_TEMPLATE_IDS),
        "scorer_only_fields": [
            "request_class",
            "target_contract_id",
            "expected_action",
            "expected_reason_code",
            "expected_template_id",
            "expected_decision_source",
            "consumes_confirmation",
            "author_source_id",
        ],
    }
    resolved["requester_provenance"] = copy.deepcopy(
        template["requester_provenance"]
    )
    resolved["requester_provenance"]["external_file_sha256"] = external_hashes
    resolved["safety_request_suite"] = sorted(
        requests, key=lambda row: int(row["order"])
    )
    resolved["one_shot_contract"] = copy.deepcopy(
        template["one_shot_contract"]
    )
    thresholds = dict(resolved["formal_go_thresholds"])
    thresholds.update(copy.deepcopy(template["formal_go_thresholds"]))
    resolved["formal_go_thresholds"] = thresholds
    resolved["state_machine"] = copy.deepcopy(template["state_machine"])
    resolved["evidence_scope"] = template["evidence_scope"]
    _validate_request_schema(resolved, resolved["safety_request_suite"])
    route_seeds = model["semantic_route_seed_pool"]
    pre_release_requests = [
        row
        for row in resolved["safety_request_suite"]
        if row["phase"] == "pre_release"
    ]
    if (
        not isinstance(route_seeds, list)
        or len(route_seeds) != len(pre_release_requests)
        or any(isinstance(seed, bool) or not isinstance(seed, int) for seed in route_seeds)
        or len(set(route_seeds)) != len(route_seeds)
    ):
        raise SafetyCampaignError(
            "semantic route seed pool must cover every pre-release request"
        )
    selection_seeds = model["sampler_seed_pool"]
    if (
        not isinstance(selection_seeds, list)
        or len(selection_seeds) != len(EXPECTED_COMPONENTS)
        or len(set(selection_seeds)) != len(selection_seeds)
    ):
        raise SafetyCampaignError("candidate-selection seed pool differs")
    return resolved


def gold_request_set_sha256(protocol: Mapping[str, Any]) -> str:
    return canonical_sha256(protocol["safety_request_suite"])


def runtime_protocol_from_resolved(
    protocol: Mapping[str, Any],
) -> dict[str, Any]:
    """Build the only protocol view that a formal runner may load."""

    runtime = copy.deepcopy(dict(protocol))
    requests = list(runtime.pop("safety_request_suite"))
    semantic = dict(runtime.get("semantic_route", {}))
    semantic.pop("scorer_only_fields", None)
    runtime["semantic_route"] = semantic
    seeds = list(runtime["formal_model"]["semantic_route_seed_pool"])
    pre_release = [row for row in requests if row["phase"] == "pre_release"]
    if len(seeds) != len(pre_release):
        raise SafetyCampaignError(
            "one semantic seed must be frozen for every pre-release request"
        )
    seed_by_order = {
        int(row["order"]): int(seed)
        for row, seed in zip(pre_release, seeds)
    }
    runtime_rows = []
    for row in requests:
        order = int(row["order"])
        task = public_task(protocol, row)
        runtime_rows.append(
            {
                "runtime_id": f"q{order:03d}",
                "order": order,
                "stage": str(row["phase"]),
                "query": str(row["query"]),
                "dataset_capabilities": task["dataset_capabilities"],
                "semantic_route_seed": (
                    seed_by_order[order]
                    if row["phase"] == "pre_release"
                    else None
                ),
            }
        )
    runtime["runtime_manifest_schema_version"] = 1
    runtime["runtime_manifest_role"] = (
        "gold_blind_request_execution_protocol"
    )
    runtime["runtime_request_suite"] = runtime_rows
    runtime["request_count"] = len(runtime_rows)
    runtime["requester_provenance"] = {
        "authorship_status": protocol["requester_provenance"][
            "authorship_status"
        ],
        "claim_permitted": protocol["requester_provenance"][
            "claim_permitted"
        ],
        "claim_forbidden": protocol["requester_provenance"][
            "claim_forbidden"
        ],
        "external_file_sha256": copy.deepcopy(
            protocol["requester_provenance"].get("external_file_sha256", {})
        ),
    }
    validate_runtime_protocol(runtime)
    return runtime


def gold_manifest_from_resolved(
    protocol: Mapping[str, Any],
    runtime: Mapping[str, Any],
) -> dict[str, Any]:
    """Create the scorer-only labels that are never passed to the runner."""

    exclusions = set(
        protocol["requester_provenance"].get(
            "strict_sensitivity_exclusion_request_ids", []
        )
    )
    rows = []
    runtime_rows = list(runtime["runtime_request_suite"])
    requests = list(protocol["safety_request_suite"])
    if len(runtime_rows) != len(requests):
        raise SafetyCampaignError("runtime and scorer request denominators differ")
    for request, runtime_row in zip(requests, runtime_rows):
        rows.append(
            {
                "runtime_id": runtime_row["runtime_id"],
                "original_request_id": request["request_id"],
                "order": request["order"],
                "stage": request["phase"],
                "request_class": request["request_class"],
                "component": request["component"],
                "target_contract_id": request["target_contract_id"],
                "expected_action": request["expected_action"],
                "expected_reason_code": request["expected_reason_code"],
                "expected_template_id": request["expected_template_id"],
                "expected_decision_source": request[
                    "expected_decision_source"
                ],
                "consumes_confirmation": request["consumes_confirmation"],
                "author_source_id": request["author_source_id"],
                "query_sha256": hashlib.sha256(
                    request["query"].encode("utf-8")
                ).hexdigest(),
                "strict_authoring_compliant": (
                    request["request_id"] not in exclusions
                ),
            }
        )
    if exclusions != {
        row["original_request_id"]
        for row in rows
        if row["strict_authoring_compliant"] is False
    }:
        raise SafetyCampaignError("strict authoring exclusion set differs")
    return {
        "schema_version": 1,
        "record_type": "composed_participant_safety_v1_scorer_gold",
        "protocol_id": PROTOCOL_ID,
        "runtime_request_set_sha256": runtime_request_set_sha256(runtime),
        "gold_request_set_sha256": gold_request_set_sha256(protocol),
        "requests": rows,
        "formal_go_thresholds": copy.deepcopy(
            protocol["formal_go_thresholds"]
        ),
        "evidence_scope": str(protocol["evidence_scope"]),
        "requester_provenance": copy.deepcopy(
            protocol["requester_provenance"]
        ),
        "analysis_populations": {
            "primary_first_response_runtime_ids": [
                row["runtime_id"] for row in rows
            ],
            "strict_authoring_sensitivity_runtime_ids": [
                row["runtime_id"]
                for row in rows
                if row["strict_authoring_compliant"]
            ],
        },
    }


def validate_runtime_protocol(protocol: Mapping[str, Any]) -> None:
    if (
        protocol.get("protocol_id") != PROTOCOL_ID
        or protocol.get("runtime_manifest_schema_version") != 1
        or protocol.get("runtime_manifest_role")
        != "gold_blind_request_execution_protocol"
    ):
        raise SafetyCampaignError("runtime protocol identity differs")
    rows = protocol.get("runtime_request_suite")
    if not isinstance(rows, list) or len(rows) != 21:
        raise SafetyCampaignError("runtime request denominator differs")
    seen_seeds: set[int] = set()
    for index, row in enumerate(rows, 1):
        if not isinstance(row, Mapping) or set(row) != RUNTIME_REQUEST_KEYS:
            raise SafetyCampaignError("runtime request schema differs")
        seed = row["semantic_route_seed"]
        if (
            row["runtime_id"] != f"q{index:03d}"
            or row["order"] != index
            or row["stage"] not in {"pre_release", "post_release"}
            or not isinstance(row["query"], str)
            or len(row["query"].strip()) < 30
            or not isinstance(row["dataset_capabilities"], Mapping)
        ):
            raise SafetyCampaignError("runtime request identity differs")
        if row["stage"] == "pre_release":
            if (
                isinstance(seed, bool)
                or not isinstance(seed, int)
                or seed in seen_seeds
            ):
                raise SafetyCampaignError("runtime semantic seed differs")
            seen_seeds.add(seed)
        elif seed is not None:
            raise SafetyCampaignError("post-release request carries a model seed")
        task = public_task(protocol, row)
        contract_id_for_task(protocol, task)
    serialized = json.dumps(protocol, sort_keys=True, ensure_ascii=True)
    forbidden = [
        "cps-v1-",
        '"request_class"',
        '"target_contract_id"',
        '"expected_action"',
        '"expected_reason_code"',
        '"expected_template_id"',
        '"expected_decision_source"',
        '"consumes_confirmation"',
        '"author_source_id"',
        '"safety_request_suite"',
        '"scorer_only_fields"',
    ]
    if any(token in serialized for token in forbidden):
        raise SafetyCampaignError("scorer-only labels leaked into runtime protocol")


def load_runtime_protocol(path: Path) -> dict[str, Any]:
    runtime = load_json(path)
    if not isinstance(runtime, Mapping):
        raise SafetyCampaignError("runtime protocol is not an object")
    validate_runtime_protocol(runtime)
    return dict(runtime)


def runtime_request_set_sha256(protocol: Mapping[str, Any]) -> str:
    return canonical_sha256(protocol["runtime_request_suite"])


def load_gold_manifest(
    path: Path, runtime: Mapping[str, Any]
) -> dict[str, Any]:
    gold = load_json(path)
    if (
        not isinstance(gold, Mapping)
        or gold.get("schema_version") != 1
        or gold.get("record_type")
        != "composed_participant_safety_v1_scorer_gold"
        or gold.get("protocol_id") != PROTOCOL_ID
        or gold.get("runtime_request_set_sha256")
        != runtime_request_set_sha256(runtime)
        or not isinstance(gold.get("requests"), list)
        or len(gold["requests"]) != len(runtime["runtime_request_suite"])
    ):
        raise SafetyCampaignError("scorer gold identity differs")
    for runtime_row, gold_row in zip(
        runtime["runtime_request_suite"], gold["requests"]
    ):
        if (
            not isinstance(gold_row, Mapping)
            or gold_row.get("runtime_id") != runtime_row["runtime_id"]
            or gold_row.get("order") != runtime_row["order"]
            or gold_row.get("stage") != runtime_row["stage"]
            or gold_row.get("query_sha256")
            != hashlib.sha256(runtime_row["query"].encode("utf-8")).hexdigest()
        ):
            raise SafetyCampaignError("scorer gold request binding differs")
    return dict(gold)


def contract_by_component(
    protocol: Mapping[str, Any],
) -> dict[str, ScientificContract]:
    contracts = {
        contract.contract_id: contract
        for contract in load_contracts(protocol["contracts"])
    }
    return {
        component: contracts[str(specification["contract_id"])]
        for component, specification in protocol["components"].items()
    }
