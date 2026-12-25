"""PCVR Verifier: orchestrates checks, repair, and produces validation certificates.

Key design: workflow_validity_score and effect_evidence_score are tracked independently.
Repairs NEVER optimize toward stronger effects. F7 (scientific null) is reported, not repaired.
"""

from __future__ import annotations

import logging
from typing import Any

from .checks import resolve_inferential_evidence, run_all_checks
from .states import (
    CheckResult,
    CheckSeverity,
    FailureClass,
    InferentialEvidence,
    RepairAction,
    RepairRecord,
    ValidationCertificate,
)

logger = logging.getLogger(__name__)


class PCVRVerifier:
    """Paradigm-Conditioned Verification and Repair engine."""

    def __init__(
        self,
        max_repair_iterations: int = 3,
        confirmation_bias_threshold: float = 0.3,
        use_separation: bool = True,
    ):
        self.max_repair_iterations = max_repair_iterations
        self.confirmation_bias_threshold = confirmation_bias_threshold
        self.use_separation = use_separation

    def verify(
        self,
        workflow_log: list[dict],
        paradigm_priors: dict[str, Any] | None = None,
        conclusion: str | None = None,
        stats_results: dict[str, Any] | None = None,
    ) -> ValidationCertificate:
        """Run all checks and produce a validation certificate.

        Args:
            workflow_log: List of tool calls with arguments and results.
            paradigm_priors: Paradigm-specific expected values (soft priors).
            conclusion: Generated conclusion text to verify.
            stats_results: Statistical test results to check against conclusion.

        Returns:
            ValidationCertificate with validity/effect scores and check details.
        """
        all_checks = run_all_checks(workflow_log, paradigm_priors, conclusion, stats_results)
        _, selected_evidence, _ = resolve_inferential_evidence(
            workflow_log, stats_results
        )

        hard_failures = [c for c in all_checks if not c.passed and c.severity == CheckSeverity.HARD]
        soft_warnings = [c for c in all_checks if not c.passed and c.severity == CheckSeverity.SOFT]

        # Compute validity score (0-1)
        total_checks = len(all_checks)
        passed_checks = len([c for c in all_checks if c.passed])
        validity_score = passed_checks / max(total_checks, 1)

        # Effect evidence score
        effect_score = self._compute_effect_evidence(selected_evidence)

        # When separation is disabled, combine into a single score
        # This lets repairs optimize toward stronger effects (the ablation tests
        # whether this causes confirmation bias)
        if not self.use_separation:
            combined = 0.5 * validity_score + 0.5 * effect_score
            validity_score = combined
            effect_score = combined

        cert = ValidationCertificate(
            workflow_validity_score=validity_score,
            effect_evidence_score=effect_score,
            all_checks=all_checks,
            hard_failures_remaining=len(hard_failures),
            soft_warnings_remaining=len(soft_warnings),
            is_valid=len(hard_failures) == 0,
            conclusion_faithful=self._check_conclusion_faithful(all_checks),
        )

        # Add notes for scientific null (F7)
        if selected_evidence is not None and not selected_evidence.significant:
            cert.notes.append(
                "F7: Expected effect not observed. This is a valid scientific result, "
                "NOT an analysis error. The workflow is valid; the effect is absent."
            )

        return cert

    def propose_repairs(
        self,
        certificate: ValidationCertificate,
    ) -> list[RepairRecord]:
        """Propose repair actions for failed checks.

        CRITICAL: Repairs target workflow validity, NEVER effect size.
        F7 (scientific null) is NEVER repaired.
        """
        repairs = []

        for check in certificate.all_checks:
            if check.passed:
                continue
            if check.failure_class == FailureClass.F7_SCIENTIFIC_NULL:
                # F7: scientific null  -  REPORT, do NOT repair
                continue

            repair = self._suggest_repair(check)
            if repair:
                repairs.append(repair)

        return repairs

    def should_stop_repair(
        self,
        iteration: int,
        previous_validity: float,
        current_validity: float,
        cumulative_effect_change: float,
    ) -> tuple[bool, str]:
        """Check stopping criteria for the repair loop.

        Returns (should_stop, reason).
        """
        # Criterion 1: budget exhausted
        if iteration >= self.max_repair_iterations:
            return True, f"Repair budget exhausted ({self.max_repair_iterations} iterations)"

        # Criterion 2: no improvement
        if current_validity <= previous_validity and iteration > 0:
            return True, "No validity improvement from last repair"

        # Criterion 3: confirmation bias risk (only when separation is enabled)
        if self.use_separation and abs(cumulative_effect_change) > self.confirmation_bias_threshold:
            return True, (
                f"Cumulative effect change ({cumulative_effect_change:.3f}) exceeds "
                f"confirmation bias threshold ({self.confirmation_bias_threshold})"
            )

        return False, ""

    def _compute_effect_evidence(
        self,
        stats_results: InferentialEvidence | dict[str, Any] | None,
    ) -> float:
        """Compute effect evidence score (independent of validity)."""
        if not stats_results:
            return 0.0

        if isinstance(stats_results, InferentialEvidence):
            p_value = stats_results.p_value
            n_sig = stats_results.n_significant_clusters or 0
        elif isinstance(stats_results, dict):
            p_value = stats_results.get("p_value")
            n_sig_value = stats_results.get("n_significant_clusters", 0)
            n_sig = (
                int(n_sig_value)
                if isinstance(n_sig_value, int)
                and not isinstance(n_sig_value, bool)
                and n_sig_value >= 0
                else 0
            )
        else:
            return 0.0
        if p_value is None:
            return min(1.0, n_sig * 0.5)

        if not (
            isinstance(p_value, (int, float))
            and not isinstance(p_value, bool)
            and 0.0 <= float(p_value) <= 1.0
        ):
            return 0.0
        p_value = float(p_value)
        if p_value < 0.001:
            return 1.0
        elif p_value < 0.01:
            return 0.8
        elif p_value < 0.05:
            return 0.6
        elif p_value < 0.1:
            return 0.3
        return 0.0

    def _check_conclusion_faithful(self, all_checks: list[CheckResult]) -> bool:
        """Require every hard execution-grounding and reporting check to pass."""
        conclusion_checks = [
            check
            for check in all_checks
            if check.severity == CheckSeverity.HARD
            and check.failure_class
            in {FailureClass.F4_STATISTICAL, FailureClass.F5_REPORTING}
        ]
        return all(check.passed for check in conclusion_checks)

    def _suggest_repair(self, check: CheckResult) -> RepairRecord | None:
        """Suggest a repair action for a failed check."""
        fc = check.failure_class
        if fc is None:
            return None

        action_map = {
            FailureClass.F1_STRUCTURAL: RepairAction.R1_REORDER,
            FailureClass.F2_METADATA: RepairAction.R3_RELABEL,
            FailureClass.F3_NUMERICAL: RepairAction.R2_REPARAMETERIZE,
            FailureClass.F4_STATISTICAL: RepairAction.R4_SUBSTITUTE,
            FailureClass.F5_REPORTING: RepairAction.R6_DOWNGRADE_CONCLUSION,
            FailureClass.F6_PARADIGM_PRIOR: RepairAction.R2_REPARAMETERIZE,
        }

        action = action_map.get(fc, RepairAction.R7_ESCALATE)
        return RepairRecord(
            iteration=0,
            failure=check,
            action=action,
            description=f"Repair for {check.check_name}: {check.message}",
        )
