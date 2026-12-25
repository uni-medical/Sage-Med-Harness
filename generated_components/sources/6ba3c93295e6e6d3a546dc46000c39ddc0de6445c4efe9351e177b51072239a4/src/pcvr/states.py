"""PCVR typed workflow states.

Each analysis step produces a typed state with diagnostics, enabling verification.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Any


class WorkflowStage(str, Enum):
    """Stages in a cognitive EEG analysis workflow."""
    METADATA = "metadata"
    SIGNAL = "signal"
    PREPROCESSING = "preprocessing"
    EPOCHING = "epoching"
    FEATURE = "feature"
    STATISTICS = "statistics"
    CONCLUSION = "conclusion"


class FailureClass(str, Enum):
    """PCVR failure classes. F7 is NOT repaired  -  only reported."""
    F1_STRUCTURAL = "structural_workflow_failure"
    F2_METADATA = "metadata_failure"
    F3_NUMERICAL = "numerical_failure"
    F4_STATISTICAL = "statistical_failure"
    F5_REPORTING = "reporting_failure"
    F6_PARADIGM_PRIOR = "paradigm_prior_conflict"
    F7_SCIENTIFIC_NULL = "scientific_null"  # NOT repaired


class RepairAction(str, Enum):
    """PCVR repair actions."""
    R1_REORDER = "reorder_steps"
    R2_REPARAMETERIZE = "reparameterize"
    R3_RELABEL = "relabel_metadata"
    R4_SUBSTITUTE = "substitute_method"
    R5_ADD_DIAGNOSTIC = "add_diagnostic"
    R6_DOWNGRADE_CONCLUSION = "downgrade_conclusion"
    R7_ESCALATE = "escalate_to_human"


class CheckSeverity(str, Enum):
    """Check severity: hard checks must pass, soft checks are advisory."""
    HARD = "hard"
    SOFT = "soft"


@dataclass
class CheckResult:
    """Result of a single PCVR check."""
    check_name: str
    passed: bool
    severity: CheckSeverity
    failure_class: FailureClass | None = None
    message: str = ""
    details: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class InferentialEvidence:
    """Schema-normalized evidence returned by one inferential tool.

    Tool-specific result dictionaries are normalized before any reporting or
    scientific-null check can inspect them.  This prevents malformed values
    from leaking past F4 into F5/F7 and gives every result a stable lineage
    identifier even for legacy workflow logs.
    """

    evidence_id: str
    source_step: int | None
    tool: str
    test_family: str
    statistic: float | None
    p_value: float | None
    alpha: float
    significant: bool
    n_significant_clusters: int | None = None
    cluster_p_values: tuple[float, ...] = ()


@dataclass
class WorkflowState:
    """Typed state at a single workflow stage."""
    stage: WorkflowStage
    inputs: dict[str, Any] = field(default_factory=dict)
    outputs: dict[str, Any] = field(default_factory=dict)
    parameters: dict[str, Any] = field(default_factory=dict)
    diagnostics: dict[str, Any] = field(default_factory=dict)
    tool_calls: list[str] = field(default_factory=list)
    check_results: list[CheckResult] = field(default_factory=list)

    @property
    def has_hard_failure(self) -> bool:
        return any(
            not cr.passed and cr.severity == CheckSeverity.HARD
            for cr in self.check_results
        )

    @property
    def has_soft_warning(self) -> bool:
        return any(
            not cr.passed and cr.severity == CheckSeverity.SOFT
            for cr in self.check_results
        )

    @property
    def failures(self) -> list[CheckResult]:
        return [cr for cr in self.check_results if not cr.passed]


@dataclass
class RepairRecord:
    """Record of a single repair action taken by PCVR."""
    iteration: int
    failure: CheckResult
    action: RepairAction
    description: str
    validity_gain: float = 0.0
    effect_change: float = 0.0  # Track for anti-confirmation-bias
    success: bool = False


@dataclass
class ValidationCertificate:
    """Final output of PCVR verification."""
    workflow_validity_score: float  # 0-1: is the procedure correct?
    effect_evidence_score: float    # 0-1: is the expected effect present? (independent)
    all_checks: list[CheckResult] = field(default_factory=list)
    repairs: list[RepairRecord] = field(default_factory=list)
    hard_failures_remaining: int = 0
    soft_warnings_remaining: int = 0
    is_valid: bool = False
    conclusion_faithful: bool = False
    notes: list[str] = field(default_factory=list)
