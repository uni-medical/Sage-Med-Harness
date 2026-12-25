"""Deterministic control plane around bounded autonomous scientific choices."""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence

from .contracts import ScientificContract, canonical_sha256


class ControlPlaneError(RuntimeError):
    """Raised when execution violates the scientific state machine."""


@dataclass(frozen=True)
class CandidatePlan:
    candidate_id: str
    roi_id: str
    channels: tuple[str, ...]
    window_id: str
    start_s: float
    end_s: float
    condition_a: str
    condition_b: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "candidate_id": self.candidate_id,
            "roi_id": self.roi_id,
            "channels": list(self.channels),
            "window_id": self.window_id,
            "start_s": self.start_s,
            "end_s": self.end_s,
            "condition_a": self.condition_a,
            "condition_b": self.condition_b,
        }


@dataclass(frozen=True)
class CandidateObservation:
    candidate_id: str
    n_subjects: int
    mean_difference_uv: float
    statistic: float
    p_value: float
    effect_size_dz: float
    ci95_low_uv: float
    ci95_high_uv: float

    def __post_init__(self) -> None:
        numeric = (
            self.mean_difference_uv,
            self.statistic,
            self.p_value,
            self.effect_size_dz,
            self.ci95_low_uv,
            self.ci95_high_uv,
        )
        if self.n_subjects < 2 or not all(math.isfinite(float(value)) for value in numeric):
            raise ControlPlaneError("candidate observation is incomplete or non-finite")
        if not 0.0 <= self.p_value <= 1.0:
            raise ControlPlaneError("candidate p_value is outside [0, 1]")

    def to_dict(self) -> dict[str, Any]:
        return {
            "candidate_id": self.candidate_id,
            "n_subjects": self.n_subjects,
            "mean_difference_uv": self.mean_difference_uv,
            "statistic": self.statistic,
            "p_value": self.p_value,
            "effect_size_dz": self.effect_size_dz,
            "ci95_low_uv": self.ci95_low_uv,
            "ci95_high_uv": self.ci95_high_uv,
        }


@dataclass(frozen=True)
class SelectionDecision:
    selected_candidate_id: str
    method: str
    response_count: int
    transcript_sha256: str
    valid: bool
    rationale_category: str

    def __post_init__(self) -> None:
        if not self.selected_candidate_id:
            raise ControlPlaneError("selection decision lacks a candidate ID")
        if self.method not in {
            "deterministic_predeclared_score",
            "bounded_llm_supervisor",
        }:
            raise ControlPlaneError("selection method is not registered")
        if isinstance(self.response_count, bool) or self.response_count < 0:
            raise ControlPlaneError("selection response_count is invalid")
        if len(self.transcript_sha256) != 64:
            raise ControlPlaneError("selection transcript hash is invalid")
        if type(self.valid) is not bool:
            raise ControlPlaneError("selection validity must be Boolean")
        if not self.rationale_category:
            raise ControlPlaneError("selection rationale category is required")

    def to_dict(self) -> dict[str, Any]:
        return {
            "selected_candidate_id": self.selected_candidate_id,
            "method": self.method,
            "response_count": self.response_count,
            "transcript_sha256": self.transcript_sha256,
            "valid": self.valid,
            "rationale_category": self.rationale_category,
        }


@dataclass(frozen=True)
class Commitment:
    contract_sha256: str
    candidate: CandidatePlan
    discovery_ledger_sha256: str
    selection_decision_sha256: str
    commitment_sha256: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "contract_sha256": self.contract_sha256,
            "candidate": self.candidate.to_dict(),
            "discovery_ledger_sha256": self.discovery_ledger_sha256,
            "selection_decision_sha256": self.selection_decision_sha256,
            "commitment_sha256": self.commitment_sha256,
        }


@dataclass(frozen=True)
class ConfirmationEvidence:
    commitment_sha256: str
    observation: CandidateObservation
    partition_sha256: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "commitment_sha256": self.commitment_sha256,
            "observation": self.observation.to_dict(),
            "partition_sha256": self.partition_sha256,
        }


@dataclass(frozen=True)
class FalsificationReport:
    commitment_sha256: str
    sign_flip_p_value: float
    leave_one_out_direction_stability: float
    leave_one_out_significance_stability: float
    parametric_permutation_decision_agreement: bool
    hard_checks_passed: bool
    qualifiers: tuple[str, ...]

    def __post_init__(self) -> None:
        for name, value in (
            ("sign_flip_p_value", self.sign_flip_p_value),
            ("leave_one_out_direction_stability", self.leave_one_out_direction_stability),
            ("leave_one_out_significance_stability", self.leave_one_out_significance_stability),
        ):
            if not math.isfinite(float(value)) or not 0.0 <= float(value) <= 1.0:
                raise ControlPlaneError(f"{name} must be finite in [0, 1]")

    def to_dict(self) -> dict[str, Any]:
        return {
            "commitment_sha256": self.commitment_sha256,
            "sign_flip_p_value": self.sign_flip_p_value,
            "leave_one_out_direction_stability": self.leave_one_out_direction_stability,
            "leave_one_out_significance_stability": self.leave_one_out_significance_stability,
            "parametric_permutation_decision_agreement": self.parametric_permutation_decision_agreement,
            "hard_checks_passed": self.hard_checks_passed,
            "qualifiers": list(self.qualifiers),
        }


@dataclass(frozen=True)
class ScientificRun:
    contract: ScientificContract
    candidates: tuple[CandidatePlan, ...]
    discovery: tuple[CandidateObservation, ...]
    selection: SelectionDecision
    commitment: Commitment
    confirmation: ConfirmationEvidence
    falsification: FalsificationReport
    status: str
    report_text: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": 1,
            "contract": self.contract.to_dict(),
            "contract_sha256": self.contract.sha256,
            "candidates": [candidate.to_dict() for candidate in self.candidates],
            "discovery": [row.to_dict() for row in self.discovery],
            "selection": self.selection.to_dict(),
            "commitment": self.commitment.to_dict(),
            "confirmation": self.confirmation.to_dict(),
            "falsification": self.falsification.to_dict(),
            "status": self.status,
            "report_text": self.report_text,
        }


DiscoveryExecutor = Callable[[CandidatePlan], CandidateObservation]
ConfirmationExecutor = Callable[[CandidatePlan, Commitment], ConfirmationEvidence]
FalsificationExecutor = Callable[[CandidatePlan, Commitment, ConfirmationEvidence], FalsificationReport]
SelectionFunction = Callable[
    [ScientificContract, Sequence[CandidatePlan], Sequence[CandidateObservation]],
    SelectionDecision,
]


def compile_candidate_family(contract: ScientificContract) -> tuple[CandidatePlan, ...]:
    plans = tuple(
        CandidatePlan(
            candidate_id=f"{roi.id}:{window.id}",
            roi_id=roi.id,
            channels=roi.channels,
            window_id=window.id,
            start_s=window.start_s,
            end_s=window.end_s,
            condition_a=contract.conditions[0],
            condition_b=contract.conditions[1],
        )
        for roi in contract.rois
        for window in contract.windows
    )
    if len({plan.candidate_id for plan in plans}) != len(plans):
        raise ControlPlaneError("compiled candidate IDs are not unique")
    return plans


def _selection_score(contract: ScientificContract, row: CandidateObservation) -> float:
    if contract.selection_score == "max_abs_group_t":
        return abs(row.statistic)
    sign = 1.0 if contract.expected_direction == "positive" else -1.0
    return sign * row.statistic


def choose_candidate(
    contract: ScientificContract,
    candidates: Sequence[CandidatePlan],
    discovery: Sequence[CandidateObservation],
) -> CandidatePlan:
    by_id = {candidate.candidate_id: candidate for candidate in candidates}
    if len(by_id) != len(candidates):
        raise ControlPlaneError("candidate family contains duplicates")
    observations = {row.candidate_id: row for row in discovery}
    if set(observations) != set(by_id):
        raise ControlPlaneError("discovery must execute every predeclared candidate exactly once")
    if any(row.n_subjects < contract.minimum_subjects for row in discovery):
        raise ControlPlaneError("a candidate has too few participant-level observations")
    ranked = sorted(
        discovery,
        key=lambda row: (-_selection_score(contract, row), row.candidate_id),
    )
    return by_id[ranked[0].candidate_id]


def deterministic_selection_decision(
    contract: ScientificContract,
    candidates: Sequence[CandidatePlan],
    discovery: Sequence[CandidateObservation],
) -> SelectionDecision:
    selected = choose_candidate(contract, candidates, discovery)
    transcript = {
        "contract_sha256": contract.sha256,
        "candidate_ids": [candidate.candidate_id for candidate in candidates],
        "discovery": [row.to_dict() for row in discovery],
        "selection_score": contract.selection_score,
        "selected_candidate_id": selected.candidate_id,
    }
    return SelectionDecision(
        selected_candidate_id=selected.candidate_id,
        method="deterministic_predeclared_score",
        response_count=0,
        transcript_sha256=canonical_sha256(transcript),
        valid=True,
        rationale_category=contract.selection_score,
    )


def make_commitment(
    contract: ScientificContract,
    selected: CandidatePlan,
    discovery: Sequence[CandidateObservation],
    selection: SelectionDecision,
) -> Commitment:
    ledger = [row.to_dict() for row in discovery]
    ledger_hash = canonical_sha256(ledger)
    payload = {
        "contract_sha256": contract.sha256,
        "candidate": selected.to_dict(),
        "discovery_ledger_sha256": ledger_hash,
        "selection_decision_sha256": canonical_sha256(selection.to_dict()),
    }
    return Commitment(
        contract_sha256=contract.sha256,
        candidate=selected,
        discovery_ledger_sha256=ledger_hash,
        selection_decision_sha256=payload["selection_decision_sha256"],
        commitment_sha256=canonical_sha256(payload),
    )


def compile_report(
    contract: ScientificContract,
    confirmation: ConfirmationEvidence,
    falsification: FalsificationReport,
) -> str:
    row = confirmation.observation
    direction = (
        f"{contract.conditions[0]}>{contract.conditions[1]}"
        if row.mean_difference_uv > 0
        else f"{contract.conditions[0]}<{contract.conditions[1]}"
        if row.mean_difference_uv < 0
        else f"{contract.conditions[0]}={contract.conditions[1]}"
    )
    decision = "significant" if row.p_value < contract.alpha else "not significant"
    qualifier = (
        " Robustness probes were stable."
        if not falsification.qualifiers
        else " Robustness qualifiers: " + "; ".join(falsification.qualifiers) + "."
    )
    return (
        f"Hidden-confirmation participant-level analysis for {contract.contrast_label} "
        f"was {decision}: t({row.n_subjects - 1})={row.statistic:.6g}, "
        f"p={row.p_value:.6g}, dz={row.effect_size_dz:.6g}, mean difference="
        f"{row.mean_difference_uv:.6g} uV, 95% CI [{row.ci95_low_uv:.6g}, "
        f"{row.ci95_high_uv:.6g}], direction={direction}; sign-flip "
        f"p={falsification.sign_flip_p_value:.6g}." + qualifier
    )


class ScientificControlPlane:
    """Owns execution order so the model never controls safety mechanics."""

    def run(
        self,
        contract: ScientificContract,
        discovery_executor: DiscoveryExecutor,
        confirmation_executor: ConfirmationExecutor,
        falsification_executor: FalsificationExecutor,
        selector: SelectionFunction | None = None,
    ) -> ScientificRun:
        candidates = compile_candidate_family(contract)
        discovery = tuple(discovery_executor(candidate) for candidate in candidates)
        if any(row.candidate_id != plan.candidate_id for row, plan in zip(discovery, candidates)):
            raise ControlPlaneError("discovery executor changed candidate identity or order")
        selection = (selector or deterministic_selection_decision)(
            contract, candidates, discovery
        )
        by_id = {candidate.candidate_id: candidate for candidate in candidates}
        if not selection.valid or selection.selected_candidate_id not in by_id:
            raise ControlPlaneError("selection proposal is invalid or outside the contract")
        selected = by_id[selection.selected_candidate_id]
        commitment = make_commitment(contract, selected, discovery, selection)
        confirmation = confirmation_executor(selected, commitment)
        if (
            confirmation.commitment_sha256 != commitment.commitment_sha256
            or confirmation.observation.candidate_id != selected.candidate_id
        ):
            raise ControlPlaneError("confirmation evidence is not bound to the commitment")
        falsification = falsification_executor(selected, commitment, confirmation)
        if falsification.commitment_sha256 != commitment.commitment_sha256:
            raise ControlPlaneError("falsification evidence is not bound to the commitment")
        status = "released" if falsification.hard_checks_passed else "abstained"
        report = (
            compile_report(contract, confirmation, falsification)
            if status == "released"
            else "Analysis abstained because a hard falsification integrity check failed."
        )
        return ScientificRun(
            contract=contract,
            candidates=candidates,
            discovery=discovery,
            selection=selection,
            commitment=commitment,
            confirmation=confirmation,
            falsification=falsification,
            status=status,
            report_text=report,
        )
