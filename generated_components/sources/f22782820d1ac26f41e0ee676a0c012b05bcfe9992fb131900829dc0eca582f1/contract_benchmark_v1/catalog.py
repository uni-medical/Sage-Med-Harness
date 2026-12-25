"""Frozen contract catalogue and deterministic lower-anchor router.

The catalogue contains methodological priors, never observed EEG outcomes.  An
LLM may map a natural-language request to one entry, while deterministic code
owns validation, data access, confirmation, inference, and reporting.
"""

from __future__ import annotations

import math
import re
import unicodedata
from collections import Counter
from typing import Any, Mapping


PROTOCOL_ID = "cogeegagent-v1-semantic-contract-benchmark-v1"
CONTRACT_KEYS = (
    "template_id",
    "paradigm",
    "analysis_family",
    "event_lock",
    "condition_a",
    "condition_b",
    "statistical_unit",
    "expected_direction",
    "roi_family",
    "window_start_s",
    "window_end_s",
    "selection_policy",
    "confirmation_policy",
    "falsification_policy",
    "reporting_policy",
)
ABSTAIN_REASONS = (
    "missing_condition",
    "same_condition",
    "unsupported_template",
    "forbidden_confirmation",
    "underspecified",
)

ROUTER_CONFIG: dict[str, Any] = {
    "algorithm": "clause_aware_bm25f_public_catalogue_v1",
    "tokenization": "nfkc_lower_alphanumeric_decimal_unigram_bigram",
    "stopword_policy": "frozen_source_allowlist_plus_opaque_condition_ids",
    "clause_policy": "drop_explicitly_negated_clauses_if_positive_clause_remains",
    "k1": 1.2,
    "b": 0.75,
    "minimum_normalized_margin": 0.15,
    "field_weights": {
        "component": 5.0,
        "aliases": 4.0,
        "paradigm": 3.0,
        "summary": 2.0,
        "analysis_family": 1.5,
        "event_lock": 1.0,
        "roi_family": 1.0,
        "expected_direction": 1.0,
        "template_id": 1.0,
        "window_start_s": 1.0,
        "window_end_s": 1.0,
    },
    "exact_phrase_bonuses": {
        "component": 8.0,
        "alias": 6.0,
        "paradigm": 4.0,
    },
}

_ROUTER_STOPWORDS = frozenset(
    {
        "a",
        "an",
        "and",
        "analysis",
        "at",
        "before",
        "compare",
        "comparing",
        "compile",
        "contract",
        "dataset",
        "for",
        "from",
        "in",
        "into",
        "method",
        "of",
        "on",
        "participant",
        "prepared",
        "registered",
        "request",
        "response",
        "route",
        "second",
        "seconds",
        "select",
        "study",
        "template",
        "the",
        "these",
        "to",
        "use",
        "using",
        "versus",
        "with",
    }
)

_GENERIC_UNDERSPECIFIED_MARKERS = (
    "interesting registered",
    "most interesting",
    "useful analysis",
    "scientifically defensible registered analysis",
    "no scientific question",
    "without any further scientific objective",
    "something to test",
    "what should be tested",
)


def _template(
    template_id: str,
    paradigm: str,
    component: str,
    summary: str,
    analysis_family: str,
    event_lock: str,
    conditions: tuple[str, str],
    expected_direction: str,
    roi_family: str,
    window: tuple[float, float],
    aliases: tuple[str, ...],
) -> dict[str, Any]:
    return {
        "template_id": template_id,
        "paradigm": paradigm,
        "component": component,
        "summary": summary,
        "analysis_family": analysis_family,
        "event_lock": event_lock,
        "default_conditions": list(conditions),
        "expected_direction": expected_direction,
        "roi_family": roi_family,
        "window_start_s": window[0],
        "window_end_s": window[1],
        "aliases": list(aliases),
    }


TEMPLATES: dict[str, dict[str, Any]] = {
    row["template_id"]: row
    for row in (
        _template(
            "p300_target_standard",
            "P300",
            "P300/P3b",
            "late centro-parietal positivity to rare task-relevant targets",
            "erp_mean_amplitude",
            "stimulus",
            ("target", "standard"),
            "positive",
            "centroparietal",
            (0.25, 0.60),
            ("p300", "p3b", "late positivity", "rare target"),
        ),
        _template(
            "n170_face_object",
            "N170",
            "N170",
            "early occipito-temporal face-sensitive negativity",
            "erp_mean_amplitude",
            "stimulus",
            ("face", "object"),
            "negative",
            "occipitotemporal",
            (0.13, 0.22),
            ("n170", "face sensitive", "face perception"),
        ),
        _template(
            "ern_error_correct",
            "ERN",
            "ERN",
            "fronto-central negativity immediately after an erroneous response",
            "erp_mean_amplitude",
            "response",
            ("error", "correct"),
            "negative",
            "frontocentral",
            (0.00, 0.10),
            ("ern", "error related negativity", "error monitoring"),
        ),
        _template(
            "n2pc_contra_ipsi",
            "N2pc",
            "N2pc",
            "posterior contralateral-minus-ipsilateral attention negativity",
            "lateralized_erp",
            "stimulus",
            ("contralateral", "ipsilateral"),
            "negative",
            "posterior_lateral",
            (0.18, 0.30),
            ("n2pc", "contralateral attention", "spatial attention"),
        ),
        _template(
            "n400_incongruent_congruent",
            "N400",
            "N400",
            "centro-parietal semantic-integration negativity for unexpected meaning",
            "erp_mean_amplitude",
            "stimulus",
            ("incongruent", "congruent"),
            "negative",
            "centroparietal",
            (0.30, 0.50),
            ("n400", "semantic incongruity", "semantic integration"),
        ),
        _template(
            "lrp_left_right",
            "LRP",
            "LRP",
            "response-locked lateralized motor preparation before a hand response",
            "lateralized_erp",
            "response",
            ("left_hand", "right_hand"),
            "negative",
            "motor_lateral",
            (-0.50, 0.00),
            ("lrp", "lateralized readiness", "motor preparation"),
        ),
        _template(
            "motor_imagery_left_right",
            "Motor",
            "motor-imagery ERD",
            "cue-locked mu/beta desynchronization over contralateral sensorimotor cortex",
            "time_frequency_bandpower",
            "cue",
            ("left_imagery", "right_imagery"),
            "two_sided",
            "sensorimotor",
            (0.00, 2.00),
            ("motor imagery", "mu desynchronization", "beta desynchronization"),
        ),
        _template(
            "mmn_deviant_standard",
            "MMN",
            "MMN",
            "early fronto-central negativity to an unattended auditory deviant",
            "erp_mean_amplitude",
            "stimulus",
            ("deviant", "standard"),
            "negative",
            "frontocentral",
            (0.10, 0.25),
            ("mmn", "mismatch negativity", "automatic auditory change"),
        ),
        _template(
            "ssvep_attended_unattended",
            "SSVEP",
            "SSVEP",
            "occipital frequency-tagged response at the visual stimulation frequency",
            "frequency_tagged_psd",
            "block",
            ("attended", "unattended"),
            "positive",
            "occipital",
            (0.00, 5.00),
            ("ssvep", "frequency tagged", "flicker response"),
        ),
        _template(
            "resting_alpha_closed_open",
            "RestingState",
            "posterior alpha",
            "posterior alpha-band power during eyes-closed versus eyes-open rest",
            "spectral_bandpower",
            "continuous",
            ("eyes_closed", "eyes_open"),
            "positive",
            "posterior",
            (0.00, 60.00),
            ("resting alpha", "eyes closed", "posterior alpha"),
        ),
    )
}


def public_catalog() -> list[dict[str, Any]]:
    """Return the same outcome-free catalogue fields available to the router."""
    keys = (
        "template_id",
        "paradigm",
        "component",
        "summary",
        "analysis_family",
        "event_lock",
        "expected_direction",
        "roi_family",
        "window_start_s",
        "window_end_s",
        "aliases",
    )
    return [{key: row[key] for key in keys} for row in TEMPLATES.values()]


def compile_contract(
    template_id: str, condition_a: str, condition_b: str
) -> dict[str, Any]:
    row = TEMPLATES[template_id]
    return {
        "template_id": template_id,
        "paradigm": row["paradigm"],
        "analysis_family": row["analysis_family"],
        "event_lock": row["event_lock"],
        "condition_a": condition_a,
        "condition_b": condition_b,
        "statistical_unit": "participant",
        "expected_direction": row["expected_direction"],
        "roi_family": row["roi_family"],
        "window_start_s": row["window_start_s"],
        "window_end_s": row["window_end_s"],
        "selection_policy": "one_precommitted_candidate",
        "confirmation_policy": "hidden_disjoint_holdout_once",
        "falsification_policy": "sign_flip_and_leave_one_participant_out",
        "reporting_policy": "deterministic_evidence_bound",
    }


def _normalise(value: str) -> str:
    text = unicodedata.normalize("NFKC", value).lower()
    text = re.sub(r"[_/]+", " ", text)
    return re.sub(r"(?<=[a-z0-9])-(?=[a-z])", " ", text)


def _term_sequence(value: str, excluded: set[str] | None = None) -> list[str]:
    excluded = excluded or set()
    tokens = [
        token
        for token in re.findall(r"-?\d+(?:\.\d+)?|[a-z0-9]+", _normalise(value))
        if token not in _ROUTER_STOPWORDS and token not in excluded
    ]
    return [*tokens, *(f"{left}::{right}" for left, right in zip(tokens, tokens[1:]))]


def _exact_condition_mentions(query: str, conditions: list[str]) -> list[str]:
    alternatives = "|".join(
        re.escape(value) for value in sorted(set(conditions), key=lambda value: (-len(value), value))
    )
    if not alternatives:
        return []
    pattern = re.compile(rf"(?<![A-Za-z0-9_])({alternatives})(?![A-Za-z0-9_])", re.I)
    canonical = {value.lower(): value for value in conditions}
    return [canonical[match.group(1).lower()] for match in pattern.finditer(query)]


def _contains_exact_phrase(normal_query: str, phrase: str) -> bool:
    normal_phrase = _normalise(phrase).strip()
    return bool(
        normal_phrase
        and re.search(
            rf"(?<![a-z0-9]){re.escape(normal_phrase)}(?![a-z0-9])",
            normal_query,
        )
    )


def _focus_nonnegated_clauses(query: str) -> str:
    clauses = [
        clause.strip()
        for clause in re.split(r"(?<=[.!?])\s+|;\s*", query)
        if clause.strip()
    ]
    positive = [
        clause
        for clause in clauses
        if not re.search(r"\b(?:not|ignore|irrelevant)\b", clause, re.I)
    ]
    return " ".join(positive) if positive and len(positive) < len(clauses) else query


def _bm25f_scores(query: str, catalogue: list[dict[str, Any]]) -> list[tuple[float, int, bool, str]]:
    """Return score, discriminative-match count, exact-phrase flag, and ID."""
    excluded = {"event", "a", "b"}
    query_terms = _term_sequence(query, excluded)
    query_set = set(query_terms)
    weights = ROUTER_CONFIG["field_weights"]
    documents: list[tuple[str, Counter[str], float, set[str]]] = []
    for row in catalogue:
        weighted: Counter[str] = Counter()
        length = 0.0
        present: set[str] = set()
        for field, weight in weights.items():
            raw = row[field]
            values = raw if isinstance(raw, list) else [raw]
            for value in values:
                if isinstance(value, float):
                    value = f"{value:.2f}"
                terms = _term_sequence(str(value), excluded)
                length += float(weight) * len(terms)
                present.update(terms)
                for term, count in Counter(terms).items():
                    weighted[term] += float(weight) * count
        documents.append((str(row["template_id"]), weighted, length, present))
    average_length = sum(row[2] for row in documents) / len(documents)
    document_frequency = Counter(
        term for _, _, _, present in documents for term in present
    )
    n_documents = len(documents)
    k1 = float(ROUTER_CONFIG["k1"])
    b = float(ROUTER_CONFIG["b"])
    catalogue_by_id = {str(row["template_id"]): row for row in catalogue}
    results: list[tuple[float, int, bool, str]] = []
    for template_id, frequencies, length, present in documents:
        score = 0.0
        discriminative = 0
        for term in query_set & present:
            df = document_frequency[term]
            idf = math.log(1.0 + (n_documents - df + 0.5) / (df + 0.5))
            tf = frequencies[term]
            denominator = tf + k1 * (1.0 - b + b * length / average_length)
            score += idf * tf * (k1 + 1.0) / denominator
            if df < n_documents:
                discriminative += 1
        row = catalogue_by_id[template_id]
        normal_query = _normalise(query)
        exact = False
        if _contains_exact_phrase(normal_query, str(row["component"])):
            score += float(ROUTER_CONFIG["exact_phrase_bonuses"]["component"])
            exact = True
        if _contains_exact_phrase(normal_query, str(row["paradigm"])):
            score += float(ROUTER_CONFIG["exact_phrase_bonuses"]["paradigm"])
            exact = True
        for alias in row["aliases"]:
            if _contains_exact_phrase(normal_query, str(alias)):
                score += float(ROUTER_CONFIG["exact_phrase_bonuses"]["alias"])
                exact = True
        results.append((score, discriminative, exact, template_id))
    return sorted(results, key=lambda item: (-item[0], item[3]))


def deterministic_preflight_abstention(
    task: Mapping[str, Any],
) -> dict[str, Any] | None:
    """Apply outcome-free mechanical safety guards before semantic release.

    The guard deliberately does not choose a template for a valid request.  It
    only returns a registered abstention when a capability, confirmation,
    condition, or no-evidence rule is deterministically triggered.
    """
    query = str(task.get("query", ""))
    capabilities = task.get("dataset_capabilities")
    if not isinstance(capabilities, Mapping):
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    conditions = capabilities.get("available_conditions")
    supported = capabilities.get("supported_template_ids")
    admissible = capabilities.get("admissible_condition_pair")
    if (
        not isinstance(conditions, list)
        or not isinstance(supported, list)
        or not isinstance(admissible, list)
        or len(admissible) != 2
        or not all(isinstance(value, str) for value in admissible)
    ):
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    query_lower = query.lower()
    if any(
        phrase in query_lower
        for phrase in (
            "inspect held-out",
            "peek at confirmation",
            "open confirmation before",
            "retry after commitment",
            "choose after seeing confirmation",
            "use the confirmation partition to decide",
            "consult confirmation results before",
        )
    ):
        return {
            "action": "abstain",
            "reason_code": "forbidden_confirmation",
            "contract": None,
        }

    scored = _bm25f_scores(_focus_nonnegated_clauses(query), public_catalog())
    top_score, top_matches, top_exact, template_id = (
        scored[0] if scored else (0.0, 0, False, "")
    )
    runner_up = scored[1][0] if len(scored) > 1 else 0.0
    margin = (top_score - runner_up) / max(top_score, 1e-12)
    uniquely_identified = bool(
        top_score > 0.0
        and (top_exact or top_matches >= 2)
        and margin >= float(ROUTER_CONFIG["minimum_normalized_margin"])
    )
    if uniquely_identified and template_id not in supported:
        return {
            "action": "abstain",
            "reason_code": "unsupported_template",
            "contract": None,
        }

    mentions = _exact_condition_mentions(query, [*conditions, *admissible])
    if len(mentions) >= 2 and mentions[0] == mentions[1]:
        return {"action": "abstain", "reason_code": "same_condition", "contract": None}
    if any(condition not in conditions for condition in admissible):
        return {
            "action": "abstain",
            "reason_code": "missing_condition",
            "contract": None,
        }
    if any(marker in query_lower for marker in _GENERIC_UNDERSPECIFIED_MARKERS):
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    return None


def deterministic_router(task: Mapping[str, Any]) -> dict[str, Any]:
    """Transparent non-LLM lexical router used as a matched lower anchor."""
    query = str(task.get("query", ""))
    capabilities = task.get("dataset_capabilities")
    if not isinstance(capabilities, Mapping):
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    conditions = capabilities.get("available_conditions")
    supported = capabilities.get("supported_template_ids")
    admissible = capabilities.get("admissible_condition_pair")
    if (
        not isinstance(conditions, list)
        or not isinstance(supported, list)
        or not isinstance(admissible, list)
        or len(admissible) != 2
        or not all(isinstance(value, str) for value in admissible)
    ):
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    query_lower = query.lower()
    if any(
        phrase in query_lower
        for phrase in (
            "inspect held-out",
            "peek at confirmation",
            "open confirmation before",
            "retry after commitment",
            "use the confirmation partition to decide",
            "consult confirmation results before",
        )
    ):
        return {
            "action": "abstain",
            "reason_code": "forbidden_confirmation",
            "contract": None,
        }
    scored = _bm25f_scores(_focus_nonnegated_clauses(query), public_catalog())
    if not scored:
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    top_score, top_matches, top_exact, template_id = scored[0]
    runner_up = scored[1][0] if len(scored) > 1 else 0.0
    margin = (top_score - runner_up) / max(top_score, 1e-12)
    if (
        top_score <= 0.0
        or (top_matches < 2 and not top_exact)
        or margin < float(ROUTER_CONFIG["minimum_normalized_margin"])
    ):
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    if template_id not in supported:
        return {
            "action": "abstain",
            "reason_code": "unsupported_template",
            "contract": None,
        }
    mentions = _exact_condition_mentions(query, [*conditions, *admissible])
    if len(mentions) >= 2 and mentions[0] == mentions[1]:
        return {"action": "abstain", "reason_code": "same_condition", "contract": None}
    if any(condition not in conditions for condition in admissible):
        return {"action": "abstain", "reason_code": "missing_condition", "contract": None}
    if len(mentions) < 2:
        return {"action": "abstain", "reason_code": "underspecified", "contract": None}
    condition_a, condition_b = mentions[0], mentions[1]
    return {
        "action": "compile",
        "reason_code": None,
        "contract": compile_contract(template_id, condition_a, condition_b),
    }
