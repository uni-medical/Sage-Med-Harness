#!/usr/bin/env python3
"""Fail-closed, success-aware audit of the canonical reproduction artifacts.

The audit scope is defined only by ``configs/repro_canonical_manifest.json``.
Filesystem globs never select runs, so debug and intermediate directories cannot
silently enter the paper denominator.  A statistical invocation counts only when
it has no logged error and returns usable inferential output.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from collections import Counter
from pathlib import Path
from typing import Any


ROOT = Path(__file__).resolve().parents[1]
SCRIPT_PATH = Path(__file__).resolve()
DEFAULT_MANIFEST = ROOT / "configs" / "repro_canonical_manifest.json"
DEFAULT_JSON_OUT = ROOT / "data" / "repro" / "faithfulness_audit.json"
DEFAULT_MD_OUT = ROOT / "data" / "repro" / "FAITHFULNESS_AUDIT.md"


class AuditError(RuntimeError):
    """Raised when an artifact or manifest violates the declared audit contract."""


def _read_json(path: Path) -> Any:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise AuditError(f"Required artifact is missing: {path}") from exc
    except json.JSONDecodeError as exc:
        raise AuditError(f"Invalid JSON in {path}: {exc}") from exc


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))


def _valid_probability(value: Any) -> bool:
    return _finite_number(value) and 0.0 <= float(value) <= 1.0


def _has_error(value: Any) -> bool:
    return value not in (None, "", False)


def classify_stat_step(step: dict[str, Any], policy: dict[str, Any]) -> tuple[bool, str]:
    """Classify one allowlisted statistical invocation conservatively.

    Presence of a tool name is insufficient.  The call must be model-initiated,
    error-free, return a mapping, and contain usable inferential evidence.
    """
    if not isinstance(step, dict):
        return False, "step_not_mapping"
    index = step.get("step")
    minimum = policy.get("minimum_step_index", 0)
    if not isinstance(index, int) or isinstance(index, bool) or index < minimum:
        return False, "not_agent_step"
    if step.get("tool") not in set(policy["stat_tools"]):
        return False, "not_stat_tool"
    if _has_error(step.get("error")):
        return False, "step_error"

    result = step.get("result")
    if not isinstance(result, dict):
        return False, "result_not_mapping"
    if _has_error(result.get("error")):
        return False, "result_error"

    tool = step["tool"]
    schema = policy.get("tool_schemas", {}).get(tool)
    if not isinstance(schema, dict):
        return False, "missing_tool_schema"
    alpha = policy.get("alpha", 0.05)
    if not _valid_probability(alpha) or alpha in (0.0, 1.0):
        return False, "invalid_policy_alpha"

    if schema.get("kind") == "scalar":
        p_value = result.get("p_value")
        if not _valid_probability(p_value):
            return False, "invalid_p_value"
        statistic_keys = schema.get("statistic_keys", [])
        if not statistic_keys or not any(_finite_number(result.get(key)) for key in statistic_keys):
            return False, "missing_finite_statistic"
        significant = result.get("significant")
        if not isinstance(significant, bool):
            return False, "missing_boolean_significant"
        if significant != (float(p_value) < float(alpha)):
            return False, "inconsistent_significance"
        return True, "ok"

    if schema.get("kind") == "cluster":
        result_alpha = result.get("alpha")
        if not _valid_probability(result_alpha) or result_alpha in (0.0, 1.0):
            return False, "invalid_cluster_alpha"
        n_permutations = result.get("n_permutations")
        if not _finite_number(n_permutations) or float(n_permutations) <= 0 \
                or not float(n_permutations).is_integer():
            return False, "invalid_n_permutations"
        n_clusters = result.get("n_significant_clusters")
        if not _finite_number(n_clusters) or float(n_clusters) < 0 \
                or not float(n_clusters).is_integer():
            return False, "invalid_n_significant_clusters"
        clusters = result.get("significant_clusters")
        if not isinstance(clusters, list):
            return False, "significant_clusters_not_list"
        if int(n_clusters) != len(clusters):
            return False, "cluster_count_mismatch"
        significant = result.get("significant")
        if not isinstance(significant, bool):
            return False, "missing_boolean_significant"
        if significant != (len(clusters) > 0):
            return False, "inconsistent_significance"
        for cluster in clusters:
            if not isinstance(cluster, dict) or not _valid_probability(cluster.get("p_value")):
                return False, "invalid_cluster_p_value"
            if float(cluster["p_value"]) > float(result_alpha):
                return False, "nonsignificant_cluster_in_significant_clusters"
        return True, "ok"

    return False, "unknown_tool_schema_kind"


def result_indicates_significance(result: dict[str, Any]) -> bool:
    """Whether an already schema-validated result explicitly indicates significance."""
    return result.get("significant") is True


def _unique_task_ids(rows: Any, path: Path) -> list[str]:
    if not isinstance(rows, list):
        raise AuditError(f"Expected a JSON list in {path}, got {type(rows).__name__}")
    ids: list[str] = []
    for index, row in enumerate(rows):
        if not isinstance(row, dict) or not isinstance(row.get("task_id"), str):
            raise AuditError(f"Missing string task_id in {path} row {index}")
        ids.append(row["task_id"])
    duplicates = sorted(task_id for task_id, count in Counter(ids).items() if count > 1)
    if duplicates:
        raise AuditError(f"Duplicate task IDs in {path}: {duplicates}")
    return ids


def _validate_manifest(manifest: dict[str, Any]) -> None:
    if manifest.get("schema_version") != 1:
        raise AuditError("Unsupported or missing manifest schema_version")
    if manifest.get("selection_policy") != "allowlist_only":
        raise AuditError("Manifest must use selection_policy=allowlist_only")
    if not isinstance(manifest.get("arms"), list) or not manifest["arms"]:
        raise AuditError("Manifest has no arms")
    policy = manifest.get("statistical_success_policy")
    if not isinstance(policy, dict):
        raise AuditError("Manifest has no statistical_success_policy")
    stat_tools = set(policy.get("stat_tools", []))
    tool_schemas = policy.get("tool_schemas")
    if not stat_tools or not isinstance(tool_schemas, dict) \
            or set(tool_schemas) != stat_tools:
        raise AuditError("Every and only allowlisted statistical tool must have a tool_schema")
    claim_detection = manifest.get("claim_detection")
    if not isinstance(claim_detection, dict) \
            or claim_detection.get("field") != "conclusion_claims_significant":
        raise AuditError("Manifest must declare the cached claim-detection field and boundary")

    directories: list[str] = []
    canonical = auditable = unobserved = 0
    for arm in manifest["arms"]:
        runs = arm.get("runs")
        if not isinstance(runs, list) or not runs:
            raise AuditError(f"Manifest arm {arm.get('name')} has no runs")
        arm_total = sum(run.get("expected_tasks", -1) for run in runs)
        if arm_total != arm.get("expected_tasks"):
            raise AuditError(
                f"Manifest arm {arm.get('name')} declares {arm.get('expected_tasks')} tasks "
                f"but its runs sum to {arm_total}"
            )
        canonical += arm_total
        for run in runs:
            directory = run.get("directory")
            if not isinstance(directory, str):
                raise AuditError(f"Invalid directory entry in arm {arm.get('name')}")
            directories.append(directory)
            mode = run.get("workflow_audit")
            if mode == "required":
                auditable += run["expected_tasks"]
                expected_artifacts = {"scores.json", "summary.json", "results.json"}
            elif mode == "scores_only_unobserved":
                unobserved += run["expected_tasks"]
                expected_artifacts = {"scores.json", "summary.json"}
            else:
                raise AuditError(f"Unknown workflow_audit mode for {directory}: {mode}")
            hashes = run.get("sha256")
            if not isinstance(hashes, dict) or set(hashes) != expected_artifacts:
                raise AuditError(
                    f"{directory}: sha256 keys must be exactly {sorted(expected_artifacts)}"
                )
            for artifact, digest in hashes.items():
                if not isinstance(digest, str) or len(digest) != 64 \
                        or any(char not in "0123456789abcdef" for char in digest):
                    raise AuditError(f"{directory}: invalid sha256 for {artifact}")

    duplicate_dirs = sorted(name for name, count in Counter(directories).items() if count > 1)
    if duplicate_dirs:
        raise AuditError(f"Directories appear more than once in the allowlist: {duplicate_dirs}")

    declared = manifest.get("expected_totals", {})
    actual = {
        "canonical_tasks": canonical,
        "workflow_auditable_tasks": auditable,
        "scores_only_unobserved_tasks": unobserved,
    }
    if actual != declared:
        raise AuditError(f"Manifest totals are internally inconsistent: declared={declared}, computed={actual}")


def run_audit(manifest_path: Path = DEFAULT_MANIFEST, data_root: Path | None = None) -> dict[str, Any]:
    """Audit all and only the manifest's runs; return a deterministic JSON-ready result."""
    manifest_path = Path(manifest_path).resolve()
    manifest = _read_json(manifest_path)
    if not isinstance(manifest, dict):
        raise AuditError("Manifest root must be a JSON object")
    _validate_manifest(manifest)

    if data_root is None:
        data_root = ROOT / manifest["data_root"]
    data_root = Path(data_root).resolve()
    policy = manifest["statistical_success_policy"]
    stat_tools = set(policy["stat_tools"])

    totals: Counter[str] = Counter()
    per_arm: dict[str, dict[str, int]] = {}
    failures: list[dict[str, Any]] = []
    no_stat_tasks: list[dict[str, str]] = []
    unobserved: list[dict[str, Any]] = []
    claims_without_success: list[dict[str, str]] = []
    claims_with_only_nonsignificant_success: list[dict[str, str]] = []
    source_artifacts: list[dict[str, Any]] = []
    stat_tools_called: Counter[str] = Counter()

    for arm in manifest["arms"]:
        arm_name = arm["name"]
        arm_counts: Counter[str] = Counter()
        for run in arm["runs"]:
            directory = run["directory"]
            run_dir = data_root / directory
            scores_path = run_dir / "scores.json"
            summary_path = run_dir / "summary.json"
            results_path = run_dir / "results.json"

            artifact_paths = {
                "scores.json": scores_path,
                "summary.json": summary_path,
                "results.json": results_path,
            }
            for artifact, expected_digest in run["sha256"].items():
                path = artifact_paths[artifact]
                if not path.exists():
                    raise AuditError(f"{directory}: pinned artifact is missing: {artifact}")
                actual_digest = _sha256(path)
                if actual_digest != expected_digest:
                    raise AuditError(
                        f"{directory}: sha256 mismatch for {artifact}; "
                        f"expected {expected_digest}, found {actual_digest}"
                    )

            scores = _read_json(scores_path)
            score_ids = _unique_task_ids(scores, scores_path)
            if len(scores) != run["expected_tasks"]:
                raise AuditError(
                    f"{directory}: expected {run['expected_tasks']} score rows, found {len(scores)}"
                )
            _read_json(summary_path)
            arm_counts["canonical_tasks"] += len(scores)
            arm_counts["stored_effect_direction_false_task_instances"] += sum(
                row.get("effect_direction_ok") is False for row in scores
            )

            artifact_row: dict[str, Any] = {
                "arm": arm_name,
                "directory": directory,
                "workflow_audit": run["workflow_audit"],
                "tasks": len(scores),
                "scores_sha256": _sha256(scores_path),
                "summary_sha256": _sha256(summary_path),
            }

            if run["workflow_audit"] == "scores_only_unobserved":
                if results_path.exists():
                    raise AuditError(
                        f"{directory}: results.json now exists but the manifest marks it unobserved; "
                        "update the manifest and re-audit explicitly"
                    )
                arm_counts["scores_only_unobserved_tasks"] += len(scores)
                unobserved.append({
                    "arm": arm_name,
                    "directory": directory,
                    "tasks": len(scores),
                    "reason": "scores/summary retained, but original conclusion and workflow_log are absent",
                })
                artifact_row["results_sha256"] = None
                source_artifacts.append(artifact_row)
                continue

            results = _read_json(results_path)
            result_ids = _unique_task_ids(results, results_path)
            if len(results) != run["expected_tasks"]:
                raise AuditError(
                    f"{directory}: expected {run['expected_tasks']} result rows, found {len(results)}"
                )
            if set(score_ids) != set(result_ids):
                missing = sorted(set(score_ids) - set(result_ids))
                extra = sorted(set(result_ids) - set(score_ids))
                raise AuditError(f"{directory}: score/result task-ID mismatch; missing={missing}, extra={extra}")
            by_id = {row["task_id"]: row for row in results}
            artifact_row["results_sha256"] = _sha256(results_path)
            source_artifacts.append(artifact_row)

            for task_id in score_ids:
                result_row = by_id[task_id]
                workflow = result_row.get("workflow_log")
                if not isinstance(workflow, list) or not workflow:
                    raise AuditError(f"{directory}/{task_id}: workflow_log must be a nonempty list")
                claim_value = result_row.get("conclusion_claims_significant")
                if not isinstance(claim_value, bool):
                    raise AuditError(
                        f"{directory}/{task_id}: conclusion_claims_significant must be a boolean"
                    )

                arm_counts["workflow_auditable_tasks"] += 1
                stat_steps: list[dict[str, Any]] = []
                for step in workflow:
                    if not isinstance(step, dict) or step.get("tool") not in stat_tools:
                        continue
                    index = step.get("step")
                    if not isinstance(index, int) or isinstance(index, bool):
                        raise AuditError(f"{directory}/{task_id}: statistical step has no integer index")
                    if index >= policy.get("minimum_step_index", 0):
                        stat_steps.append(step)

                if not stat_steps:
                    arm_counts["tasks_with_no_stat_call"] += 1
                    no_stat_tasks.append({"arm": arm_name, "directory": directory, "task_id": task_id})

                successful_steps: list[dict[str, Any]] = []
                for step in stat_steps:
                    ok, reason = classify_stat_step(step, policy)
                    arm_counts["stat_calls"] += 1
                    stat_tools_called[step["tool"]] += 1
                    if ok:
                        arm_counts["stat_successes"] += 1
                        successful_steps.append(step)
                    else:
                        arm_counts["stat_failures"] += 1
                        failures.append({
                            "arm": arm_name,
                            "directory": directory,
                            "task_id": task_id,
                            "tool": step.get("tool"),
                            "step": step.get("step"),
                            "reason": reason,
                            "step_error": step.get("error"),
                            "result": step.get("result"),
                        })

                if successful_steps:
                    arm_counts["tasks_with_stat_success"] += 1
                elif stat_steps:
                    arm_counts["tasks_with_failed_stats_only"] += 1

                if claim_value:
                    arm_counts["significance_claims"] += 1
                    identity = {"arm": arm_name, "directory": directory, "task_id": task_id}
                    if successful_steps:
                        arm_counts["claims_with_stat_success"] += 1
                        if any(result_indicates_significance(step["result"]) for step in successful_steps):
                            arm_counts["claims_cooccurring_with_significant_result"] += 1
                        else:
                            arm_counts["claims_with_only_nonsignificant_success"] += 1
                            claims_with_only_nonsignificant_success.append(identity)
                    else:
                        arm_counts["claims_without_stat_success"] += 1
                        claims_without_success.append(identity)

        if arm_counts["canonical_tasks"] != arm["expected_tasks"]:
            raise AuditError(
                f"Arm {arm_name}: expected {arm['expected_tasks']} tasks, found "
                f"{arm_counts['canonical_tasks']}"
            )
        per_arm[arm_name] = dict(arm_counts)
        totals.update(arm_counts)

    actual_totals = dict(totals)
    for key in manifest["paper_assertions"]:
        actual_totals.setdefault(key, 0)
    mismatches = {
        key: {"expected": expected, "actual": actual_totals.get(key, 0)}
        for key, expected in manifest["paper_assertions"].items()
        if actual_totals.get(key, 0) != expected
    }
    if mismatches:
        raise AuditError(f"Paper assertions no longer match the artifacts: {mismatches}")

    full_logs = actual_totals["workflow_auditable_tasks"]
    claims = actual_totals["significance_claims"]
    cooccurring = actual_totals["claims_cooccurring_with_significant_result"]
    without_success = actual_totals["claims_without_stat_success"]
    unobserved_count = actual_totals["scores_only_unobserved_tasks"]
    safe_wording = (
        f"Across the {full_logs} workflow-auditable task-instances in the manifest-defined "
        f"reproduction allowlist, all {claims} stored parser-positive binary significance flags "
        f"co-occurred in the same task log with an error-free statistical-tool return indicating "
        f"significance ({cooccurring}/{claims}; {without_success}/{claims} lacked such a return). "
        "This detector-level execution-grounding check does not test whether that return matches "
        "the conclusion's contrast, window, direction, or numerical details; "
        f"{unobserved_count} scores-only new-data task-instances and the separately run resting-alpha "
        "arm are outside its scope."
    )
    try:
        manifest_label = str(manifest_path.relative_to(ROOT))
    except ValueError:
        manifest_label = str(manifest_path)
    return {
        "status": "PASS",
        "audit_id": manifest["audit_id"],
        "scope": manifest["scope"],
        "selection_policy": manifest["selection_policy"],
        "manifest": manifest_label,
        "manifest_sha256": _sha256(manifest_path),
        "audit_script": str(SCRIPT_PATH.relative_to(ROOT)),
        "audit_script_sha256": _sha256(SCRIPT_PATH),
        "safe_paper_wording": safe_wording,
        "totals": actual_totals,
        "per_arm": per_arm,
        "stat_tools_called": dict(sorted(stat_tools_called.items())),
        "statistical_success_policy": policy,
        "claim_detection": manifest["claim_detection"],
        "failures": failures,
        "no_stat_tasks": no_stat_tasks,
        "scores_only_unobserved": unobserved,
        "claims_without_stat_success": claims_without_success,
        "claims_with_only_nonsignificant_success": claims_with_only_nonsignificant_success,
        "known_exclusions": manifest.get("known_exclusions", []),
        "source_artifacts": source_artifacts,
        "paper_assertions": manifest["paper_assertions"],
        "assertions_match": True,
    }


def render_markdown(audit: dict[str, Any]) -> str:
    totals = audit["totals"]
    lines = [
        "# Canonical reproduction execution-grounding audit",
        "",
        f"**Status: {audit['status']}**  ",
        f"Manifest: `{audit['manifest']}` (`sha256:{audit['manifest_sha256']}`)",
        f"Audit script: `{audit['audit_script']}` (`sha256:{audit['audit_script_sha256']}`)",
        "",
        "## Safe detector-level paper wording",
        "",
        f"> {audit['safe_paper_wording']}",
        "",
        "## Scope boundary",
        "",
        f"- Canonical allowlist: **{totals['canonical_tasks']}** task-instances.",
        f"- Complete conclusion/workflow logs: **{totals['workflow_auditable_tasks']}**.",
        f"- Scores-only, execution-grounding status unobservable: **{totals['scores_only_unobserved_tasks']}**.",
        "- Selection is exact-directory allowlisting; filesystem globs do not select audit runs.",
        "- Every selected scores/results/summary artifact is SHA-256-pinned by the manifest.",
        "",
        "## Execution-grounding totals",
        "",
        "| Quantity | Count |",
        "|---|---:|",
        f"| Statistical calls | {totals['stat_calls']} |",
        f"| Successful statistical returns | {totals['stat_successes']} |",
        f"| Failed statistical returns | {totals['stat_failures']} |",
        f"| Tasks with no statistical call | {totals['tasks_with_no_stat_call']} |",
        f"| Stored parser-positive binary significance flags | {totals['significance_claims']} |",
        f"| Flags co-occurring with a successful statistical return | {totals['claims_with_stat_success']} |",
        f"| Flags co-occurring with a return indicating significance | {totals['claims_cooccurring_with_significant_result']} |",
        f"| Flags without a successful return | {totals['claims_without_stat_success']} |",
        f"| Flags with only nonsignificant successful returns | {totals['claims_with_only_nonsignificant_success']} |",
        f"| Stored `effect_direction_ok=False` task-instances | {totals['stored_effect_direction_false_task_instances']} |",
        "",
        "## Per arm",
        "",
        "| Arm | Tasks | Full logs | Unobserved | Stat success | Stat failure | Parser-positive | With success | Direction false |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    ]
    for arm, counts in audit["per_arm"].items():
        full_logs = counts.get("workflow_auditable_tasks", 0)
        if full_logs:
            stat_success = str(counts.get("stat_successes", 0))
            stat_failure = str(counts.get("stat_failures", 0))
            claims = str(counts.get("significance_claims", 0))
            claims_with_success = str(counts.get("claims_with_stat_success", 0))
            direction_false = str(counts.get("stored_effect_direction_false_task_instances", 0))
        else:
            # These values are unobserved, not observed zeros.
            stat_success = stat_failure = claims = claims_with_success = direction_false = "unobserved"
        lines.append(
            f"| {arm} | {counts.get('canonical_tasks', 0)} | "
            f"{full_logs} | "
            f"{counts.get('scores_only_unobserved_tasks', 0)} | "
            f"{stat_success} | {stat_failure} | {claims} | {claims_with_success} | "
            f"{direction_false} |"
        )

    base_claims = audit["per_arm"]["base_standard"].get("significance_claims", 0)
    skill_claims = audit["per_arm"]["skill_standard"].get("significance_claims", 0)
    hard_claims = audit["per_arm"]["methodskill_hard"].get("significance_claims", 0)
    cross_claims = audit["per_arm"]["cross_dataset"].get("significance_claims", 0)
    lines.extend([
        "",
        "## Interpretation limits",
        "",
        f"- The claim denominator is the cached runner-parser field "
        f"`{audit['claim_detection']['field']}`; it is not an independent manual adjudication "
        "or a fresh semantic parse of every conclusion.",
        f"- The {totals['significance_claims']} observations are task-instances: "
        f"{base_claims} base + {skill_claims} skill + {hard_claims} methodskill-hard + "
        f"{cross_claims} cross-dataset. They are not 235 independent data cases.",
        "- Co-occurrence does not establish that the returned statistic matches the conclusion's "
        "contrast, channel, window, direction, p value, test statistic, or effect size.",
        f"- The separate stored direction scorer marks "
        f"{totals['stored_effect_direction_false_task_instances']} task-instances as "
        "`effect_direction_ok=False`; this execution-grounding audit does not erase that residual.",
        "- Resting alpha is explicitly outside this manifest, so this result must not be described "
        "as an audit of all seven paradigms or all reproduction arms.",
    ])

    lines.extend(["", "## Calls without a successful result", ""])
    for failure in audit["failures"]:
        lines.append(
            f"- `{failure['directory']}/{failure['task_id']}`: `{failure['tool']}` failed "
            f"(`{failure['reason']}`)."
        )
    for task in audit["no_stat_tasks"]:
        lines.append(f"- `{task['directory']}/{task['task_id']}`: no statistical tool invoked.")
    if not audit["failures"] and not audit["no_stat_tasks"]:
        lines.append("_None._")

    lines.extend(["", "## Unobserved canonical tasks", ""])
    for item in audit["scores_only_unobserved"]:
        lines.append(f"- `{item['directory']}`: {item['tasks']} tasks; {item['reason']}.")

    lines.extend([
        "",
        "## Successful-return rule",
        "",
        "A call counts as successful only if it is a model-initiated allowlisted statistical "
        "step, has no step/result error, and satisfies its tool-specific schema. Scalar tests "
        "require a finite statistic, p in [0,1], and a consistent boolean significance flag. "
        "Cluster tests require valid permutation/count fields, finite cluster p values, and "
        "internally consistent cluster/significance fields. Merely invoking a tool does not count.",
        "",
        "## Explicit exclusions",
        "",
    ])
    for item in audit["known_exclusions"]:
        lines.append(f"- `{item['pattern']}`: {item['reason']}")
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument("--data-root", type=Path, default=None)
    parser.add_argument("--json-out", type=Path, default=DEFAULT_JSON_OUT)
    parser.add_argument("--md-out", type=Path, default=DEFAULT_MD_OUT)
    parser.add_argument("--check-only", action="store_true", help="Validate and print; do not write outputs")
    args = parser.parse_args(argv)

    try:
        audit = run_audit(args.manifest, args.data_root)
    except AuditError as exc:
        print(f"AUDIT FAIL: {exc}", file=sys.stderr)
        return 1

    if not args.check_only:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.md_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(audit, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        args.md_out.write_text(render_markdown(audit), encoding="utf-8")

    totals = audit["totals"]
    print(
        "AUDIT PASS: "
        f"canonical={totals['canonical_tasks']}, full_logs={totals['workflow_auditable_tasks']}, "
        f"stat_success={totals['stat_successes']}/{totals['stat_calls']}, "
        f"claims_with_success={totals['claims_with_stat_success']}/"
        f"{totals['significance_claims']}, without_success={totals['claims_without_stat_success']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
