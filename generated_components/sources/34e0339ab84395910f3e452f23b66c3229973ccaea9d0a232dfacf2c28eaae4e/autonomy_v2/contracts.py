"""Strict, hashable scientific contracts for autonomous EEG analyses."""

from __future__ import annotations

import hashlib
import json
import math
import re
from dataclasses import dataclass
from typing import Any, Mapping, Sequence


IDENTIFIER = re.compile(r"^[a-z0-9][a-z0-9_.:-]*$")
REQUIRED_NEGATIVE_CONTROLS = frozenset(
    {"sign_flip_permutation", "leave_one_subject_out"}
)


class ContractError(ValueError):
    """Raised when a scientific contract is incomplete or inconsistent."""


def _identifier(value: Any, context: str) -> str:
    if not isinstance(value, str) or not IDENTIFIER.fullmatch(value):
        raise ContractError(f"{context} must be a lowercase stable identifier")
    return value


def _finite(value: Any, context: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ContractError(f"{context} must be numeric")
    number = float(value)
    if not math.isfinite(number):
        raise ContractError(f"{context} must be finite")
    return number


def canonical_json(value: Any) -> str:
    try:
        return json.dumps(
            value,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=True,
            allow_nan=False,
        )
    except (TypeError, ValueError) as exc:
        raise ContractError(f"value is not strict JSON: {exc}") from exc


def canonical_sha256(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("ascii")).hexdigest()


@dataclass(frozen=True)
class ROI:
    id: str
    channels: tuple[str, ...]

    def __post_init__(self) -> None:
        _identifier(self.id, "roi.id")
        if not self.channels or any(
            not isinstance(channel, str) or not channel.strip()
            for channel in self.channels
        ):
            raise ContractError("roi.channels must contain non-empty channel names")
        if len(set(self.channels)) != len(self.channels):
            raise ContractError("roi.channels contains duplicates")

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> "ROI":
        if set(value) != {"id", "channels"}:
            raise ContractError("ROI must contain exactly id and channels")
        channels = value["channels"]
        if not isinstance(channels, list):
            raise ContractError("roi.channels must be a list")
        return cls(id=_identifier(value["id"], "roi.id"), channels=tuple(channels))

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "channels": list(self.channels)}


@dataclass(frozen=True)
class TimeWindow:
    id: str
    start_s: float
    end_s: float

    def __post_init__(self) -> None:
        _identifier(self.id, "window.id")
        start = _finite(self.start_s, "window.start_s")
        end = _finite(self.end_s, "window.end_s")
        if start >= end:
            raise ContractError("window.start_s must be less than window.end_s")
        if end - start < 0.005:
            raise ContractError("analysis window must span at least 5 ms")

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> "TimeWindow":
        if set(value) != {"id", "start_s", "end_s"}:
            raise ContractError("TimeWindow must contain exactly id/start_s/end_s")
        return cls(
            id=_identifier(value["id"], "window.id"),
            start_s=_finite(value["start_s"], "window.start_s"),
            end_s=_finite(value["end_s"], "window.end_s"),
        )

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "start_s": self.start_s, "end_s": self.end_s}


@dataclass(frozen=True)
class ScientificContract:
    contract_id: str
    question: str
    paradigm: str
    conditions: tuple[str, str]
    contrast_label: str
    estimator: str
    statistical_unit: str
    test: str
    rois: tuple[ROI, ...]
    windows: tuple[TimeWindow, ...]
    alpha: float
    expected_direction: str
    selection_score: str
    minimum_subjects: int
    multiplicity_control: str
    confirmation_policy: str
    falsification_policy: str
    negative_controls: tuple[str, ...]

    def __post_init__(self) -> None:
        _identifier(self.contract_id, "contract_id")
        _identifier(self.paradigm, "paradigm")
        if not isinstance(self.question, str) or len(self.question.strip()) < 10:
            raise ContractError("question must be a substantive non-empty sentence")
        if len(self.conditions) != 2 or any(
            not isinstance(item, str) or not item.strip() for item in self.conditions
        ):
            raise ContractError("conditions must contain exactly two labels")
        if self.conditions[0] == self.conditions[1]:
            raise ContractError("contrast conditions must differ")
        if not isinstance(self.contrast_label, str) or not self.contrast_label.strip():
            raise ContractError("contrast_label is required")
        if self.estimator != "mean_erp_amplitude_uv":
            raise ContractError("v2 reference contract requires mean_erp_amplitude_uv")
        if self.statistical_unit != "participant":
            raise ContractError("group inference must use participant as statistical unit")
        if self.test != "two_sided_one_sample_t":
            raise ContractError("v2 reference contract requires a one-sample group t-test")
        if len(self.rois) < 2 or len({roi.id for roi in self.rois}) != len(self.rois):
            raise ContractError("contract requires at least two uniquely named ROIs")
        if len(self.windows) < 2 or len({window.id for window in self.windows}) != len(self.windows):
            raise ContractError("contract requires at least two uniquely named windows")
        alpha = _finite(self.alpha, "alpha")
        if not 0.0 < alpha < 1.0:
            raise ContractError("alpha must be in (0, 1)")
        if self.expected_direction not in {"positive", "negative", "two_sided"}:
            raise ContractError("expected_direction is invalid")
        if self.selection_score not in {"max_abs_group_t", "directional_group_t"}:
            raise ContractError("selection_score is invalid")
        if self.selection_score == "directional_group_t" and self.expected_direction == "two_sided":
            raise ContractError("directional selection requires a signed expected direction")
        if isinstance(self.minimum_subjects, bool) or self.minimum_subjects < 8:
            raise ContractError("minimum_subjects must be an integer >= 8")
        if self.multiplicity_control != "one_committed_candidate":
            raise ContractError("candidate multiplicity must resolve to one commitment")
        if self.confirmation_policy != "hidden_disjoint_confirmation":
            raise ContractError("confirmation must be hidden and disjoint")
        if self.falsification_policy != "qualify_not_suppress":
            raise ContractError("falsification must qualify rather than hide outcomes")
        if len(set(self.negative_controls)) != len(self.negative_controls):
            raise ContractError("negative_controls contains duplicates")
        if not REQUIRED_NEGATIVE_CONTROLS.issubset(self.negative_controls):
            raise ContractError("required negative controls are absent")

    @classmethod
    def from_mapping(cls, value: Mapping[str, Any]) -> "ScientificContract":
        keys = {
            "contract_id",
            "question",
            "paradigm",
            "conditions",
            "contrast_label",
            "estimator",
            "statistical_unit",
            "test",
            "rois",
            "windows",
            "alpha",
            "expected_direction",
            "selection_score",
            "minimum_subjects",
            "multiplicity_control",
            "confirmation_policy",
            "falsification_policy",
            "negative_controls",
        }
        if set(value) != keys:
            raise ContractError(
                f"ScientificContract key set differs: missing={sorted(keys-set(value))}, "
                f"extra={sorted(set(value)-keys)}"
            )
        conditions = value["conditions"]
        rois = value["rois"]
        windows = value["windows"]
        controls = value["negative_controls"]
        if not isinstance(conditions, list) or len(conditions) != 2:
            raise ContractError("conditions must be a two-item list")
        if not isinstance(rois, list) or not all(isinstance(row, dict) for row in rois):
            raise ContractError("rois must be an object list")
        if not isinstance(windows, list) or not all(isinstance(row, dict) for row in windows):
            raise ContractError("windows must be an object list")
        if not isinstance(controls, list) or not all(isinstance(row, str) for row in controls):
            raise ContractError("negative_controls must be a string list")
        minimum = value["minimum_subjects"]
        if isinstance(minimum, bool) or not isinstance(minimum, int):
            raise ContractError("minimum_subjects must be an integer")
        return cls(
            contract_id=_identifier(value["contract_id"], "contract_id"),
            question=str(value["question"]),
            paradigm=_identifier(value["paradigm"], "paradigm"),
            conditions=(str(conditions[0]), str(conditions[1])),
            contrast_label=str(value["contrast_label"]),
            estimator=str(value["estimator"]),
            statistical_unit=str(value["statistical_unit"]),
            test=str(value["test"]),
            rois=tuple(ROI.from_mapping(row) for row in rois),
            windows=tuple(TimeWindow.from_mapping(row) for row in windows),
            alpha=_finite(value["alpha"], "alpha"),
            expected_direction=str(value["expected_direction"]),
            selection_score=str(value["selection_score"]),
            minimum_subjects=minimum,
            multiplicity_control=str(value["multiplicity_control"]),
            confirmation_policy=str(value["confirmation_policy"]),
            falsification_policy=str(value["falsification_policy"]),
            negative_controls=tuple(controls),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "contract_id": self.contract_id,
            "question": self.question,
            "paradigm": self.paradigm,
            "conditions": list(self.conditions),
            "contrast_label": self.contrast_label,
            "estimator": self.estimator,
            "statistical_unit": self.statistical_unit,
            "test": self.test,
            "rois": [roi.to_dict() for roi in self.rois],
            "windows": [window.to_dict() for window in self.windows],
            "alpha": self.alpha,
            "expected_direction": self.expected_direction,
            "selection_score": self.selection_score,
            "minimum_subjects": self.minimum_subjects,
            "multiplicity_control": self.multiplicity_control,
            "confirmation_policy": self.confirmation_policy,
            "falsification_policy": self.falsification_policy,
            "negative_controls": list(self.negative_controls),
        }

    @property
    def sha256(self) -> str:
        return canonical_sha256(self.to_dict())


def load_contracts(value: Any) -> tuple[ScientificContract, ...]:
    if not isinstance(value, Sequence) or isinstance(value, (str, bytes)):
        raise ContractError("contracts root must be a list")
    contracts = tuple(
        ScientificContract.from_mapping(row)
        for row in value
        if isinstance(row, Mapping)
    )
    if len(contracts) != len(value):
        raise ContractError("every contract entry must be an object")
    if len({contract.contract_id for contract in contracts}) != len(contracts):
        raise ContractError("contract_id values must be unique")
    return contracts
