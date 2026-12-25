"""Bounded LLM supervisor that can select IDs but cannot execute EEG tools."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Mapping, Sequence

from .contracts import ScientificContract, canonical_sha256
from .control_plane import (
    CandidateObservation,
    CandidatePlan,
    ControlPlaneError,
    SelectionDecision,
    choose_candidate,
)


@dataclass(frozen=True)
class SupervisorResponse:
    content: str | None
    tool_calls: tuple[Mapping[str, Any], ...]
    raw_envelope: Mapping[str, Any]


SupervisorCall = Callable[[list[dict[str, str]], list[dict[str, Any]]], SupervisorResponse]


def build_supervisor_prompt(
    contract: ScientificContract,
    candidates: Sequence[CandidatePlan],
    discovery: Sequence[CandidateObservation],
) -> tuple[list[dict[str, str]], list[dict[str, Any]]]:
    if {row.candidate_id for row in discovery} != {
        candidate.candidate_id for candidate in candidates
    }:
        raise ControlPlaneError("supervisor requires a complete discovery ledger")
    candidate_lines = []
    rows = {row.candidate_id: row for row in discovery}
    for candidate in candidates:
        row = rows[candidate.candidate_id]
        candidate_lines.append(
            f"{candidate.candidate_id}: ROI={candidate.roi_id} "
            f"channels={','.join(candidate.channels)}, window="
            f"{candidate.start_s:.3f}-{candidate.end_s:.3f}s, "
            f"n={row.n_subjects}, mean={row.mean_difference_uv:.8g}uV, "
            f"t={row.statistic:.8g}, p={row.p_value:.8g}, dz={row.effect_size_dz:.8g}"
        )
    messages = [
        {
            "role": "system",
            "content": (
                "You are the bounded Methodologist in an autonomous EEG system. "
                "You can select exactly one already executed discovery candidate, "
                "but you cannot call analysis tools, alter a candidate, view hidden "
                "confirmation data, or write a numerical conclusion. Choose a "
                "scientifically defensible candidate under the frozen contract. "
                "Return exactly one select_candidate function call."
            ),
        },
        {
            "role": "user",
            "content": (
                f"Question: {contract.question}\n"
                f"Contrast: {contract.conditions[0]} versus {contract.conditions[1]}\n"
                f"Expected direction: {contract.expected_direction}\n"
                f"Selection objective: {contract.selection_score}\n"
                "Discovery candidates:\n" + "\n".join(candidate_lines)
            ),
        },
    ]
    tools = [
        {
            "type": "function",
            "function": {
                "name": "select_candidate",
                "description": "Commit one existing discovery candidate ID.",
                "parameters": {
                    "type": "object",
                    "additionalProperties": False,
                    "properties": {
                        "selected_candidate_id": {
                            "type": "string",
                            "enum": [candidate.candidate_id for candidate in candidates],
                        },
                        "rationale_category": {
                            "type": "string",
                            "enum": [
                                "effect_strength",
                                "canonical_plausibility",
                                "directional_consistency",
                                "robustness_tradeoff",
                            ],
                        },
                    },
                    "required": ["selected_candidate_id", "rationale_category"],
                },
            },
        }
    ]
    return messages, tools


class BoundedLLMSupervisor:
    def __init__(self, call: SupervisorCall) -> None:
        self.call = call
        self.last_response: SupervisorResponse | None = None

    def select(
        self,
        contract: ScientificContract,
        candidates: Sequence[CandidatePlan],
        discovery: Sequence[CandidateObservation],
    ) -> SelectionDecision:
        messages, tools = build_supervisor_prompt(contract, candidates, discovery)
        response = self.call(messages, tools)
        self.last_response = response
        transcript = {
            "messages": messages,
            "tools": tools,
            "response": {
                "content": response.content,
                "tool_calls": [dict(row) for row in response.tool_calls],
                "raw_envelope": dict(response.raw_envelope),
            },
        }
        transcript_hash = canonical_sha256(transcript)
        if response.content not in (None, "") or len(response.tool_calls) != 1:
            raise ControlPlaneError("bounded supervisor must return one tool call and no prose")
        call = response.tool_calls[0]
        if set(call) != {"name", "arguments"} or call.get("name") != "select_candidate":
            raise ControlPlaneError("bounded supervisor called an unregistered function")
        arguments = call.get("arguments")
        if not isinstance(arguments, Mapping) or set(arguments) != {
            "selected_candidate_id",
            "rationale_category",
        }:
            raise ControlPlaneError("bounded supervisor arguments differ from schema")
        candidate_id = arguments.get("selected_candidate_id")
        rationale = arguments.get("rationale_category")
        allowed_ids = {candidate.candidate_id for candidate in candidates}
        allowed_rationales = {
            "effect_strength",
            "canonical_plausibility",
            "directional_consistency",
            "robustness_tradeoff",
        }
        if candidate_id not in allowed_ids or rationale not in allowed_rationales:
            raise ControlPlaneError("bounded supervisor selected an invalid value")
        expected = choose_candidate(contract, candidates, discovery)
        if candidate_id != expected.candidate_id:
            raise ControlPlaneError(
                "bounded supervisor choice violates the frozen selection objective"
            )
        return SelectionDecision(
            selected_candidate_id=str(candidate_id),
            method="bounded_llm_supervisor",
            response_count=1,
            transcript_sha256=transcript_hash,
            valid=True,
            rationale_category=str(rationale),
        )
