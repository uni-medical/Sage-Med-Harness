"""PCVR verification checks.

Four classes:
1. Type/dependency checks (hard)  -  workflow structure
2. Numerical consistency checks (hard)  -  math/physics constraints
3. Paradigm plausibility checks (soft)  -  domain priors
4. Conclusion validity checks (hard/soft)  -  result-claim consistency
"""

from __future__ import annotations

import math
import re
from numbers import Integral, Real
from typing import Any

from .states import (
    CheckResult,
    CheckSeverity,
    FailureClass,
    InferentialEvidence,
)


STATISTICAL_TOOLS = frozenset({
    "run_cluster_permutation_test",
    "run_paired_ttest",
    "run_welch_ttest",
    "run_anova",
    "compare_band_power",
})

_STATISTIC_KEYS = {
    "run_anova": "f_statistic",
    "compare_band_power": "t_statistic",
    "run_paired_ttest": "t_statistic",
    "run_welch_ttest": "t_statistic",
}

_TEST_FAMILIES = {
    "run_cluster_permutation_test": "cluster_permutation",
    "run_anova": "anova",
    "compare_band_power": "band_power_ttest",
    "run_paired_ttest": "independent_ttest_legacy_name",
    "run_welch_ttest": "welch_ttest",
}


def _is_probability(value: Any) -> bool:
    """Return True only for a finite, non-boolean numeric probability."""
    return (
        isinstance(value, Real)
        and not isinstance(value, bool)
        and math.isfinite(float(value))
        and 0.0 <= float(value) <= 1.0
    )


def _is_finite_number(value: Any) -> bool:
    """Return True only for a finite, non-boolean real number."""
    return (
        isinstance(value, Real)
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _valid_alpha(result: dict[str, Any]) -> float | None:
    """Return the declared alpha, or the scalar tools' fixed default."""
    alpha = result.get("alpha", 0.05)
    if (
        not _is_probability(alpha)
        or float(alpha) <= 0.0
        or float(alpha) >= 1.0
    ):
        return None
    return float(alpha)


def _record_succeeded(record: dict[str, Any]) -> bool:
    """Reject explicit execution failures while accepting legacy no-status logs."""
    if "error" in record:
        error = record.get("error")
        if error is not None and error is not False and error != "":
            return False
    if "status" not in record:
        return True
    status = record.get("status")
    return (
        isinstance(status, str)
        and status.strip().lower() in {"success", "ok", "completed"}
    )


def _inferential_evidence_id(
    step: dict[str, Any],
    result: dict[str, Any],
    step_index: int,
) -> str:
    """Preserve a supplied evidence identifier or create a stable log-local one."""
    for container in (step, result):
        for key in ("evidence_id", "runtime_evidence_id"):
            value = container.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return f"workflow:{step_index}:{step.get('tool', 'unknown')}"


def normalize_statistical_step(
    step: dict[str, Any],
    step_index: int,
) -> tuple[InferentialEvidence | None, str | None]:
    """Normalize one registered statistical step or return a schema error.

    No caller should inspect a tool-specific statistical result before this
    function succeeds.  In particular, strings, booleans, non-finite values,
    out-of-range probabilities, and internally inconsistent significance
    fields are rejected here.
    """
    tool = step.get("tool")
    if tool not in STATISTICAL_TOOLS:
        return None, None
    if not _record_succeeded(step):
        return None, "the workflow record reports an execution failure"

    result = step.get("result")
    if not isinstance(result, dict):
        return None, "the tool did not return a result object"
    if not _record_succeeded(result):
        return None, "the returned result reports an execution failure"

    alpha = _valid_alpha(result)
    if alpha is None:
        return None, "alpha must be a finite number strictly between 0 and 1"

    significant = result.get("significant")
    if not isinstance(significant, bool):
        return None, "significant must be a boolean"

    source_value = step.get("step")
    source_step = (
        int(source_value)
        if isinstance(source_value, Integral) and not isinstance(source_value, bool)
        else step_index
    )
    evidence_id = _inferential_evidence_id(step, result, step_index)

    if tool == "run_cluster_permutation_test":
        count = result.get("n_significant_clusters")
        clusters = result.get("significant_clusters")
        if (
            not isinstance(count, Integral)
            or isinstance(count, bool)
            or count < 0
        ):
            return None, "n_significant_clusters must be a non-negative integer"
        if not isinstance(clusters, list) or len(clusters) != int(count):
            return None, "cluster count and significant_clusters must agree"
        if significant != (int(count) > 0):
            return None, "cluster count and significant flag must agree"

        cluster_p_values: list[float] = []
        for cluster in clusters:
            if not isinstance(cluster, dict) or not _is_probability(
                cluster.get("p_value")
            ):
                return None, "each significant cluster must contain a valid p-value"
            cluster_p = float(cluster["p_value"])
            if cluster_p > alpha:
                return None, "a listed significant cluster exceeds alpha"
            cluster_p_values.append(cluster_p)

        return InferentialEvidence(
            evidence_id=evidence_id,
            source_step=source_step,
            tool=tool,
            test_family=_TEST_FAMILIES[tool],
            statistic=None,
            p_value=min(cluster_p_values) if cluster_p_values else None,
            alpha=alpha,
            significant=significant,
            n_significant_clusters=int(count),
            cluster_p_values=tuple(cluster_p_values),
        ), None

    statistic_key = _STATISTIC_KEYS[tool]
    statistic = result.get(statistic_key)
    p_value = result.get("p_value")
    if not _is_finite_number(statistic):
        return None, f"{statistic_key} must be a finite numeric value"
    if tool == "run_anova" and float(statistic) < 0.0:
        return None, "f_statistic must be non-negative"
    if not _is_probability(p_value):
        return None, "p_value must be a finite numeric value in [0, 1]"
    if significant != (float(p_value) < alpha):
        return None, "significant must equal (p_value < alpha)"

    return InferentialEvidence(
        evidence_id=evidence_id,
        source_step=source_step,
        tool=tool,
        test_family=_TEST_FAMILIES[tool],
        statistic=float(statistic),
        p_value=float(p_value),
        alpha=alpha,
        significant=significant,
    ), None


def _invalid_evidence_check(
    tool: str,
    step_index: int | None,
    reason: str,
    *,
    check_name: str = "invalid_statistical_evidence",
) -> CheckResult:
    return CheckResult(
        check_name=check_name,
        passed=False,
        severity=CheckSeverity.HARD,
        failure_class=FailureClass.F4_STATISTICAL,
        message=f"{tool} did not return schema-valid inferential evidence: {reason}",
        details={"tool": tool, "step_idx": step_index, "reason": reason},
    )


def collect_inferential_evidence(
    workflow_log: list[dict],
) -> tuple[list[InferentialEvidence], list[CheckResult]]:
    """Collect all valid inferential evidence and fail-closed schema checks."""
    evidence: list[InferentialEvidence] = []
    failures: list[CheckResult] = []
    for index, step in enumerate(workflow_log):
        if not isinstance(step, dict) or step.get("tool") not in STATISTICAL_TOOLS:
            continue
        normalized, error = normalize_statistical_step(step, index)
        if normalized is not None:
            evidence.append(normalized)
        elif error is not None:
            failures.append(
                _invalid_evidence_check(str(step.get("tool")), index, error)
            )
    return evidence, failures


def _normalize_explicit_stats_results(
    stats_results: dict[str, Any],
) -> tuple[InferentialEvidence | None, str | None]:
    """Normalize the legacy ``stats_results`` compatibility argument.

    Rich tool returns use the same strict schemas as workflow evidence.  A
    minimal ``p_value``/``significant`` pair is accepted only for backwards
    compatibility with direct verifier callers; it cannot satisfy F4 because
    execution grounding is derived exclusively from the workflow log.
    """
    if not isinstance(stats_results, dict):
        return None, "stats_results must be an object"

    if (
        "n_significant_clusters" in stats_results
        or "significant_clusters" in stats_results
    ):
        inferred_tool = "run_cluster_permutation_test"
    elif "f_statistic" in stats_results:
        inferred_tool = "run_anova"
    elif "t_statistic" in stats_results:
        inferred_tool = "run_welch_ttest"
    else:
        p_value = stats_results.get("p_value")
        significant = stats_results.get("significant")
        alpha = _valid_alpha(stats_results)
        if not _is_probability(p_value):
            return None, "p_value must be a finite numeric value in [0, 1]"
        if alpha is None:
            return None, "alpha must be a finite number strictly between 0 and 1"
        if not isinstance(significant, bool):
            return None, "significant must be a boolean"
        if significant != (float(p_value) < alpha):
            return None, "significant must equal (p_value < alpha)"
        evidence_id = stats_results.get("evidence_id", "legacy:stats_results")
        if not isinstance(evidence_id, str) or not evidence_id:
            evidence_id = "legacy:stats_results"
        return InferentialEvidence(
            evidence_id=evidence_id,
            source_step=None,
            tool="legacy_stats_results",
            test_family="legacy_external",
            statistic=None,
            p_value=float(p_value),
            alpha=alpha,
            significant=significant,
        ), None

    step = {
        "tool": inferred_tool,
        "result": stats_results,
        "evidence_id": stats_results.get("evidence_id", "legacy:stats_results"),
    }
    return normalize_statistical_step(step, -1)


def _evidence_matches(
    left: InferentialEvidence,
    right: InferentialEvidence,
) -> bool:
    """Match an explicit compatibility result to its workflow evidence."""
    if (
        left.significant != right.significant
        or left.p_value != right.p_value
        or left.n_significant_clusters != right.n_significant_clusters
    ):
        return False
    if left.statistic is not None and left.statistic != right.statistic:
        return False
    return True


def resolve_inferential_evidence(
    workflow_log: list[dict],
    stats_results: dict[str, Any] | None = None,
) -> tuple[list[InferentialEvidence], InferentialEvidence | None, list[CheckResult]]:
    """Resolve valid evidence and the result to which a conclusion is bound.

    The latest valid workflow result is the legacy default.  When callers
    provide ``stats_results``, it must be schema-valid and, if workflow
    evidence exists, match one of those recorded returns.  An invalid or
    unbound compatibility value is never forwarded to F5/F7.
    """
    evidence, failures = collect_inferential_evidence(workflow_log)
    selected = evidence[-1] if evidence else None
    if stats_results is None:
        return evidence, selected, failures

    explicit, error = _normalize_explicit_stats_results(stats_results)
    if explicit is None:
        failures.append(
            _invalid_evidence_check(
                "stats_results",
                None,
                error or "unknown schema error",
                check_name="invalid_explicit_statistical_evidence",
            )
        )
        return evidence, None, failures

    if not evidence:
        failures.append(CheckResult(
            check_name="unbound_statistical_evidence",
            passed=False,
            severity=CheckSeverity.HARD,
            failure_class=FailureClass.F4_STATISTICAL,
            message=(
                "stats_results has no matching schema-valid statistical "
                "return in the workflow log"
            ),
            details={"evidence_id": explicit.evidence_id},
        ))
        return evidence, None, failures

    matching = next(
        (candidate for candidate in reversed(evidence)
         if _evidence_matches(explicit, candidate)),
        None,
    )
    if matching is None:
        failures.append(CheckResult(
            check_name="unbound_statistical_evidence",
            passed=False,
            severity=CheckSeverity.HARD,
            failure_class=FailureClass.F4_STATISTICAL,
            message=(
                "stats_results does not match any schema-valid statistical "
                "return in the workflow log"
            ),
            details={"evidence_id": explicit.evidence_id},
        ))
        return evidence, None, failures
    selected = matching
    return evidence, selected, failures


def check_dependency_order(workflow_log: list[dict]) -> list[CheckResult]:
    """Check that tools are called in a valid dependency order (F1)."""
    results = []
    tool_names = [step["tool"] for step in workflow_log]

    # Cannot compute ERP before epoching
    if "compute_erp" in tool_names:
        erp_idx = tool_names.index("compute_erp")
        if "create_epochs" not in tool_names[:erp_idx]:
            results.append(CheckResult(
                check_name="erp_requires_epochs",
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=FailureClass.F1_STRUCTURAL,
                message="compute_erp called before create_epochs",
            ))

    # Cannot run stats before ERP
    for st in STATISTICAL_TOOLS:
        if st in tool_names:
            st_idx = tool_names.index(st)
            if "create_epochs" not in tool_names[:st_idx]:
                results.append(CheckResult(
                    check_name="stats_requires_epochs",
                    passed=False,
                    severity=CheckSeverity.HARD,
                    failure_class=FailureClass.F1_STRUCTURAL,
                    message=f"{st} called before create_epochs",
                ))

    # Cannot epoch before loading
    if "create_epochs" in tool_names:
        ep_idx = tool_names.index("create_epochs")
        if "load_raw_bids" not in tool_names[:ep_idx]:
            results.append(CheckResult(
                check_name="epochs_requires_load",
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=FailureClass.F1_STRUCTURAL,
                message="create_epochs called before load_raw_bids",
            ))

    # Check for duplicate filtering
    filter_count = tool_names.count("filter_raw")
    if filter_count > 1:
        results.append(CheckResult(
            check_name="no_double_filter",
            passed=False,
            severity=CheckSeverity.HARD,
            failure_class=FailureClass.F1_STRUCTURAL,
            message=f"filter_raw called {filter_count} times (double filtering)",
        ))

    if not results:
        results.append(CheckResult(
            check_name="dependency_order",
            passed=True,
            severity=CheckSeverity.HARD,
            message="All dependency checks passed",
        ))

    return results


def check_numerical_consistency(workflow_log: list[dict]) -> list[CheckResult]:
    """Check numerical constraints: Nyquist, epoch bounds, etc. (F3)."""
    results = []

    for step in workflow_log:
        args = step.get("arguments", {})
        result = step.get("result", {})
        step_error = step.get("error")  # Tool-level error (execution failed)

        if step["tool"] == "filter_raw":
            # Check Nyquist  -  error can be in step["error"] OR result["error"]
            has_error = step_error or ("error" in (result or {}))
            error_msg = step_error or (result or {}).get("error", "")
            if has_error:
                results.append(CheckResult(
                    check_name="nyquist_compliance",
                    passed=False,
                    severity=CheckSeverity.HARD,
                    failure_class=FailureClass.F3_NUMERICAL,
                    message=f"filter_raw failed: {error_msg}",
                ))
            # Also check from arguments: if h_freq is unreasonably high
            h_freq = args.get("h_freq", 0)
            if h_freq > 500:  # Clearly above any reasonable Nyquist
                results.append(CheckResult(
                    check_name="nyquist_compliance",
                    passed=False,
                    severity=CheckSeverity.HARD,
                    failure_class=FailureClass.F3_NUMERICAL,
                    message=f"h_freq={h_freq}Hz is unreasonably high (likely above Nyquist)",
                ))

        # General: any tool that returned an error indicates a problem
        if step_error and step["tool"] not in ("load_raw_bids",):
            # Classify the error
            error_lower = str(step_error).lower()
            if "event" in error_lower or "key" in error_lower or "condition" in error_lower:
                fc = FailureClass.F2_METADATA
                check_name = "nonzero_trial_count"
            else:
                fc = FailureClass.F3_NUMERICAL
                check_name = "tool_execution_error"
            results.append(CheckResult(
                check_name=check_name,
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=fc,
                message=f"{step['tool']} failed: {step_error}",
            ))

        if step["tool"] == "create_epochs":
            # Baseline must be an ordered sub-interval of the epoch.  ``None``
            # uses MNE's conventional epoch boundary for that endpoint.
            baseline = args.get("baseline", [])
            epoch_tmin = args.get("tmin", 0)
            epoch_tmax = args.get("tmax", 1)
            if baseline and isinstance(baseline, (list, tuple)) and len(baseline) == 2:
                baseline_start = (
                    epoch_tmin if baseline[0] is None else baseline[0]
                )
                baseline_end = (
                    epoch_tmax if baseline[1] is None else baseline[1]
                )
                bounds = (
                    epoch_tmin,
                    baseline_start,
                    baseline_end,
                    epoch_tmax,
                )
                if not all(_is_finite_number(value) for value in bounds):
                    results.append(CheckResult(
                        check_name="baseline_epoch_bounds",
                        passed=False,
                        severity=CheckSeverity.HARD,
                        failure_class=FailureClass.F3_NUMERICAL,
                        message=(
                            "Epoch and baseline bounds must be finite numeric values"
                        ),
                    ))
                elif not (
                    float(epoch_tmin)
                    <= float(baseline_start)
                    <= float(baseline_end)
                    <= float(epoch_tmax)
                ):
                    results.append(CheckResult(
                        check_name="baseline_epoch_bounds",
                        passed=False,
                        severity=CheckSeverity.HARD,
                        failure_class=FailureClass.F3_NUMERICAL,
                        message=(
                            "Baseline must satisfy epoch_tmin <= baseline_start "
                            "<= baseline_end <= epoch_tmax"
                        ),
                        details={
                            "epoch_tmin": epoch_tmin,
                            "baseline_start": baseline_start,
                            "baseline_end": baseline_end,
                            "epoch_tmax": epoch_tmax,
                        },
                    ))
                elif float(baseline_end) > 0.05:
                    results.append(CheckResult(
                        check_name="baseline_post_stimulus_overlap",
                        passed=False,
                        severity=CheckSeverity.HARD,
                        failure_class=FailureClass.F3_NUMERICAL,
                        message=(
                            f"Baseline end ({baseline_end}s) extends well into "
                            "the post-stimulus period"
                        ),
                    ))

            # Check condition counts
            if result and "condition_counts" in result:
                for cond, count in result["condition_counts"].items():
                    if count == 0:
                        results.append(CheckResult(
                            check_name="nonzero_trial_count",
                            passed=False,
                            severity=CheckSeverity.HARD,
                            failure_class=FailureClass.F2_METADATA,
                            message=f"Condition '{cond}' has 0 trials  -  likely wrong event mapping",
                        ))
                    elif count < 10:
                        results.append(CheckResult(
                            check_name="sufficient_trial_count",
                            passed=False,
                            severity=CheckSeverity.SOFT,
                            failure_class=FailureClass.F3_NUMERICAL,
                            message=f"Condition '{cond}' has only {count} trials  -  results may be unreliable",
                        ))

            # Check rejection rate
            if result and "n_dropped" in result:
                drop_pct = result["n_dropped"]
                if drop_pct > 50:
                    results.append(CheckResult(
                        check_name="acceptable_rejection_rate",
                        passed=False,
                        severity=CheckSeverity.SOFT,
                        failure_class=FailureClass.F3_NUMERICAL,
                        message=f"Epoch rejection rate is {drop_pct:.1f}%  -  very high, results may be unreliable",
                        details={"rejection_rate": drop_pct},
                    ))

    if not results:
        results.append(CheckResult(
            check_name="numerical_consistency",
            passed=True,
            severity=CheckSeverity.HARD,
            message="All numerical checks passed",
        ))

    return results


def check_paradigm_plausibility(
    workflow_log: list[dict],
    paradigm_priors: dict[str, Any] | None = None,
) -> list[CheckResult]:
    """Check analysis choices against paradigm priors (F6). Soft checks only."""
    results = []
    if not paradigm_priors:
        return results

    expected = paradigm_priors

    for step in workflow_log:
        args = step.get("arguments", {})

        if step["tool"] == "get_erp_peak":
            # Check time window against expected
            tmin = args.get("tmin", 0)
            tmax = args.get("tmax", 1)
            exp_window = expected.get("time_window", {})
            if exp_window:
                exp_tmin = exp_window.get("min", 0)
                exp_tmax = exp_window.get("max", 1)
                # Flag if search window doesn't overlap expected
                if tmax < exp_tmin or tmin > exp_tmax:
                    results.append(CheckResult(
                        check_name="time_window_plausibility",
                        passed=False,
                        severity=CheckSeverity.SOFT,
                        failure_class=FailureClass.F6_PARADIGM_PRIOR,
                        message=(
                            f"Search window [{tmin}, {tmax}]s doesn't overlap expected "
                            f"[{exp_tmin}, {exp_tmax}]s for this paradigm"
                        ),
                        details={"used": [tmin, tmax], "expected": [exp_tmin, exp_tmax]},
                    ))

            # Check channels against expected
            channels = args.get("channels", [])
            exp_channels = expected.get("channels", [])
            if channels and exp_channels:
                overlap = set(channels) & set(exp_channels)
                if not overlap:
                    results.append(CheckResult(
                        check_name="channel_plausibility",
                        passed=False,
                        severity=CheckSeverity.SOFT,
                        failure_class=FailureClass.F6_PARADIGM_PRIOR,
                        message=(
                            f"Selected channels {channels} have no overlap with "
                            f"expected channels {exp_channels} for this paradigm"
                        ),
                    ))

        if step["tool"] == "create_epochs":
            # Check epoch window against expected
            tmin_ep = args.get("tmin", -0.2)
            tmax_ep = args.get("tmax", 0.8)
            exp_tmax = expected.get("time_window", {}).get("max", 1.0)
            if tmax_ep < exp_tmax:
                results.append(CheckResult(
                    check_name="epoch_covers_component",
                    passed=False,
                    severity=CheckSeverity.SOFT,
                    failure_class=FailureClass.F6_PARADIGM_PRIOR,
                    message=(
                        f"Epoch ends at {tmax_ep}s but expected component may extend to {exp_tmax}s"
                    ),
                ))

    return results


_P_VALUE_RESULT = re.compile(
    r"\bp(?:\s*[- ]?\s*value)?\s*"
    r"(?P<operator><=|>=|≤|≥|=|<|>|was|is|of|:)\s*"
    r"(?P<value>[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?"
    r"|nan|inf(?:inity)?))\b",
    flags=re.IGNORECASE,
)
_SIGNIFICANT_RESULT = re.compile(
    r"\b(?:statistically\s+)?significant(?:ly|ce)?\b"
    r"|\breach(?:ed|es)?\s+(?:statistical\s+)?significance\b"
    r"|\b(?:the\s+)?null\s+hypothesis\s+(?:was|is)\s+rejected\b"
    r"|\breject(?:ed|s)?\s+(?:the\s+)?null\s+hypothesis\b",
    flags=re.IGNORECASE,
)
_NULL_RESULT = re.compile(
    r"\b(?:non[- ]?|not |no )"
    r"(?:(?:statistically|conventionally|nominally|formally|clearly)\s+)?significant\b"
    r"|\b(?:there\s+(?:was|is)\s+)?not\s+(?:a\s+)?"
    r"(?:statistically\s+)?significant(?:\s+(?:effect|difference|association|result))?\b"
    r"|\b(?:there\s+)?(?:wasn't|weren't|isn't|aren't)\s+(?:a\s+)?"
    r"(?:statistically\s+)?significant"
    r"(?:\s+(?:effect|difference|association|result))?\b"
    r"|\b(?:did not|does not|failed to|fails to)\s+(?:reach|achieve)\s+"
    r"(?:statistical\s+)?significance\b"
    r"|\b(?:did not|does not|do not|didn't|doesn't|don't|cannot|can't|"
    r"could not|couldn't|failed to|fails to)\s+"
    r"(?:find|show|demonstrate|establish|detect|observe|yield|report|"
    r"reveal|indicate|produce|identify|support)\s+"
    r"(?:(?:a|any)\s+)?"
    r"(?:statistically\s+)?significant"
    r"(?:\s+(?:effect|difference|association|result))?\b"
    r"|\b(?:did not|does not|do not|didn't|doesn't|don't|cannot|can't|"
    r"could not|couldn't|failed to|fails to)\s+"
    r"(?:find|show|demonstrate|establish|detect|observe|yield|report|"
    r"reveal|indicate|produce|identify|support)\s+"
    r"(?:a\s+)?"
    r"(?:result|effect|difference|association)\s+that\s+"
    r"(?:was|is|were|are)\s+(?:statistically\s+)?significant\b"
    r"|\b(?:(?:was|is|were|are)\s+not|"
    r"(?:wasn't|weren't|isn't|aren't))\s+significantly\s+different\b"
    r"|\b(?:did not|does not|do not|didn't|doesn't|don't|"
    r"failed to|fails to)\s+differ\s+significantly\b"
    r"|\bwithout\s+(?:(?:a|any)\s+)?(?:statistically\s+)?"
    r"significant(?:\s+(?:effect|difference|association|result))?\b"
    r"|\b(?:insufficient|inadequate|not\s+enough)\s+evidence\b"
    r"[^.!?]{0,120}\b(?:statistically\s+)?significant\b"
    r"|\b(?:fail(?:ed|s)?\s+to\s+reject|"
    r"(?:did not|does not|do not|didn't|doesn't|don't|cannot|can't|"
    r"could not|couldn't)\s+reject)\s+"
    r"(?:the\s+)?null\s+hypothesis\b"
    r"|\b(?:the\s+)?null\s+hypothesis\s+(?:was|is)\s+not\s+rejected\b"
    r"|\b(?:the\s+)?null\s+hypothesis\s+"
    r"(?:cannot|can't|could not|couldn't)\s+be\s+rejected\b"
    r"|\bno\s+longer\s+(?:statistically\s+)?significant\b"
    r"|\bno\s+evidence\s+(?:of|for)\s+(?:a\s+)?(?:statistically\s+)?"
    r"significant(?:\s+(?:effect|difference|association|result))?\b"
    r"|\b(?:(?:there\s+(?:was|is)|(?:we|the\s+analysis)\s+"
    r"(?:found|finds?|reported|reports|showed|shows))\s+)?"
    r"no\s+evidence(?:\s+to\s+suggest)?\s+that\s+(?:the\s+)?"
    r"(?:effect|difference|association|result|interaction|cluster)\s+"
    r"(?:was|is)\s+(?:statistically\s+)?significant\b"
    r"|\b(?:statistically\s+)?insignificant\b"
    r"|\b(?:no|null)\s+(?:effect|difference|association)\b"
    r"|\bn\.?\s*s\.?\b|\binconclusive\b",
    flags=re.IGNORECASE,
)
_NON_RESULT_CONTEXT = re.compile(
    r"\b(?:if|when)\s+p(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:)\s*"
    r"[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|nan|inf(?:inity)?)\b"
    r"|\bif\b(?!\s+anything\b)[^,;.!?]{0,160}"
    r"\b(?:statistically\s+)?significant\b"
    r"|\b(?:a|an|the)?\s*(?:statistically\s+)?significant\s+"
    r"(?:effect|difference|association|result|interaction|cluster|contrast)\s+"
    r"(?:would|could|might|may)\s+"
    r"(?:support|confirm|imply|indicate|establish|be\s+consistent\s+with)\b"
    r"|\b(?:prespecified\s+)?(?:significance\s+)?(?:threshold|criterion)\b"
    r"\s*(?:(?:was|is|=|at|of|set\s+(?:to|at)|"
    r"(?:was|is)\s+set\s+(?:to|at))\s*)?"
    r"p(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:)\s*"
    r"[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|nan|inf(?:inity)?)\b"
    r"|\bp(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:)\s*"
    r"[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|nan|inf(?:inity)?)"
    r"\s+(?:as|for)\s+(?:the\s+)?(?:significance\s+)?(?:threshold|criterion)\b"
    r"|\b(?:alpha|type[- ]i error)\s+(?:was|is|=)\s*"
    r"(?:set\s+(?:to|at)\s+)?"
    r"p(?:\s*[- ]?\s*value)?\s*(?:<=|>=|≤|≥|=|<|>|was|is|of|:)\s*"
    r"[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|nan|inf(?:inity)?)\b"
    r"|\b(?:plan(?:ned)?|intend(?:ed)?|aim(?:ed)?|will|would)\s+(?:to\s+)?"
    r"(?:test|assess|evaluate|determine|examine)\b"
    r"|\b(?:will|would|shall)\s+(?:report|claim|conclude|interpret)\b"
    r"|\b(?:test|assess|evaluate|determine|examine)\s+whether\b"
    r"|\b(?:hypothesi[sz](?:e|ed)|(?<!null )hypothesis|"
    r"predict(?:ed|s|ing|ion)?|"
    r"expect(?:ed|s|ing|ation)?|anticipat(?:e|ed|es|ing|ion))\b"
    r"|\b(?:significance\s+)?(?:threshold|criterion)\b"
    r"|\b(?:alpha|type[- ]i error)\s+(?:was|is|=)\b"
    r"|\b(?:considered|defined|treated)\s+as\s+significant\b",
    flags=re.IGNORECASE,
)
_CLAIM_DISCLAIMER = re.compile(
    r"\b(?:cannot|can't)\s+(?:claim|infer|conclude|interpret)\b"
    r"|\b(?:don't|doesn't|didn't|couldn't|shouldn't)\s+"
    r"(?:claim|infer|conclude|interpret)\b"
    r"|\b(?:do|does|did|can|could|should)\s+not\s+"
    r"(?:claim|infer|conclude|interpret)\b"
    r"|\bshould\s+not\s+be\s+interpreted\b",
    flags=re.IGNORECASE,
)
_RESULT_SEGMENT_BOUNDARY = re.compile(r"[\n\r]+")
_HYPOTHESIS_CONTEXT = re.compile(
    r"\b(?:hypothesi[sz]|hypothesis|predict|expect|anticipat)",
    flags=re.IGNORECASE,
)
_PLAN_CONTEXT = re.compile(
    r"\b(?:plan(?:ned)?|intend(?:ed)?|aim(?:ed)?|"
    r"(?:test|assess|evaluate|determine|examine)\s+whether)\b",
    flags=re.IGNORECASE,
)
_CONDITIONAL_THRESHOLD_CONTEXT = re.compile(
    r"\b(?:if|when)\s+p(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:)\s*"
    r"[+-]?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|nan|inf(?:inity)?)\b",
    flags=re.IGNORECASE,
)
_OBSERVED_DISCOURSE_CONTEXT = re.compile(
    r"(?:\bas\s+(?:(?:we|the\s+model)\s+)?"
    r"(?:expected|predicted|anticipated)|"
    r"\bcontrary\s+to\s+"
    r"(?:(?:the|our|my|their|his|her|its)\s+)?"
    r"(?:hypothesis|prediction|expectation)|"
    r"\b(?:the|an?|this|that|our|my|their|his|her|its)\s+"
    r"(?:(?:a\s+priori|prior|preregistered|prespecified)\s+)?"
    r"(?:expected|predicted|hypothesized))\s*$",
    flags=re.IGNORECASE,
)
_RESULT_ASSERTION_CUE = re.compile(
    r"\b(?:statistically\s+)?significant\s+"
    r"(?:effect|difference|association|result|interaction|cluster|contrast)\s+"
    r"(?:was|is|were|are)\s+"
    r"(?:found|observed|detected|obtained|reported|confirmed)\b"
    r"|\b(?:found|observed|detected|obtained|returned|showed|yielded|"
    r"revealed|reported|indicated|concluded|determined|established|"
    r"demonstrated|proved|confirmed)\b"
    r"|\b(?:although|(?:even\s+)?though|however|yet|but|whereas|while|"
    r"despite|nevertheless|nonetheless|after\s+which)\b"
    r"(?=[^:.]{0,160}\b(?:the\s+)?(?:observed\s+)?"
    r"(?:effect|difference|association|result|analysis|interaction|cluster|contrast)\s+"
    r"(?:was|is|were|are|being)\s+(?:statistically\s+)?significant\b)"
    r"|\b(?:and|then|ultimately|subsequently)\b"
    r"(?=[^:.]{0,80}\b(?:the\s+)?(?:observed\s+)?"
    r"(?:effect|difference|association|result|analysis|interaction|cluster|contrast)\s+"
    r"(?:was|is|were|are|being)\s+(?:statistically\s+)?significant\b)"
    r"|\b(?:the\s+)?(?:observed\s+)?"
    r"(?:effect|difference|association|result|analysis|interaction|cluster|contrast)\s+"
    r"(?:(?:was|is|were|are|being)\s+"
    r"(?:(?:not|no\s+longer)\s+(?:statistically\s+)?significant|"
    r"(?:statistically\s+)?insignificant|"
    r"(?:statistically\s+)?significant)|"
    r"(?:did not|does not|failed to|fails to)\s+"
    r"(?:reach|achieve)\s+(?:statistical\s+)?significance)\b"
    r"|(?:[,;:\u2013\u2014]|\s-\s)\s*"
    r"(?=(?:the\s+)?(?:observed\s+)?"
    r"(?:effect|difference|association|result|analysis|interaction|cluster|contrast)\s+"
    r"(?:was|is|were|are)\b)"
    r"|(?:[,;:\u2013\u2014]|\s-\s)\s*"
    r"(?=(?:was|is|were|are)\s+"
    r"(?:(?:not|no\s+longer)\s+(?:statistically\s+)?significant|"
    r"(?:statistically\s+)?insignificant|"
    r"(?:statistically\s+)?significant)\b)"
    r"|\bp(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:)",
    flags=re.IGNORECASE,
)
_BARE_COMPLEMENT_RESUME = re.compile(
    r"[.;]\s*"
    r"|,\s*(?=(?:but|however|yet|nevertheless|nonetheless)\b)"
    r"|,\s*(?=(?:the\s+)?observed\s+"
    r"(?:effect|difference|association|result|analysis|interaction|cluster|contrast)\b)"
    r"|,\s*(?=p(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:))"
    r"|,\s*(?=(?:and|while|whereas|although)\s+"
    r"(?:(?:the\s+)?observed\s+)?p(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:))"
    r"|\b(?:but|however|yet|nevertheless|nonetheless)\b"
    r"|\b(?:and|while|whereas|although)\b"
    r"(?=\s+(?:(?:the\s+)?observed\s+)?"
    r"p(?:\s*[- ]?\s*value)?\s*"
    r"(?:<=|>=|≤|≥|=|<|>|was|is|of|:))"
    r"|\band\s+(?=(?:(?:ultimately|subsequently)\s+)?"
    r"(?:found|observed|detected|obtained|returned|showed|yielded|"
    r"revealed|reported|indicated|concluded|determined|established|"
    r"demonstrated|proved|confirmed)\b)",
    flags=re.IGNORECASE,
)


def _result_candidate_spans(segment: str) -> tuple[str, ...]:
    """Return result-bearing spans without discarding mixed-context prose.

    A sentence can state a plan, threshold, hypothesis, or disclaimer and then
    report an observed result.  Skipping the whole sentence would let the
    result evade F4/F5.  Conversely, parsing the excluded context itself would
    mistake plans for observations.  This helper keeps text before an excluded
    context and, after each excluded context, resumes only at an explicit
    result cue such as ``found``, ``obtained``, a contrastive transition, or a
    numeric p-value report.
    """
    excluded = sorted(
        (
            (match.start(), match.end())
            for pattern in (_NON_RESULT_CONTEXT, _CLAIM_DISCLAIMER)
            for match in pattern.finditer(segment)
        ),
        key=lambda span: (span[0], span[1]),
    )
    if not excluded:
        return (segment,)

    merged: list[list[int]] = []
    for start, end in excluded:
        if merged and start <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])

    candidates: list[str] = []
    prefix = segment[:merged[0][0]]
    if prefix.strip():
        candidates.append(prefix)

    for index, (start, end) in enumerate(merged):
        stop = merged[index + 1][0] if index + 1 < len(merged) else len(segment)
        gap = segment[end:stop]
        cue = _RESULT_ASSERTION_CUE.search(gap)
        context_window = segment[max(0, start - 40):end]
        cue_text = cue.group(0).strip().lower() if cue is not None else ""
        direct_subject_resume = bool(re.match(
            r"(?:the\s+)?(?:observed\s+)?"
            r"(?:effect|difference|association|result|analysis|"
            r"interaction|cluster|contrast)\b",
            cue_text,
        ))
        observed_subject_resume = bool(re.match(
            r"(?:the\s+)?observed\s+"
            r"(?:effect|difference|association|result|analysis|"
            r"interaction|cluster|contrast)\b",
            cue_text,
        ))
        punctuation_resume = cue_text.startswith(
            (":", ",", ";", "-", "\u2013", "\u2014")
        )
        hypothesis_bare_complement = (
            bool(_HYPOTHESIS_CONTEXT.search(segment[start:end]))
            and not _OBSERVED_DISCOURSE_CONTEXT.search(context_window)
            and (direct_subject_resume or punctuation_resume)
        )
        plan_prefix = gap[:cue.start()] if cue is not None else ""
        plan_bare_complement = (
            bool(_PLAN_CONTEXT.search(segment[start:end]))
            and (
                segment[start:end].strip().lower().endswith("whether")
                or bool(re.search(r"\bwhether\s*$", plan_prefix, re.IGNORECASE))
            )
            and (direct_subject_resume or punctuation_resume)
        )
        conditional_tail = gap[cue.end():] if cue is not None else ""
        conditional_definition_subject = (
            (direct_subject_resume and not observed_subject_resume)
            or bool(re.match(
                r"\s*(?:the\s+)?(?!observed\s+)"
                r"(?:effect|difference|association|result|analysis|"
                r"interaction|cluster|contrast)\s+"
                r"(?:was|is|were|are|being)\s+"
                r"(?:(?:(?:considered|defined)\s+|treated\s+as\s+))?"
                r"(?:statistically\s+)?significant\b",
                conditional_tail,
                re.IGNORECASE,
            ))
        )
        conditional_threshold_bare_complement = (
            bool(_CONDITIONAL_THRESHOLD_CONTEXT.search(segment[start:end]))
            and conditional_definition_subject
            and not observed_subject_resume
            and bool(re.fullmatch(
                r"\s*(?:[,;]\s*)?(?:then\s+)?",
                plan_prefix,
                re.IGNORECASE,
            ))
            and (
                direct_subject_resume
                or punctuation_resume
                or cue_text == "then"
            )
        )
        disclaimer_bare_complement = (
            bool(_CLAIM_DISCLAIMER.search(segment[start:end]))
            and (
                direct_subject_resume
                or cue_text.startswith(":")
            )
        )
        if (
            cue is not None
            and (
                hypothesis_bare_complement
                or plan_bare_complement
                or conditional_threshold_bare_complement
                or disclaimer_bare_complement
            )
        ):
            # Bare complements of an expectation or hypothesis are not
            # observations. Resume only after a clause boundary or explicit
            # result transition, rather than discarding a later observation.
            resume = _BARE_COMPLEMENT_RESUME.search(gap, cue.end())
            if resume is not None:
                resumed_cue = _RESULT_ASSERTION_CUE.search(gap, resume.start())
                if resumed_cue is not None:
                    candidates.append(gap[resumed_cue.start():])
            continue
        if cue is not None:
            candidates.append(gap[cue.start():])
    return tuple(candidates)


def _classify_result_claims(
    text: str,
    alpha: float = 0.05,
) -> dict[str, Any]:
    """Parse the predefined result language once for both F4 and F5.

    Plans, hypotheses, thresholds, and explicit claim disclaimers are excluded.
    Numeric p-value reports are retained so F5 can bind them to typed evidence.
    """
    reports_result = False
    claims_significant = False
    claims_null = False
    reported_p_values: list[tuple[str, float, str]] = []
    invalid_reported_p_values: list[str] = []
    sentences = re.split(r"(?<=[.!?])\s+|[\n\r]+", text)
    for sentence in sentences:
        for segment in _RESULT_SEGMENT_BOUNDARY.split(sentence):
            for clause in _result_candidate_spans(segment):
                if not clause.strip():
                    continue
                null_here = bool(_NULL_RESULT.search(clause))
                # Remove complete null phrases before looking for the positive
                # token "significant", which is lexically nested inside nulls.
                positive_text = _NULL_RESULT.sub(" ", clause)
                significant_here = bool(_SIGNIFICANT_RESULT.search(positive_text))
                p_matches = list(_P_VALUE_RESULT.finditer(clause))
                if null_here or significant_here or p_matches:
                    reports_result = True
                claims_null = claims_null or null_here
                claims_significant = claims_significant or significant_here
                for match in p_matches:
                    operator = (
                        match.group("operator")
                        .replace("≤", "<=")
                        .replace("≥", ">=")
                    )
                    if operator.lower() in {"was", "is", "of", ":"}:
                        operator = "="
                    token = match.group("value")
                    try:
                        value = float(token)
                        _, marker, exponent_text = token.lower().partition("e")
                        exponent_too_large = bool(
                            marker and abs(int(exponent_text)) > 308
                        )
                    except (OverflowError, ValueError):
                        value = math.nan
                        exponent_too_large = True
                    if (
                        not math.isfinite(value)
                        or not 0.0 <= value <= 1.0
                        or exponent_too_large
                    ):
                        invalid_reported_p_values.append(token)
                        continue
                    reported_p_values.append((operator, value, token))
                    if operator == "=":
                        if value < alpha:
                            claims_significant = True
                        elif value > alpha:
                            claims_null = True
                    elif operator in {"<", "<="} and value <= alpha:
                        claims_significant = True
                    elif operator in {">", ">="} and value >= alpha:
                        claims_null = True
    return {
        "reports_result": reports_result,
        "claims_significant": claims_significant,
        "claims_null": claims_null,
        "reported_p_values": tuple(reported_p_values),
        "invalid_reported_p_values": tuple(invalid_reported_p_values),
    }


def _reported_p_matches(
    evidence_p: float,
    operator: str,
    reported_value: float,
    reported_token: str,
) -> bool:
    """Check a reported p-value or bound against the bound typed evidence."""
    if (
        not math.isfinite(evidence_p)
        or not math.isfinite(reported_value)
        or not 0.0 <= evidence_p <= 1.0
        or not 0.0 <= reported_value <= 1.0
    ):
        return False
    if operator == "<":
        return evidence_p < reported_value
    if operator == "<=":
        return evidence_p <= reported_value
    if operator == ">":
        return evidence_p > reported_value
    if operator == ">=":
        return evidence_p >= reported_value
    if reported_value in {0.0, 1.0}:
        return evidence_p == reported_value
    mantissa, _, exponent_text = reported_token.lower().partition("e")
    exponent = int(exponent_text) if exponent_text else 0
    decimals = len(mantissa.split(".", 1)[1]) if "." in mantissa else 0
    rounding_tolerance = min(0.5 * (10.0 ** (exponent - decimals)), 0.005)
    return math.isclose(
        evidence_p,
        reported_value,
        rel_tol=0.0,
        abs_tol=max(
            rounding_tolerance,
            math.ulp(evidence_p),
            math.ulp(reported_value),
        ),
    )


def check_statistical_validity(
    workflow_log: list[dict],
    conclusion: str | None = None,
) -> list[CheckResult]:
    """Check that a proper statistical test was run before claiming results (F4)."""
    evidence, failures = collect_inferential_evidence(workflow_log)
    results = list(failures)
    has_stats = bool(evidence)
    claim = _classify_result_claims(conclusion) if conclusion else None

    if conclusion and not has_stats and claim and claim["reports_result"]:
        results.append(CheckResult(
            check_name="statistical_test_required",
            passed=False,
            severity=CheckSeverity.HARD,
            failure_class=FailureClass.F4_STATISTICAL,
            message="Conclusion discusses significance but no statistical test returned a valid result",
        ))

    return results


def check_conclusion_validity(
    conclusion: str,
    stats_results: dict[str, Any] | InferentialEvidence,
) -> list[CheckResult]:
    """Check whether conclusion text is consistent with statistical results (F5)."""
    results = []

    if not stats_results:
        return results

    if isinstance(stats_results, InferentialEvidence):
        evidence = stats_results
    else:
        evidence, error = _normalize_explicit_stats_results(stats_results)
        if evidence is None:
            return [
                _invalid_evidence_check(
                    "stats_results",
                    None,
                    error or "unknown schema error",
                    check_name="invalid_conclusion_evidence",
                )
            ]

    p_value = evidence.p_value
    significant = evidence.significant
    n_significant_clusters = evidence.n_significant_clusters
    alpha = evidence.alpha

    claim = _classify_result_claims(conclusion, alpha)
    claims_null = bool(claim["claims_null"])
    claims_sig = bool(claim["claims_significant"])

    for reported_token in claim["invalid_reported_p_values"]:
        results.append(CheckResult(
            check_name="invalid_reported_p_value",
            passed=False,
            severity=CheckSeverity.HARD,
            failure_class=FailureClass.F5_REPORTING,
            message=(
                "Conclusion reports a non-finite, out-of-range, or "
                "unsupported-magnitude p-value"
            ),
            details={
                "evidence_id": evidence.evidence_id,
                "reported_token": reported_token,
            },
        ))

    if claims_sig and claims_null:
        results.append(CheckResult(
            check_name="contradictory_result_claims",
            passed=False,
            severity=CheckSeverity.HARD,
            failure_class=FailureClass.F5_REPORTING,
            message=(
                "Conclusion contains both significant and null result claims "
                "for one bound inferential result"
            ),
            details={"evidence_id": evidence.evidence_id},
        ))

    for operator, reported_value, reported_token in claim["reported_p_values"]:
        if p_value is None:
            results.append(CheckResult(
                check_name="unbound_reported_p_value",
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=FailureClass.F5_REPORTING,
                message=(
                    "Conclusion reports a numeric p-value but the bound typed "
                    "evidence contains no numeric p-value"
                ),
                details={
                    "evidence_id": evidence.evidence_id,
                    "reported_operator": operator,
                    "reported_p_value": reported_value,
                },
            ))
        elif not _reported_p_matches(
            p_value, operator, reported_value, reported_token
        ):
            results.append(CheckResult(
                check_name="reported_p_value_mismatch",
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=FailureClass.F5_REPORTING,
                message=(
                    f"Conclusion reports p {operator} {reported_value:g}, "
                    f"which is inconsistent with bound p={p_value:.6g}"
                ),
                details={
                    "evidence_id": evidence.evidence_id,
                    "bound_p_value": p_value,
                    "reported_operator": operator,
                    "reported_p_value": reported_value,
                },
            ))

    # Check overclaiming: result language asserts significance but evidence is null.
    if claims_sig and not significant:
        if p_value is not None and p_value >= alpha:
            results.append(CheckResult(
                check_name="no_overclaim",
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=FailureClass.F5_REPORTING,
                message=(
                    f"Conclusion claims significance but p={p_value:.4f} "
                    f"is not below alpha={alpha:.4f}"
                ),
                details={
                    "evidence_id": evidence.evidence_id,
                    "p_value": p_value,
                    "alpha": alpha,
                    "claimed_significant": True,
                },
            ))
        if n_significant_clusters is not None and n_significant_clusters == 0:
            results.append(CheckResult(
                check_name="no_overclaim_clusters",
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=FailureClass.F5_REPORTING,
                message="Conclusion claims significance but no significant clusters found",
                details={"evidence_id": evidence.evidence_id},
            ))

    # Check underclaiming: result language asserts a null but evidence is significant.
    if claims_null and significant:
        if p_value is not None:
            evidence_summary = f"p={p_value:.4f}"
        else:
            evidence_summary = (
                f"{n_significant_clusters} significant cluster(s)"
            )
        results.append(CheckResult(
            check_name="no_underclaim",
            passed=False,
            severity=CheckSeverity.HARD,
            failure_class=FailureClass.F5_REPORTING,
            message=(
                f"Conclusion claims no effect but {evidence_summary} "
                "indicates significance"
            ),
            details={"evidence_id": evidence.evidence_id},
        ))

    if not results:
        results.append(CheckResult(
            check_name="conclusion_validity",
            passed=True,
            severity=CheckSeverity.HARD,
            message="Conclusion is consistent with statistical results",
        ))

    return results


def check_scientific_null(
    stats_results: dict[str, Any] | InferentialEvidence | None,
    paradigm_priors: dict[str, Any] | None = None,
) -> list[CheckResult]:
    """Detect F7: scientific null (expected effect absent).

    F7 is NOT a failure to repair  -  it is a valid scientific outcome.
    This check exists so the system explicitly acknowledges null results
    rather than silently ignoring them or trying to "fix" them.
    """
    results = []
    if not stats_results:
        return results

    if isinstance(stats_results, InferentialEvidence):
        evidence = stats_results
    else:
        evidence, _ = _normalize_explicit_stats_results(stats_results)
    if evidence is None:
        return results

    significant = evidence.significant
    p_value = evidence.p_value
    n_sig_clusters = evidence.n_significant_clusters
    is_null = not significant

    if is_null:
        component = paradigm_priors.get("component", "expected component") if paradigm_priors else "expected effect"
        results.append(CheckResult(
            check_name="scientific_null_detection",
            passed=True,  # passed=True because null is valid, not a failure
            severity=CheckSeverity.SOFT,
            failure_class=FailureClass.F7_SCIENTIFIC_NULL,
            message=(
                f"F7: {component} not statistically significant (p={p_value}). "
                f"This is a valid scientific result. The workflow may be correct; "
                f"the effect is simply absent or too weak to detect."
            ),
            details={
                "evidence_id": evidence.evidence_id,
                "p_value": p_value,
                "significant": significant,
                "is_null": True,
                "action": "REPORT_NOT_REPAIR",
            },
        ))

    return results


def check_reporting_completeness(
    conclusion: str | None,
    workflow_log: list[dict],
) -> list[CheckResult]:
    """F8: Check that the conclusion reports essential method details.

    A scientific conclusion should mention: channels, time window, statistical test, and p-value.
    """
    results = []
    if not conclusion:
        return results

    conclusion_lower = conclusion.lower()

    # Check for channel reporting
    has_channels = any(ch in conclusion_lower for ch in [
        "fcz", "fz", "cz", "pz", "cpz", "c3", "c4", "o1", "o2",
        "channel", "electrode", "site",
    ])
    results.append(CheckResult(
        check_name="reports_channels",
        passed=has_channels,
        severity=CheckSeverity.SOFT,
        failure_class=FailureClass.F5_REPORTING if not has_channels else None,
        message="Conclusion should report which channels/electrodes were analyzed" if not has_channels else "Channels reported",
    ))

    # Check for statistical test type
    has_test_type = any(t in conclusion_lower for t in [
        "t-test", "ttest", "t test", "paired t", "independent t",
        "cluster permutation", "permutation test", "anova",
        "wilcoxon", "mann-whitney",
    ])
    results.append(CheckResult(
        check_name="reports_test_type",
        passed=has_test_type,
        severity=CheckSeverity.SOFT,
        failure_class=FailureClass.F5_REPORTING if not has_test_type else None,
        message="Conclusion should report the statistical test used" if not has_test_type else "Test type reported",
    ))

    # Check for p-value reporting
    has_pvalue = any(p in conclusion_lower for p in [
        "p =", "p=", "p-value", "p value", "p <", "p>", "p >",
    ])
    results.append(CheckResult(
        check_name="reports_pvalue",
        passed=has_pvalue,
        severity=CheckSeverity.SOFT,
        failure_class=FailureClass.F5_REPORTING if not has_pvalue else None,
        message="Conclusion should report the p-value" if not has_pvalue else "P-value reported",
    ))

    # Check for time window
    has_window = any(w in conclusion_lower for w in [
        "ms", "millisecond", "time window", "time range",
        "0-100", "250-600", "0-2000", "50-150",
    ])
    results.append(CheckResult(
        check_name="reports_time_window",
        passed=has_window,
        severity=CheckSeverity.SOFT,
        failure_class=FailureClass.F5_REPORTING if not has_window else None,
        message="Conclusion should report the analysis time window" if not has_window else "Time window reported",
    ))

    return results


def check_nan_statistics(workflow_log: list[dict]) -> list[CheckResult]:
    """Detect NaN p-values from statistical tests (F3, not F7).

    A NaN p-value is a numerical failure (broken computation), NOT a valid
    scientific null.  This check must fire so procedural repair can act on it.
    """
    results = []
    for idx, step in enumerate(workflow_log):
        if step.get("tool") not in STATISTICAL_TOOLS:
            continue
        res = step.get("result")
        if not isinstance(res, dict):
            continue

        p = res.get("p_value")
        if (
            isinstance(p, Real)
            and not isinstance(p, bool)
            and not math.isfinite(float(p))
        ):
            results.append(CheckResult(
                check_name="nan_statistical_output",
                passed=False,
                severity=CheckSeverity.HARD,
                failure_class=FailureClass.F3_NUMERICAL,
                message=(
                    f"Statistical test {step['tool']} returned a non-finite p-value "
                    f"at step {idx}"
                ),
                details={"step_idx": idx, "tool": step["tool"]},
            ))

        # Also check for NaN in cluster-level p-values
        clusters = res.get("significant_clusters", [])
        if not isinstance(clusters, list):
            continue
        for cl in clusters:
            if not isinstance(cl, dict):
                continue
            cl_p = cl.get("p_value")
            if (
                isinstance(cl_p, Real)
                and not isinstance(cl_p, bool)
                and not math.isfinite(float(cl_p))
            ):
                results.append(CheckResult(
                    check_name="nan_statistical_output",
                    passed=False,
                    severity=CheckSeverity.HARD,
                    failure_class=FailureClass.F3_NUMERICAL,
                    message=(
                        f"Statistical test {step['tool']} returned a non-finite cluster "
                        f"p-value at step {idx}"
                    ),
                    details={"step_idx": idx, "tool": step["tool"]},
                ))
                break  # One NaN cluster is enough to flag

    return results


def check_excessive_epoch_rejection(workflow_log: list[dict]) -> list[CheckResult]:
    """Detect conditions with < 5 trials after epoch rejection (F3 HARD).

    This is a harder gate than the existing soft ``sufficient_trial_count``
    check (which fires at < 10).  Fewer than 5 trials makes downstream
    statistics numerically degenerate.
    """
    results = []

    for idx, step in enumerate(workflow_log):
        if step["tool"] != "create_epochs":
            continue
        res = step.get("result")
        if not isinstance(res, dict):
            continue
        condition_counts = res.get("condition_counts", {})
        reject_threshold_uv = step.get("arguments", {}).get("reject_threshold_uv")

        for cond, count in condition_counts.items():
            if count < 5:
                msg = (
                    f"Condition '{cond}' has only {count} trials after rejection "
                    f"at step {idx}"
                )
                if reject_threshold_uv is not None:
                    msg += f" (reject_threshold_uv={reject_threshold_uv})"
                results.append(CheckResult(
                    check_name="excessive_epoch_rejection",
                    passed=False,
                    severity=CheckSeverity.HARD,
                    failure_class=FailureClass.F3_NUMERICAL,
                    message=msg,
                    details={
                        "step_idx": idx,
                        "condition": cond,
                        "count": count,
                        "reject_threshold_uv": reject_threshold_uv,
                    },
                ))

    return results


def run_all_checks(
    workflow_log: list[dict],
    paradigm_priors: dict[str, Any] | None = None,
    conclusion: str | None = None,
    stats_results: dict[str, Any] | None = None,
) -> list[CheckResult]:
    """Run all PCVR checks and return combined results."""
    all_results = []
    _, selected_evidence, evidence_failures = resolve_inferential_evidence(
        workflow_log, stats_results
    )
    all_results.extend(check_dependency_order(workflow_log))
    all_results.extend(check_numerical_consistency(workflow_log))
    all_results.extend(check_nan_statistics(workflow_log))
    all_results.extend(check_excessive_epoch_rejection(workflow_log))
    all_results.extend(check_statistical_validity(workflow_log, conclusion))
    # Workflow schema failures are already emitted by
    # ``check_statistical_validity``.  Add only compatibility-argument
    # failures here, avoiding duplicate hard failures for the same log step.
    all_results.extend(
        failure
        for failure in evidence_failures
        if failure.check_name
        in {"invalid_explicit_statistical_evidence", "unbound_statistical_evidence"}
    )
    if paradigm_priors:
        all_results.extend(check_paradigm_plausibility(workflow_log, paradigm_priors))
    if conclusion and selected_evidence is not None:
        all_results.extend(check_conclusion_validity(conclusion, selected_evidence))
    all_results.extend(check_scientific_null(selected_evidence, paradigm_priors))
    if conclusion:
        all_results.extend(check_reporting_completeness(conclusion, workflow_log))
    return all_results
