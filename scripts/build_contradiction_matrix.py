#!/usr/bin/env python3
"""
scripts/build_contradiction_matrix.py

Builds the Global Contradiction & Evolution Matrix for SpacePipe Studio & THE PAPER TRAIL.
Adheres strictly to the Core Invariants:
1. 100% Read-Only Episode Files: public/transcripts/episodes/*.json are immutable.
2. Segment-Index Grounding: Claims are extracted with segment_idx and hydrated from disk.
3. Dynamic Speaker Hydration: Speaker identity is resolved via CandidateOverlay dynamically.
4. Generic Speaker Exclusion: Generic labels (Speaker 1, etc.) are strictly excluded from trajectories.
5. Cross-Platform Atomic I/O: Writes with fsync and .bak rotation.
"""

import os
import re
import sys
import json
import math
import time
import copy
import hashlib
import random
import argparse
import urllib.request
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Dict, List, Any, Optional, Tuple, Set

# Ensure local imports
BASE_DIR = Path(__file__).resolve().parents[1]
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts.resolve_archive_speakers import (
    is_generic_speaker,
    atomic_json_write,
    CandidateOverlay,
    load_api_key,
    CANDIDATES_FILE
)
from scripts.gemini_decisions_client import (
    DEFAULT_DECISION_MODEL,
    build_input_blocks,
    call_gemini_decisions,
    get_choice,
    get_noul,
    get_score,
    load_gemini_api_key,
)

EPISODES_DIR = Path("public/transcripts/episodes")
CLAIMS_CACHE_DIR = Path("public/transcripts/cache/claims")
INVESTIGATIVE_KG_FILE = Path("public/transcripts/investigative_knowledge_graph.json")
CLAIM_EVOLUTION_FILE = Path("public/transcripts/claim_evolution_matrix.json")

TopicAnchor = str
ClaimRecord = Dict[str, Any]

TOPIC_ANCHORS = [
    "eviction_fundraiser",
    "wright_patt_claims",
    "legal_threats",
    "recording_calls",
    "dms_with_logan",
    "allegations_of_harm",
    "accountability_standards",
    "guilt_by_association",
    "harassment_or_paranoia",
    "general_dispute"
]

GROUND_TRUTH_AXIOMS = (
    "EDITORIAL FACT-CHECKING GROUND TRUTH AXIOMS:\n"
    "1. Logan and Shane organized the May eviction fundraiser. Angela's messages regarding it are not financial help.\n"
    "2. In Sav vs. Angela direct messages, exact speaker attributions must be preserved against known historical label reversals.\n"
    "3. Factual allegations remain disputed claims unless corroborated by primary court or bank documents.\n"
)


def generate_pair_id(pre_ep: str, pre_seg: int, post_ep: str, post_seg: int) -> str:
    """Generates a deterministic SHA-256 pair ID for contradiction deduplication."""
    raw = f"{pre_ep}:{pre_seg}->{post_ep}:{post_seg}".encode("utf-8")
    h = hashlib.sha256(raw).hexdigest()[:8]
    return f"PAIR_{h}"


def slice_transcript_windows(
    segments: List[Dict[str, Any]],
    max_segments: int = 50,
    overlap: int = 5
) -> List[Dict[str, Any]]:
    """
    Slices transcript into overlapping dialogue windows to prevent LLM output token starvation.
    """
    total = len(segments)
    if total == 0:
        return []

    windows = []
    start = 0
    while start < total:
        end = min(start + max_segments, total)
        windows.append({
            "start_idx": start,
            "end_idx": end - 1,
            "segments": segments[start:end]
        })
        if end >= total:
            break
        start += max_segments - overlap

    return windows


def format_window_for_prompt(window: Dict[str, Any], title: str, description: str) -> str:
    """Formats window segments with numbered segment indices for deterministic hydration."""
    lines = [
        f"Episode: {title}",
        f"Description: {description}",
        f"Available Topic Anchors: {', '.join(TOPIC_ANCHORS)}",
        "\n--- TRANSCRIPT WINDOW SEGMENTS ---"
    ]
    for seg in window["segments"]:
        # Find global segment index
        idx = seg.get("_global_idx")
        spk = seg.get("_effective_speaker") or seg.get("speaker", "Speaker")
        txt = seg.get("text", "").strip()
        lines.append(f"[{idx}] {spk}: {txt}")

    return "\n".join(lines)


def call_mercury_claim_extraction(prompt_text: str, api_key: str, max_retries: int = 4) -> Optional[List[Dict[str, Any]]]:
    """Calls Mercury-3 with strict json_schema to extract factual claims."""
    url = os.environ.get("INCEPTION_BASE_URL", "https://api.inceptionlabs.ai/v1") + "/chat/completions"
    payload = {
        "model": "mercury-3",
        "messages": [
            {
                "role": "system",
                "content": (
                    "You are the SpacePipe Lead Investigative Fact-Checker. Extract substantive factual claims, "
                    "allegations, legal assertions, fundraiser mentions, or direct admissions from the transcript. "
                    "For each claim, return the exact integer segment_idx from the brackets [seg_idx], "
                    "one or more topic_anchors, stance_polarity, context_intent, and diarization_bleed_suspected. "
                    "Do NOT extract filler, general banter, or meta-commentary."
                )
            },
            {"role": "user", "content": prompt_text}
        ],
        "max_completion_tokens": 8192,
        "reasoning_effort": "low",
        "temperature": 0.5,
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "claim_extraction",
                "strict": True,
                "schema": {
                    "type": "object",
                    "required": ["claims"],
                    "properties": {
                        "claims": {
                            "type": "array",
                            "items": {
                                "type": "object",
                                "required": [
                                    "segment_idx",
                                    "topic_anchors",
                                    "stance_polarity",
                                    "context_intent",
                                    "diarization_bleed_suspected",
                                    "claim_summary"
                                ],
                                "properties": {
                                    "segment_idx": {"type": "integer"},
                                    "topic_anchors": {
                                        "type": "array",
                                        "items": {"type": "string"}
                                    },
                                    "stance_polarity": {
                                        "type": "string",
                                        "enum": ["affirmation", "denial", "deflection", "hearsay", "eyewitness"]
                                    },
                                    "context_intent": {
                                        "type": "string",
                                        "enum": ["literal", "sarcasm", "reading_quote", "hypothetical"]
                                    },
                                    "diarization_bleed_suspected": {"type": "boolean"},
                                    "claim_summary": {"type": "string"}
                                },
                                "additionalProperties": False
                            }
                        }
                    },
                    "additionalProperties": False
                }
            }
        }
    }

    req_data = json.dumps(payload).encode("utf-8")
    delay = 1.0

    for attempt in range(max_retries):
        try:
            req = urllib.request.Request(
                url,
                data=req_data,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {api_key}"
                }
            )
            with urllib.request.urlopen(req, timeout=45) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                content = data.get("choices", [{}])[0].get("message", {}).get("content")
                if content:
                    trimmed = content.strip()
                    if "```" in trimmed:
                        m = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", trimmed)
                        if m:
                            trimmed = m.group(1).strip()
                    parsed = json.loads(trimmed)
                    if isinstance(parsed, list):
                        if parsed and isinstance(parsed[0], dict) and "claims" in parsed[0]:
                            return parsed[0].get("claims", [])
                        return [c for c in parsed if isinstance(c, dict)]
                    elif isinstance(parsed, dict):
                        return parsed.get("claims", [])
        except Exception:
            if attempt == max_retries - 1:
                return None
            jitter = random.uniform(0.1, 0.5)
            time.sleep(delay + jitter)
            delay *= 2.0

    return None


def hydrate_claims_from_disk(
    episode_id: str,
    episode_dict: Dict[str, Any],
    raw_claims: List[Dict[str, Any]],
    overlay: Optional[CandidateOverlay] = None
) -> List[Dict[str, Any]]:
    """
    Hydrates claims using immutable segment text, timestamps, and audio_url from disk.
    Applies Dynamic Speaker Hydration via CandidateOverlay.
    """
    segments = episode_dict.get("segments", [])
    audio_url = episode_dict.get("audio_url") or episode_dict.get("metadata", {}).get("audio_url", "")
    date_str = episode_dict.get("published_at") or episode_dict.get("episode_date") or ""

    hydrated = []
    seen_indices = set()

    for rc in raw_claims:
        seg_idx = rc.get("segment_idx")
        if seg_idx is None or not isinstance(seg_idx, int) or seg_idx < 0 or seg_idx >= len(segments):
            continue

        if seg_idx in seen_indices:
            continue
        seen_indices.add(seg_idx)

        seg = segments[seg_idx]
        raw_spk = seg.get("speaker", "Speaker")

        # Dynamic speaker hydration:
        if overlay:
            effective_spk = overlay.get_effective_speaker(episode_id, raw_spk, segment_idx=seg_idx)
        else:
            effective_spk = raw_spk

        hydrated.append({
            "episode_id": episode_id,
            "segment_idx": seg_idx,
            "speaker": effective_spk,
            "raw_speaker": raw_spk,
            "date": date_str,
            "start_sec": float(seg.get("start", 0.0)),
            "end_sec": float(seg.get("end", 0.0)),
            "verbatim_quote": str(seg.get("text", "")).strip(),
            "audio_url": audio_url,
            "topic_anchors": rc.get("topic_anchors", ["general_dispute"]),
            "stance_polarity": rc.get("stance_polarity", "affirmation"),
            "context_intent": rc.get("context_intent", "literal"),
            "diarization_bleed_suspected": bool(rc.get("diarization_bleed_suspected", False)),
            "claim_summary": rc.get("claim_summary", ""),
        })

    return hydrated


def group_claims_into_trajectories(claims: List[Dict[str, Any]]) -> Dict[Tuple[str, str], List[Dict[str, Any]]]:
    """
    Groups claims by (speaker, topic_anchor) sorted chronologically.
    Strictly filters out:
    - Diarization bleed / crosstalk
    - Sarcasm or reading third-party quotes
    - Unresolved generic speaker labels (Speaker 1, etc.)
    """
    trajectories: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}

    for c in claims:
        # Quarantine bleed
        if c.get("diarization_bleed_suspected"):
            continue

        # Filter out sarcasm or reading quotes
        if c.get("context_intent") in ("sarcasm", "reading_quote"):
            continue

        spk = c.get("speaker", "").strip()
        # Strictly exclude generic speakers!
        if is_generic_speaker(spk):
            continue

        topics = c.get("topic_anchors", [])
        if not topics:
            topics = ["general_dispute"]

        for t in topics:
            key = (spk, t)
            if key not in trajectories:
                trajectories[key] = []
            trajectories[key].append(c)

    # Sort each trajectory chronologically
    for key in trajectories:
        trajectories[key].sort(key=lambda x: (x.get("date", ""), x.get("start_sec", 0.0)))

    return trajectories


_PAIR_STOP_WORDS = set(
    """
    the and for that this with you your have was were are not but they them their
    from what when where who why how just like really know think said say says
    about into out over there here then than would could should been being will
    can did does doing had has him her his she its our all any one two get got
    going want people thing things yeah okay right well dont didn doesn wont cant
    im youre hes shes theyre ive weve youve because actually literally gonna
    kind sort maybe stuff someone somebody something anything everything nothing
    make made take took come came look see feel tell told talk talking mean
    much many more most very even still back down off only also ever always
    never some such time year years day days way put let give gave claims
    alleges states mentions explains admits denies confirms
    """.split()
)

_PAIR_NEG_WORDS = {
    "never", "not", "no", "dont", "don't", "didnt", "didn't", "wont", "won't",
    "cant", "can't", "nothing", "nobody", "none", "deny", "denied", "false",
    "lie", "lies", "lying", "stop", "against", "wrong", "refuse", "refused",
}


def select_all_dates_candidate_pairs(
    all_claims: List[Dict[str, Any]],
    *,
    speaker_filter: str = "",
    max_pairs: int = 1200,
    max_per_claim: int = 6,
) -> List[Tuple[str, str, Dict[str, Any], Dict[str, Any]]]:
    """
    Pairs claims by the same speaker across ALL dates and ALL topics (regardless of
    pre/post fallout era), ranking candidate pairs by TF-IDF topical overlap plus
    opposing-stance and negation-contrast boosts so genuine contradictions anywhere
    in the archive are evaluated without O(N^2) API blowup.
    """
    spk_filt = (speaker_filter or "").strip().lower()
    by_speaker: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for c in all_claims:
        if c.get("diarization_bleed_suspected"):
            continue
        if c.get("context_intent") in ("sarcasm", "reading_quote"):
            continue
        spk = str(c.get("speaker") or "").strip()
        if is_generic_speaker(spk):
            continue
        if spk_filt and spk_filt not in spk.lower():
            continue
        by_speaker[spk].append(c)

    selected: List[Tuple[str, str, Dict[str, Any], Dict[str, Any]]] = []

    for speaker, spk_claims in by_speaker.items():
        if len(spk_claims) < 2:
            continue

        # Sort chronologically once so every emitted pair (ca, cb) is ordered earlier -> later
        spk_claims = sorted(spk_claims, key=lambda x: (x.get("date", ""), float(x.get("start_sec", 0.0) or 0.0)))

        # Small claim pools (e.g. unit tests or short single-speaker scans): evaluate all distinct-episode pairs
        if len(spk_claims) <= 20:
            for i in range(len(spk_claims)):
                for j in range(i + 1, len(spk_claims)):
                    ca, cb = spk_claims[i], spk_claims[j]
                    if ca.get("episode_id") == cb.get("episode_id"):
                        continue
                    ta = [t for t in (ca.get("topic_anchors") or []) if t != "general_dispute"]
                    tb = [t for t in (cb.get("topic_anchors") or []) if t != "general_dispute"]
                    shared = [t for t in ta if t in tb]
                    topic = shared[0] if shared else (ta[0] if ta else (tb[0] if tb else "general_dispute"))
                    selected.append((speaker, topic, ca, cb))
            continue

        spk_lower = speaker.lower().split()[0]
        doc_counts: List[Counter] = []
        doc_neg: List[bool] = []
        df: Dict[str, int] = defaultdict(int)

        for c in spk_claims:
            sum_txt = str(c.get("claim_summary") or "").lower()
            quo_txt = str(c.get("verbatim_quote") or "").lower()[:450]
            raw_words = re.findall(r"[a-z]{3,}", sum_txt) * 2 + re.findall(r"[a-z]{3,}", quo_txt)
            cnt = Counter(w for w in raw_words if w not in _PAIR_STOP_WORDS and w != spk_lower)
            has_neg = bool(set(re.findall(r"[a-z']{2,}", f"{sum_txt} {quo_txt}")) & _PAIR_NEG_WORDS)
            doc_counts.append(cnt)
            doc_neg.append(has_neg)
            for t in cnt:
                df[t] += 1

        n_docs = len(spk_claims)
        idf = {t: math.log((n_docs + 1) / (cnt + 1)) + 1.0 for t, cnt in df.items() if 2 <= cnt <= max(2, int(n_docs * 0.30))}

        vecs: List[Dict[str, float]] = []
        norms: List[float] = []
        inv: Dict[str, List[int]] = defaultdict(list)
        for idx, cnt in enumerate(doc_counts):
            v: Dict[str, float] = {}
            sq = 0.0
            for t, tf in cnt.items():
                w = idf.get(t)
                if w:
                    val = (1.0 + math.log(tf)) * w
                    v[t] = val
                    sq += val * val
            vecs.append(v)
            norms.append(math.sqrt(sq) if sq > 0 else 1.0)
            for t in v:
                inv[t].append(idx)

        dot_acc: Dict[Tuple[int, int], float] = defaultdict(float)
        for t, idxs in inv.items():
            for a_pos in range(len(idxs)):
                i = idxs[a_pos]
                vi = vecs[i][t]
                for b_pos in range(a_pos + 1, len(idxs)):
                    j = idxs[b_pos]
                    dot_acc[(i, j)] += vi * vecs[j][t]

        # Also seed opposing-stance pairs within the same non-generic topic anchor so synonym reversals aren't missed
        by_topic: Dict[str, List[int]] = defaultdict(list)
        for idx, c in enumerate(spk_claims):
            for t in (c.get("topic_anchors") or []):
                if t and t != "general_dispute":
                    by_topic[t].append(idx)
        for t, idxs in by_topic.items():
            if len(idxs) > 80:
                continue
            for a_pos in range(len(idxs)):
                i = idxs[a_pos]
                sa = spk_claims[i].get("stance_polarity", "")
                for b_pos in range(a_pos + 1, len(idxs)):
                    j = idxs[b_pos]
                    sb = spk_claims[j].get("stance_polarity", "")
                    if ({sa, sb} & {"denial", "deflection"}) and ({sa, sb} & {"affirmation", "eyewitness"}):
                        dot_acc.setdefault((i, j), 0.0)

        ranked: List[Tuple[float, int, int, str]] = []
        for (i, j), dot in dot_acc.items():
            ca, cb = spk_claims[i], spk_claims[j]
            if ca.get("episode_id") == cb.get("episode_id"):
                if abs(float(ca.get("start_sec", 0.0) or 0.0) - float(cb.get("start_sec", 0.0) or 0.0)) < 300.0:
                    continue

            cos = dot / (norms[i] * norms[j]) if dot > 0 else 0.0
            sa, sb = str(ca.get("stance_polarity") or ""), str(cb.get("stance_polarity") or "")
            opposing_stance = bool(({sa, sb} & {"denial", "deflection"}) and ({sa, sb} & {"affirmation", "eyewitness"}))
            neg_contrast = doc_neg[i] != doc_neg[j]

            ta = set(ca.get("topic_anchors") or []) - {"general_dispute"}
            tb = set(cb.get("topic_anchors") or []) - {"general_dispute"}
            shared_topics = sorted(ta & tb)

            # Skip near-identical restatements with identical polarity (reduces noise)
            if cos >= 0.85 and not opposing_stance and not neg_contrast:
                continue
            # Require meaningful topical link (cosine >= 0.14, or opposing stance inside same specific topic)
            if cos < 0.14 and not (opposing_stance and shared_topics):
                continue

            score = max(cos, 0.12 if (opposing_stance and shared_topics) else 0.0)
            boost = 1.0
            if opposing_stance:
                boost += 0.45
            if neg_contrast:
                boost += 0.20
            if shared_topics:
                boost += 0.20
            topic_label = shared_topics[0] if shared_topics else (sorted(ta)[0] if ta else (sorted(tb)[0] if tb else "general_dispute"))
            ranked.append((score * boost, i, j, topic_label))

        ranked.sort(key=lambda x: -x[0])
        per_claim: Dict[int, int] = defaultdict(int)
        for _, i, j, topic_label in ranked:
            if per_claim[i] >= max_per_claim or per_claim[j] >= max_per_claim:
                continue
            selected.append((speaker, topic_label, spk_claims[i], spk_claims[j]))
            per_claim[i] += 1
            per_claim[j] += 1
            if max_pairs > 0 and len(selected) >= max_pairs:
                break

    return selected


def call_mercury_cross_examination(
    speaker: str,
    topic: str,
    claim_a: Dict[str, Any],
    claim_b: Dict[str, Any],
    api_key: str
) -> Optional[Dict[str, Any]]:
    """Evaluates two chronological claims by the same speaker for contradictions."""
    url = os.environ.get("INCEPTION_BASE_URL", "https://api.inceptionlabs.ai/v1") + "/chat/completions"

    prompt_user = (
        f"Speaker: {speaker}\n"
        f"Topic: {topic}\n\n"
        f"{GROUND_TRUTH_AXIOMS}\n\n"
        f"CLAIM A (Earlier - {claim_a.get('date', 'Unknown')}):\n"
        f"Episode: {claim_a.get('episode_id')}\n"
        f"Quote: \"{claim_a.get('verbatim_quote')}\"\n"
        f"Summary: {claim_a.get('claim_summary')}\n"
        f"Stance: {claim_a.get('stance_polarity')}\n\n"
        f"CLAIM B (Later - {claim_b.get('date', 'Unknown')}):\n"
        f"Episode: {claim_b.get('episode_id')}\n"
        f"Quote: \"{claim_b.get('verbatim_quote')}\"\n"
        f"Summary: {claim_b.get('claim_summary')}\n"
        f"Stance: {claim_b.get('stance_polarity')}\n\n"
        f"Does Claim B represent a factual reversal, narrative goalpost shift, or standard of disclosure inversion compared to Claim A?"
    )

    payload = {
        "model": "mercury-3",
        "messages": [
            {
                "role": "system",
                "content": (
                    "You are the SpacePipe Senior Investigative Editor. Determine if two statements by the same speaker "
                    "constitute a genuine factual contradiction, narrative goalpost shift, or double standard. "
                    "Reject minor phrasing nuances or genuine honest clarifications. "
                    "If a genuine contradiction exists, return is_contradiction: true with contradiction_type and explanation. "
                    "Otherwise return is_contradiction: false."
                )
            },
            {"role": "user", "content": prompt_user}
        ],
        "max_completion_tokens": 8192,
        "reasoning_effort": "low",
        "temperature": 0.5,
        "response_format": {
            "type": "json_schema",
            "json_schema": {
                "name": "contradiction_evaluation",
                "strict": True,
                "schema": {
                    "type": "object",
                    "required": ["is_contradiction", "title", "contradiction_type", "editorial_notes", "confidence"],
                    "properties": {
                        "is_contradiction": {"type": "boolean"},
                        "title": {"type": "string"},
                        "contradiction_type": {
                            "type": "string",
                            "enum": ["factual_reversal", "narrative_shift", "standard_inversion", "none"]
                        },
                        "editorial_notes": {"type": "string"},
                        "confidence": {"type": "number"}
                    },
                    "additionalProperties": False
                }
            }
        }
    }

    req_data = json.dumps(payload).encode("utf-8")
    delay = 1.0
    for attempt in range(3):
        try:
            req = urllib.request.Request(
                url,
                data=req_data,
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {api_key}"
                }
            )
            with urllib.request.urlopen(req, timeout=35) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                content = data.get("choices", [{}])[0].get("message", {}).get("content")
                if content:
                    trimmed = content.strip()
                    if "```" in trimmed:
                        m = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", trimmed)
                        if m:
                            trimmed = m.group(1).strip()
                    parsed = json.loads(trimmed)
                    if isinstance(parsed, list):
                        return parsed[0] if (parsed and isinstance(parsed[0], dict)) else None
                    elif isinstance(parsed, dict):
                        return parsed
        except Exception:
            if attempt == 2:
                return None
            time.sleep(delay + random.uniform(0.1, 0.5))
            delay *= 2.0

    return None


def call_decisions_cross_examination(
    speaker: str,
    topic: str,
    claim_a: Dict[str, Any],
    claim_b: Dict[str, Any],
    api_key: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Uses Google's Gemini Decisions API (gemini-decision-1) to return calibrated probabilities
    for whether (claim_a, claim_b) is a genuine, ground-truth-compliant contradiction and
    rates its documentary severity for THE PAPER TRAIL.
    """
    key = (api_key or load_gemini_api_key() or "").strip()
    if not key:
        return None

    pair_text = (
        f"THE PAPER TRAIL — Contradiction Cross-Examination\n"
        f"Speaker: {speaker}\n"
        f"Topic: {topic}\n\n"
        f"{GROUND_TRUTH_AXIOMS}\n"
        f"CLAIM A (Earlier — {claim_a.get('date', 'Unknown')}, Episode {claim_a.get('episode_id')}):\n"
        f"Verbatim Quote: \"{claim_a.get('verbatim_quote', '')}\"\n"
        f"Summary: {claim_a.get('claim_summary', '')}\n"
        f"Stance: {claim_a.get('stance_polarity', '')}\n\n"
        f"CLAIM B (Later — {claim_b.get('date', 'Unknown')}, Episode {claim_b.get('episode_id')}):\n"
        f"Verbatim Quote: \"{claim_b.get('verbatim_quote', '')}\"\n"
        f"Summary: {claim_b.get('claim_summary', '')}\n"
        f"Stance: {claim_b.get('stance_polarity', '')}\n"
    )

    questions: Dict[str, Dict[str, Any]] = {
        "is_genuine_contradiction": {
            "type": "noul",
            "instructions": (
                "Does Claim B represent a genuine factual reversal, broken confidentiality/accountability standard, "
                "or meaningful narrative shift compared to Claim A by the same speaker?"
            ),
            "criteria": {
                "true_description": "Clear factual contradiction, inverted standard of disclosure/accountability, or unmistakable goalpost shift.",
                "false_description": "Consistent statements, minor phrasing difference, honest clarification, or unrelated fragments.",
            },
        },
        "contradiction_type": {
            "type": "choice",
            "instructions": "Classify the exact relationship between Claim A and Claim B.",
            "criteria": {
                "factual_reversal": "Direct factual conflict (affirming X earlier, denying X later, or vice versa).",
                "standard_inversion": "Double standard or reversed principle (e.g. condemning recording/disclosure earlier, justifying or doing it later).",
                "narrative_shift": "Materially reframing or moving goalposts on the same event across audiences/dates.",
                "none": "No genuine contradiction exists.",
            },
        },
        "documentary_severity": {
            "type": "score",
            "instructions": (
                "Rate how consequential this contradiction is for THE PAPER TRAIL documentary "
                "(investigating Angela Maggard's documented conduct around trust, private info, confidentiality, and disclosure)."
            ),
            "criteria": [
                "Not a contradiction or completely trivial.",
                "Minor inconsistency with low documentary impact.",
                "Notable discrepancy worth keeping as supporting research.",
                "Strong documented contradiction directly illuminating Angela's conduct or standards.",
                "Centerpiece documentary reversal exposing a major contradiction between words and conduct.",
            ],
        },
        "respects_ground_truth": {
            "type": "noul",
            "instructions": (
                "Does treating this pair as a contradiction strictly respect the Editorial Ground Truth Axioms "
                "(not treating Angela's eviction fundraiser messages as financial help, not manufacturing contradictions out of context)?"
            ),
            "criteria": {
                "true_description": "Fair, context-preserving comparison consistent with all editorial axioms.",
                "false_description": "Violates an editorial axiom, relies on out-of-context framing, or misattributes facts.",
            },
        },
    }

    answers = call_gemini_decisions(build_input_blocks(pair_text), questions, api_key=key)
    if not answers:
        return None

    gen_prob = get_noul(answers, "is_genuine_contradiction", 0.0)
    ctype, ctype_conf = get_choice(answers, "contradiction_type", "none")
    sev_raw, _ = get_score(answers, "documentary_severity", max_level=4.0, default=0.0)
    axioms_prob = get_noul(answers, "respects_ground_truth", 0.5)

    passed = (
        gen_prob >= 0.55
        and axioms_prob >= 0.50
        and not (ctype == "none" and ctype_conf >= 0.55)
    )

    return {
        "model": DEFAULT_DECISION_MODEL,
        "passed": bool(passed),
        "is_genuine_contradiction": round(gen_prob, 3),
        "contradiction_type": ctype,
        "contradiction_type_confidence": round(ctype_conf, 3),
        "documentary_severity_0_4": round(sev_raw, 2),
        "respects_ground_truth": round(axioms_prob, 3),
    }


def merge_contradiction_pairs_into_graph(
    existing_graph: Dict[str, Any],
    new_pairs: List[Dict[str, Any]]
) -> Dict[str, Any]:
    """
    Merges newly discovered contradiction pairs into investigative_knowledge_graph.json
    without overwriting curated: true records.
    """
    out_graph = copy.deepcopy(existing_graph)
    pairings = out_graph.setdefault("contradiction_pairings", [])

    existing_by_id = {p.get("pairing_id"): p for p in pairings if p.get("pairing_id")}
    next_number = max(
        (int(p["number"]) for p in pairings if isinstance(p.get("number"), int)),
        default=len(pairings),
    ) + 1

    for npair in new_pairs:
        pid = npair.get("pairing_id")
        if not pid:
            continue

        existing = existing_by_id.get(pid)
        if existing and existing.get("curated", False):
            # Never overwrite curated records!
            continue

        enriched = copy.deepcopy(npair)
        if isinstance(enriched.get("pre_fallout"), dict):
            enriched["pre_fallout"].setdefault("quote_id", f"{pid}-PRE")
        if isinstance(enriched.get("post_fallout"), dict):
            enriched["post_fallout"].setdefault("quote_id", f"{pid}-POST")

        if existing:
            # Update existing non-curated record while preserving its display number
            if "number" in existing and "number" not in enriched:
                enriched["number"] = existing["number"]
            existing.update(enriched)
        else:
            if not isinstance(enriched.get("number"), int):
                enriched["number"] = next_number
                next_number += 1
            pairings.append(enriched)
            existing_by_id[pid] = enriched

    # Update stats
    out_graph.setdefault("stats", {})["total_contradiction_pairs"] = len(pairings)
    return out_graph


def build_matrix(
    limit: int = 0,
    episode_ids: Optional[List[str]] = None,
    dry_run: bool = False,
    resume: bool = True,
    api_key: Optional[str] = None,
    use_decisions: bool = True,
    gemini_api_key: Optional[str] = None,
    speaker_filter: Optional[str] = None,
    workers: int = 1,
    max_pairs: int = 1200,
) -> Dict[str, Any]:
    """
    Executes Pass A (Claim Extraction & Hydration via free Mercury-3),
    Pass B (Trajectory Clustering), and Pass C (Gemini Decisions calibrated judge + Mercury-3 editorial notes).
    """
    if not api_key:
        api_key = load_api_key()
    gem_key = (gemini_api_key or load_gemini_api_key() or "").strip() if use_decisions else ""
    spk_filt = (speaker_filter or "").strip().lower()
    spk_slug = re.sub(r"[^a-z0-9]+", "_", spk_filt).strip("_") if spk_filt else ""
    max_workers = max(1, int(workers or 1))

    # Load overlay
    if CANDIDATES_FILE.exists():
        try:
            with open(CANDIDATES_FILE, "r", encoding="utf-8") as f:
                overlay = CandidateOverlay(json.load(f))
        except Exception:
            overlay = CandidateOverlay()
    else:
        overlay = CandidateOverlay()

    CLAIMS_CACHE_DIR.mkdir(parents=True, exist_ok=True)

    ep_files = sorted(p for p in EPISODES_DIR.glob("*.json") if not p.name.endswith(".words.json"))
    if episode_ids:
        target_ids = set(episode_ids)
        ep_files = [f for f in ep_files if f.stem in target_ids]
    elif spk_filt:
        matched_files = []
        for fpath in ep_files:
            tag = fpath.stem
            try:
                with open(fpath, "r", encoding="utf-8") as f:
                    ep_preview = json.load(f)
            except Exception:
                continue
            segs = ep_preview.get("segments", [])
            if any(
                spk_filt in overlay.get_effective_speaker(tag, s.get("speaker", ""), segment_idx=i).lower()
                for i, s in enumerate(segs)
            ):
                matched_files.append(fpath)
        ep_files = matched_files

    if limit > 0:
        ep_files = ep_files[:limit]

    filt_label = f" (speaker_filter='{speaker_filter}', workers={max_workers})" if spk_filt else f" (workers={max_workers})"
    print(f"[*] Processing {len(ep_files)} episodes for Contradiction Matrix{filt_label}...", flush=True)
    all_claims: List[Dict[str, Any]] = []

    # PASS A: Windowed Extraction & Disk Cache
    for ep_idx, ep_file in enumerate(ep_files, 1):
        tag = ep_file.stem
        full_cache_file = CLAIMS_CACHE_DIR / f"{tag}.json"
        cache_file = CLAIMS_CACHE_DIR / f"{tag}__spk_{spk_slug}.json" if spk_slug else full_cache_file

        try:
            with open(ep_file, "r", encoding="utf-8") as f:
                ep_data = json.load(f)
        except Exception:
            continue

        cached_claims = None
        if resume:
            for cand_cache in (full_cache_file, cache_file):
                if cand_cache.exists():
                    try:
                        with open(cand_cache, "r", encoding="utf-8") as cf:
                            cached_claims = json.load(cf).get("claims")
                        if cached_claims is not None:
                            break
                    except Exception:
                        pass

        if cached_claims is not None:
            # Rehydrate with latest CandidateOverlay and disk text!
            hydrated = hydrate_claims_from_disk(tag, ep_data, cached_claims, overlay)
            if spk_filt:
                hydrated = [c for c in hydrated if spk_filt in (c.get("speaker") or "").lower()]
            all_claims.extend(hydrated)
            print(f"  [Pass A {ep_idx}/{len(ep_files)}] {tag}: loaded {len(hydrated)} cached claims.", flush=True)
            continue

        # Extract claims via Mercury-3
        segments = ep_data.get("segments", [])
        for idx, s in enumerate(segments):
            s["_global_idx"] = idx
            s["_effective_speaker"] = overlay.get_effective_speaker(tag, s.get("speaker", ""), segment_idx=idx)

        windows = slice_transcript_windows(segments, max_segments=45, overlap=5)
        if spk_filt:
            windows = [
                w for w in windows
                if any(spk_filt in (s.get("_effective_speaker") or "").lower() for s in w["segments"])
            ]

        raw_extracted_claims: List[Dict[str, Any]] = []
        ep_title = ep_data.get("title", "")
        ep_body = ep_data.get("body", "")

        if api_key and windows:
            if max_workers == 1 or len(windows) == 1:
                for w in windows:
                    p_text = format_window_for_prompt(w, ep_title, ep_body)
                    w_claims = call_mercury_claim_extraction(p_text, api_key)
                    if w_claims:
                        raw_extracted_claims.extend(w_claims)
            else:
                def _run_window(win: Dict[str, Any]) -> List[Dict[str, Any]]:
                    p_text = format_window_for_prompt(win, ep_title, ep_body)
                    return call_mercury_claim_extraction(p_text, api_key) or []

                with ThreadPoolExecutor(max_workers=max_workers) as pool:
                    futs = [pool.submit(_run_window, w) for w in windows]
                    for fut in as_completed(futs):
                        try:
                            w_claims = fut.result()
                            if w_claims:
                                raw_extracted_claims.extend(w_claims)
                        except Exception:
                            pass

        # Cache raw claims
        if not dry_run and raw_extracted_claims:
            atomic_json_write(
                cache_file,
                {"episode_id": tag, "speaker_filter": speaker_filter or None, "claims": raw_extracted_claims},
            )

        # Hydrate
        hydrated = hydrate_claims_from_disk(tag, ep_data, raw_extracted_claims, overlay)
        if spk_filt:
            hydrated = [c for c in hydrated if spk_filt in (c.get("speaker") or "").lower()]
        all_claims.extend(hydrated)
        print(
            f"  [Pass A {ep_idx}/{len(ep_files)}] {tag}: {len(windows)} win -> extracted & hydrated {len(hydrated)} claims.",
            flush=True,
        )

    print(f"[✓] Pass A complete. Total claims pool: {len(all_claims)}", flush=True)

    # PASS B: Trajectory Clustering
    trajectories = group_claims_into_trajectories(all_claims)
    if spk_filt:
        trajectories = {k: v for k, v in trajectories.items() if spk_filt in k[0].lower()}
    print(f"[✓] Pass B complete. Clustered into {len(trajectories)} multi-year trajectories.", flush=True)

    # PASS C: Cross-Examination across ALL dates and ALL topics (Gemini Decisions pre-filter + Mercury-3 notes)
    candidate_pairs = select_all_dates_candidate_pairs(
        all_claims,
        speaker_filter=spk_filt,
        max_pairs=max_pairs,
    )

    print(f"[*] Pass C evaluating {len(candidate_pairs)} all-dates cross-claim candidate pair(s)...", flush=True)

    def _evaluate_pair(item: Tuple[str, str, Dict[str, Any], Dict[str, Any]]) -> Tuple[Optional[Dict[str, Any]], bool]:
        speaker, topic, ca, cb = item
        dec_res = None
        if gem_key:
            dec_res = call_decisions_cross_examination(speaker, topic, ca, cb, api_key=gem_key)
            if dec_res is not None and not dec_res["passed"]:
                return None, True

        eval_res = None
        if api_key:
            eval_res = call_mercury_cross_examination(speaker, topic, ca, cb, api_key)

        mercury_ok = bool(eval_res and eval_res.get("is_contradiction") and eval_res.get("confidence", 0) >= 0.70)
        decisions_only_ok = bool(not api_key and dec_res and dec_res["passed"] and dec_res["is_genuine_contradiction"] >= 0.70)

        if not (mercury_ok or decisions_only_ok):
            return None, False

        pid = generate_pair_id(ca["episode_id"], ca["segment_idx"], cb["episode_id"], cb["segment_idx"])
        final_conf = (
            dec_res["is_genuine_contradiction"]
            if dec_res is not None
            else float((eval_res or {}).get("confidence", 0.8))
        )
        final_type = (
            dec_res["contradiction_type"]
            if (dec_res is not None and dec_res["contradiction_type"] != "none")
            else (eval_res or {}).get("contradiction_type", "factual_reversal")
        )
        pair_record: Dict[str, Any] = {
            "pairing_id": pid,
            "title": (eval_res or {}).get("title") or f"{speaker}: {topic.replace('_', ' ').title()} Reversal",
            "topic_anchor": topic,
            "speaker": speaker,
            "curated": False,
            "contradiction_type": final_type,
            "editorial_notes": (eval_res or {}).get("editorial_notes", ""),
            "confidence": round(float(final_conf), 3),
            "pre_fallout": {
                "episode_tag": ca["episode_id"],
                "date": ca.get("date", ""),
                "start_sec": ca.get("start_sec", 0.0),
                "end_sec": ca.get("end_sec", 0.0),
                "segment_idx": ca.get("segment_idx"),
                "verbatim": ca.get("verbatim_quote", ""),
                "audio_url": ca.get("audio_url", ""),
                "claim_summary": ca.get("claim_summary", "")
            },
            "post_fallout": {
                "episode_tag": cb["episode_id"],
                "date": cb.get("date", ""),
                "start_sec": cb.get("start_sec", 0.0),
                "end_sec": cb.get("end_sec", 0.0),
                "segment_idx": cb.get("segment_idx"),
                "verbatim": cb.get("verbatim_quote", ""),
                "audio_url": cb.get("audio_url", ""),
                "claim_summary": cb.get("claim_summary", "")
            }
        }
        if dec_res is not None:
            pair_record["documentary_severity"] = dec_res["documentary_severity_0_4"]
            pair_record["decision_evaluation"] = dec_res
        return pair_record, False

    discovered_pairs: List[Dict[str, Any]] = []
    decisions_rejected = 0
    if max_workers == 1 or len(candidate_pairs) <= 1:
        for item in candidate_pairs:
            rec, was_rej = _evaluate_pair(item)
            if was_rej:
                decisions_rejected += 1
            elif rec is not None:
                discovered_pairs.append(rec)
                sev_tag = f" sev={rec['documentary_severity']}/4" if "documentary_severity" in rec else ""
                print(
                    f"  [Pass C Contradiction] {rec['pairing_id']}: {rec['title']} ({rec['speaker']}, conf={rec['confidence']:.2f}{sev_tag})",
                    flush=True,
                )
    else:
        with ThreadPoolExecutor(max_workers=max_workers) as pool:
            futs = [pool.submit(_evaluate_pair, item) for item in candidate_pairs]
            done_cnt = 0
            for fut in as_completed(futs):
                done_cnt += 1
                try:
                    rec, was_rej = fut.result()
                except Exception:
                    continue
                if was_rej:
                    decisions_rejected += 1
                elif rec is not None:
                    discovered_pairs.append(rec)
                    sev_tag = f" sev={rec['documentary_severity']}/4" if "documentary_severity" in rec else ""
                    print(
                        f"  [Pass C Contradiction] {rec['pairing_id']}: {rec['title']} ({rec['speaker']}, conf={rec['confidence']:.2f}{sev_tag})",
                        flush=True,
                    )
                if done_cnt % 50 == 0:
                    print(f"  [Pass C progress] {done_cnt}/{len(candidate_pairs)} pairs evaluated ({len(discovered_pairs)} kept, {decisions_rejected} rejected)...", flush=True)

    discovered_pairs.sort(
        key=lambda p: (-float(p.get("documentary_severity", 0.0) or 0.0), -float(p.get("confidence", 0.0) or 0.0))
    )
    if decisions_rejected:
        print(f"[*] Gemini Decisions pre-filter rejected {decisions_rejected} weak/false-positive candidate pair(s).", flush=True)

    # Update knowledge graph & evolution matrix
    if not dry_run:
        # 1. Update claim evolution matrix
        evolution_payload = {
            "version": "1.0",
            "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "total_claims": len(all_claims),
            "total_trajectories": len(trajectories),
            "total_contradictions": len(discovered_pairs),
            "trajectories": [
                {
                    "speaker": spk,
                    "topic_anchor": top,
                    "claim_count": len(tr_claims),
                    "claims": tr_claims
                }
                for (spk, top), tr_claims in trajectories.items()
            ],
            "pairs": discovered_pairs,
            "claims": all_claims,
        }
        atomic_json_write(CLAIM_EVOLUTION_FILE, evolution_payload, create_backup=True)

        # 2. Merge into investigative knowledge graph
        if INVESTIGATIVE_KG_FILE.exists():
            try:
                with open(INVESTIGATIVE_KG_FILE, "r", encoding="utf-8") as kg_f:
                    kg_data = json.load(kg_f)
            except Exception:
                kg_data = {"version": "1.0", "contradiction_pairings": []}
        else:
            kg_data = {"version": "1.0", "contradiction_pairings": []}

        merged_kg = merge_contradiction_pairs_into_graph(kg_data, discovered_pairs)
        atomic_json_write(INVESTIGATIVE_KG_FILE, merged_kg, create_backup=True)
        print(f"[✓] Saved {len(discovered_pairs)} contradiction pairings into {INVESTIGATIVE_KG_FILE}")

    return {
        "total_claims": len(all_claims),
        "total_trajectories": len(trajectories),
        "total_contradictions": len(discovered_pairs)
    }


def main():
    parser = argparse.ArgumentParser(description="Build Contradiction & Evolution Matrix across SpacePipe archive")
    parser.add_argument("--limit", type=int, default=0, help="Limit number of episodes scanned (0 for all)")
    parser.add_argument("--episode-ids", nargs="*", help="Specific episode tags to process")
    parser.add_argument("--dry-run", action="store_true", help="Perform extraction without saving files")
    parser.add_argument("--no-resume", action="store_true", help="Force re-extraction ignoring disk cache")
    parser.add_argument("--no-decisions", action="store_true", help="Skip Gemini Decisions API Pass C pre-filter & severity calibration")
    parser.add_argument("--speaker-filter", type=str, default="", help="Only scan windows/trajectories featuring this speaker substring (e.g. 'Angela')")
    parser.add_argument("--workers", type=int, default=4, help="Parallel worker threads for Mercury-3 & Gemini Decisions API calls (default 4)")
    parser.add_argument("--max-pairs", type=int, default=1200, help="Max top-ranked all-dates candidate pairs to evaluate in Pass C (default 1200)")
    args = parser.parse_args()

    res = build_matrix(
        limit=args.limit,
        episode_ids=args.episode_ids,
        dry_run=args.dry_run,
        resume=not args.no_resume,
        use_decisions=not args.no_decisions,
        speaker_filter=args.speaker_filter or None,
        workers=args.workers,
        max_pairs=args.max_pairs,
    )
    print(f"[✓] Done. Extracted {res['total_claims']} claims. Discovered {res['total_contradictions']} contradiction pairs.")


if __name__ == "__main__":
    main()
