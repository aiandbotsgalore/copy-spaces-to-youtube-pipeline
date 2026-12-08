#!/usr/bin/env python3
"""
extract_investigative_claims.py - Automated Claim & Contradiction Extractor

Analyzes Twitter Space transcripts using verified AI models (Cohere v2,
Google AI Pro via Antigravity CLI, Inception Labs Mercury-3, or OpenRouter)
to extract high-value factual statements, timeline commitments, denials,
and contradiction candidates.

Appends verified claims into public/transcripts/investigative_knowledge_graph.json
and optionally syncs them directly to Qdrant Cloud.
"""

import os
import sys
import json
import re
import shutil
import argparse
import subprocess
import urllib.request
import urllib.error
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from gemini_decisions_client import (
    DEFAULT_DECISION_MODEL,
    build_input_blocks,
    call_gemini_decisions,
    get_choice,
    get_noul,
    get_score,
    load_gemini_api_key,
    slice_remote_audio_snippet,
)

CONDUCT_PILLAR_LABELS: Dict[str, str] = {
    "trust_establishment": "Trust Establishment",
    "info_accumulation": "Info Accumulation & Recording",
    "confidentiality_contradiction": "Confidentiality & Standards Contradiction",
    "disclosure_or_threat": "Disclosure or Threat to Disclose",
    "human_consequences": "Human Consequences & Witness Accounts",
    "larger_pattern": "Recurring Pattern Across Relationships",
    "unrelated_or_drift": "Unrelated / Narrative Drift",
}


def load_env_local(repo_root: Path):
    """Loads environment variables from .env.local and .env if present."""
    for fname in [".env.local", ".env"]:
        env_file = repo_root / fname
        if env_file.exists():
            with open(env_file, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        if k.strip() not in os.environ:
                            os.environ[k.strip()] = v.strip().strip('"').strip("'")


def find_agy_cli() -> Optional[str]:
    """Locates the Antigravity CLI (agy) binary on PATH or in local AppData."""
    agy_on_path = shutil.which("agy")
    if agy_on_path:
        return agy_on_path
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        p = Path(local_app_data) / "agy" / "bin" / "agy.exe"
        if p.exists():
            return str(p)
    return None


def clean_json_response(content: str) -> Dict[str, Any]:
    """Strips markdown code fences and parses JSON object."""
    trimmed = content.strip()
    if "```" in trimmed:
        m = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", trimmed)
        if m:
            trimmed = m.group(1).strip()
    return json.loads(trimmed)


def call_cohere_extraction(system_prompt: str, user_prompt: str) -> Dict[str, Any]:
    """Extracts claims using Cohere v2 Chat API (command-a-03-2025)."""
    key = os.environ.get("COHERE_API_KEY")
    if not key:
        raise ValueError("COHERE_API_KEY not found in environment")
    url = "https://api.cohere.com/v2/chat"
    headers = {
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json"
    }
    payload = {
        "model": "command-a-03-2025",
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt}
        ],
        "temperature": 0.2
    }
    print("[*] Extracting claims with Cohere (command-a-03-2025)...")
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=120) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        content_items = data.get("message", {}).get("content", [])
        text = "".join(c.get("text", "") for c in content_items if isinstance(c, dict)).strip()
        return clean_json_response(text)


def call_agy_extraction(system_prompt: str, user_prompt: str) -> Dict[str, Any]:
    """Extracts claims using Google AI Pro plan via Antigravity CLI (gemini-3.8-flash-high)."""
    agy_bin = find_agy_cli()
    if not agy_bin:
        raise ValueError("Antigravity CLI (agy) not found on PATH or LocalAppData")
    combined_prompt = f"{system_prompt}\n\n{user_prompt}"
    # Bound input size to protect CLI limits
    if len(combined_prompt) > 25000:
        combined_prompt = combined_prompt[:25000]
    cmd = [
        agy_bin,
        "-p", combined_prompt,
        "--model", "gemini-3.8-flash-high",
        "--output-format", "json",
        "--disable-slash-commands"
    ]
    print("[*] Extracting claims with Gemini (gemini-3.8-flash-high) via Google AI Pro CLI...")
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    if res.returncode != 0:
        raise RuntimeError(f"Antigravity CLI failed (exit {res.returncode}): {res.stderr[:200]}")
    data = json.loads(res.stdout)
    raw_text = data.get("response", "")
    return clean_json_response(raw_text)


def call_inception_extraction(system_prompt: str, user_prompt: str) -> Dict[str, Any]:
    """Extracts claims using Inception Labs (mercury-3) via OpenAI-compatible endpoint."""
    key = os.environ.get("INCEPTION_API_KEY") or os.environ.get("DIRECTOR_API_KEY")
    if not key:
        raise ValueError("INCEPTION_API_KEY not found in environment")
    base_url = os.environ.get("INCEPTION_BASE_URL", "https://api.inceptionlabs.ai/v1").rstrip("/")
    url = f"{base_url}/chat/completions"
    headers = {
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json"
    }
    payload = {
        "model": "mercury-3",
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt}
        ],
        "temperature": 0.5,
        "reasoning_effort": "low",
        "max_completion_tokens": 8192
    }
    print("[*] Extracting claims with Inception Labs (mercury-3)...")
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=90) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        content = data["choices"][0]["message"]["content"]
        return clean_json_response(content)


def call_openrouter_extraction(system_prompt: str, user_prompt: str) -> Dict[str, Any]:
    """Extracts claims using OpenRouter."""
    key = os.environ.get("OPENROUTER_API_KEY")
    if not key:
        raise ValueError("OPENROUTER_API_KEY not found in environment")
    url = "https://openrouter.ai/api/v1/chat/completions"
    headers = {
        "Authorization": f"Bearer {key}",
        "Content-Type": "application/json"
    }
    payload = {
        "model": "google/gemini-2.5-flash",
        "messages": [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt}
        ],
        "temperature": 0.2,
        "max_tokens": 4096
    }
    print("[*] Extracting claims with OpenRouter...")
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=90) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        content = data["choices"][0]["message"]["content"]
        return clean_json_response(content)


def call_investigative_extraction(system_prompt: str, user_prompt: str, provider: str = "auto") -> Dict[str, Any]:
    """Unified dispatcher for investigative claim extraction supporting user-selected providers."""
    p_norm = (provider or "auto").strip().lower()

    if p_norm == "cohere":
        return call_cohere_extraction(system_prompt, user_prompt)
    elif p_norm in ("agy", "gemini"):
        return call_agy_extraction(system_prompt, user_prompt)
    elif p_norm in ("inception", "mercury"):
        return call_inception_extraction(system_prompt, user_prompt)
    elif p_norm == "openrouter":
        return call_openrouter_extraction(system_prompt, user_prompt)

    # 'auto' mode: try Inception Labs Mercury-3 (free trial, fast) -> Cohere -> Google AI Pro CLI -> OpenRouter
    errors = []
    if os.environ.get("INCEPTION_API_KEY") or os.environ.get("DIRECTOR_API_KEY"):
        try:
            return call_inception_extraction(system_prompt, user_prompt)
        except Exception as e:
            errors.append(f"Inception error: {e}")

    if os.environ.get("COHERE_API_KEY"):
        try:
            return call_cohere_extraction(system_prompt, user_prompt)
        except Exception as e:
            errors.append(f"Cohere error: {e}")

    if find_agy_cli():
        try:
            return call_agy_extraction(system_prompt, user_prompt)
        except Exception as e:
            errors.append(f"Agy CLI error: {e}")

    if os.environ.get("OPENROUTER_API_KEY"):
        try:
            return call_openrouter_extraction(system_prompt, user_prompt)
        except Exception as e:
            errors.append(f"OpenRouter error: {e}")

    raise RuntimeError(f"No available AI provider succeeded for claim extraction. Details: {'; '.join(errors)}")


def _parse_hhmmss_to_seconds(ts: str) -> Optional[float]:
    raw = str(ts or "").strip()
    parts = re.findall(r"\d+", raw)
    if len(parts) == 3:
        return float(int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2]))
    if len(parts) == 2:
        return float(int(parts[0]) * 60 + int(parts[1]))
    return None


def _locate_quote_window(
    quote: str,
    time_window: str,
    segments: List[Dict[str, Any]],
) -> Tuple[Optional[float], Optional[float], str]:
    """Matches an extracted quote back to real transcript segments for exact timestamps and context."""
    q_norm = re.sub(r"[^a-z0-9\s]", "", (quote or "").lower()).strip()
    q_words = [w for w in q_norm.split() if len(w) > 2]
    hint_sec = _parse_hhmmss_to_seconds(time_window)

    best_idx: Optional[int] = None
    best_score = 0.0

    for idx, seg in enumerate(segments):
        txt = str(seg.get("text") or "").strip()
        if not txt:
            continue
        t_norm = re.sub(r"[^a-z0-9\s]", "", txt.lower())
        if q_norm and len(q_norm) >= 16 and (q_norm in t_norm or t_norm in q_norm):
            score = 1.0
        elif q_words:
            t_set = set(t_norm.split())
            overlap = sum(1 for w in q_words if w in t_set) / len(q_words)
            score = overlap
        else:
            score = 0.0

        if hint_sec is not None and score > 0.25:
            dist = abs(float(seg.get("start", 0.0) or 0.0) - hint_sec)
            if dist <= 45.0:
                score += 0.20

        if score > best_score:
            best_score = score
            best_idx = idx

    if best_idx is None or best_score < 0.30:
        if hint_sec is not None:
            for idx, seg in enumerate(segments):
                if float(seg.get("start", 0.0) or 0.0) >= hint_sec - 5.0:
                    best_idx = idx
                    break

    if best_idx is None:
        return hint_sec, (hint_sec + 20.0 if hint_sec is not None else None), ""

    seg = segments[best_idx]
    st = float(seg.get("start", 0.0) or 0.0)
    en = float(seg.get("end", st + 15.0) or (st + 15.0))
    # Include 2 surrounding turns for context so Decisions API can judge sarcasm/attribution
    lo = max(0, best_idx - 2)
    hi = min(len(segments), best_idx + 3)
    ctx_lines = [
        f"[{int(s.get('start', 0))}s] {s.get('speaker', 'Speaker')}: {str(s.get('text', '')).strip()}"
        for s in segments[lo:hi]
        if str(s.get("text") or "").strip()
    ]
    return st, max(en, st + 6.0), "\n".join(ctx_lines)


def triage_claim_with_decisions(
    claim: Dict[str, Any],
    *,
    surrounding_context: str = "",
    audio_bytes: Optional[bytes] = None,
    api_key: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Evaluates an extracted documentary claim with Google's Gemini Decisions API (gemini-decision-1),
    enforcing THE PAPER TRAIL Mandatory Narrative Focus Directive with calibrated probabilities.
    """
    key = (api_key or load_gemini_api_key() or "").strip()
    if not key:
        return None

    text_payload = (
        f"THE PAPER TRAIL — Documentary Archival Claim Triage\n"
        f"Episode: {claim.get('episode_title', '')} ({claim.get('date', '')})\n"
        f"Attributed Speaker: {claim.get('speaker', 'Unknown')}\n"
        f"Candidate Quote: \"{claim.get('exact_quote', '')}\"\n"
        f"Analyst Note: {claim.get('why_it_matters', '')}\n"
    )
    if surrounding_context:
        text_payload += f"\nSurrounding Transcript Context:\n{surrounding_context}\n"

    questions: Dict[str, Dict[str, Any]] = {
        "conduct_pillar": {
            "type": "choice",
            "instructions": (
                "Which core investigative pillar of THE PAPER TRAIL (investigating Angela Maggard's documented conduct) "
                "does this recording primarily illuminate?"
            ),
            "criteria": {
                "trust_establishment": "How Angela presented herself, built trust, or became someone vulnerable people confided in.",
                "info_accumulation": "What Angela said about recording, monitoring, documenting, collecting, or retaining personal information.",
                "confidentiality_contradiction": "Angela's statements about protecting people, confidentiality, or accountability that may conflict with her conduct.",
                "disclosure_or_threat": "Documented instances of disclosing, threatening to disclose, or weaponizing private information.",
                "human_consequences": "Firsthand accounts of consequences experienced by former friends, survivors, or affected individuals.",
                "larger_pattern": "Recurring behaviors, similarities, or patterns across multiple relationships or events involving Angela.",
                "unrelated_or_drift": "Unrelated Space banter, interpersonal drama centered on Logan's friendship/relationship, or off-topic chatter.",
            },
        },
        "is_angela_conduct_focus": {
            "type": "noul",
            "instructions": (
                "Does this recording directly illuminate Angela Maggard's documented conduct, statements, contradictions, "
                "or their human consequences—even for an audience not invested in Logan's personal friendship?"
            ),
            "criteria": {
                "true_description": "Directly reveals consequential conduct, statements, or patterns involving Angela Maggard or affected witnesses.",
                "false_description": "Centered on Logan's friendship breakdown, relationship arguments, self-defense rebuttal, or unrelated Space banter.",
            },
        },
        "literal_not_sarcasm": {
            "type": "noul",
            "instructions": (
                "Listening to the vocal tone (if audio is attached) and reading the surrounding context, "
                "is this a serious, literal statement rather than sarcasm, joking, or reading someone else's quote?"
            ),
            "criteria": {
                "true_description": "Serious, literal assertion, promise, admission, or firsthand account by the speaker.",
                "false_description": "Sarcastic joke, obvious banter, hyperbole, or quoting another person out of context.",
            },
        },
        "archival_strength": {
            "type": "score",
            "instructions": (
                "Rate how strong, clear, self-contained, and dramatically compelling this recording is as archival audio "
                "for an audio-only investigative documentary."
            ),
            "criteria": [
                "Unusable: garbled, fragmented, off-topic, or requires heavy explanation to understand.",
                "Weak: minor background detail with low dramatic or factual value.",
                "Useful supporting context: clear statement that supports a broader point.",
                "Strong archival clip: clear, memorable, self-contained revelation or contradiction.",
                "Centerpiece documentary tape: unmistakable, gripping, high-impact primary recording.",
            ],
        },
        "speaker_bleed_risk": {
            "type": "noul",
            "instructions": (
                "Does the audio or surrounding dialogue indicate crosstalk, speaker-label bleed, or attribution ambiguity "
                "(such as confusion between Angela and Sav, or multiple voices talking over each other)?"
            ),
            "criteria": {
                "true_description": "Overlapping voices, abrupt speaker confusion, or ambiguous attribution requiring human verification.",
                "false_description": "Single clear speaker cleanly matching the attributed label.",
            },
        },
    }

    blocks = build_input_blocks(text_payload, audio_bytes=audio_bytes)
    answers = call_gemini_decisions(blocks, questions, api_key=key)
    if not answers:
        return None

    pillar_key, pillar_conf = get_choice(answers, "conduct_pillar", "unrelated_or_drift")
    focus_prob = get_noul(answers, "is_angela_conduct_focus", 0.5)
    literal_prob = get_noul(answers, "literal_not_sarcasm", 0.5)
    arch_raw, arch_norm = get_score(answers, "archival_strength", max_level=4.0, default=2.0)
    bleed_prob = get_noul(answers, "speaker_bleed_risk", 0.2)

    is_drift = (focus_prob < 0.40) or (pillar_key == "unrelated_or_drift" and pillar_conf >= 0.50)
    is_sarcasm = literal_prob < 0.35

    raw_01 = (0.45 * arch_norm) + (0.30 * focus_prob) + (0.15 * literal_prob) + (0.10 * (1.0 - bleed_prob))
    if is_drift:
        raw_01 *= 0.45
    if is_sarcasm:
        raw_01 *= 0.50
    priority_score = round(min(10.0, max(1.0, 1.0 + raw_01 * 9.0)), 1)

    return {
        "model": DEFAULT_DECISION_MODEL,
        "audio_verified": bool(audio_bytes),
        "conduct_pillar": pillar_key,
        "conduct_pillar_label": CONDUCT_PILLAR_LABELS.get(pillar_key, pillar_key),
        "conduct_pillar_confidence": round(pillar_conf, 3),
        "is_angela_conduct_focus": round(focus_prob, 3),
        "literal_not_sarcasm": round(literal_prob, 3),
        "archival_strength_0_4": round(arch_raw, 2),
        "speaker_bleed_risk": round(bleed_prob, 3),
        "narrative_drift": bool(is_drift),
        "sarcasm_flagged": bool(is_sarcasm),
        "archival_priority_score": priority_score,
    }


def extract_claims_from_episode(
    ep_path: Path,
    provider: str = "auto",
    *,
    use_decisions: bool = True,
    use_audio: bool = True,
    include_drift: bool = False,
) -> List[Dict[str, Any]]:
    """Runs extraction + optional Gemini Decisions audio+text triage on a single episode JSON."""
    with open(ep_path, "r", encoding="utf-8") as f:
        ep_data = json.load(f)

    tag = ep_data.get("release_tag") or ep_path.stem
    title = ep_data.get("title", tag)
    date_str = ep_data.get("published_at", "")[:10]
    audio_url = str(ep_data.get("audio_url") or ep_data.get("metadata", {}).get("audio_url") or "").strip()
    segments = ep_data.get("segments", [])

    if not segments:
        print(f"[-] No segments found in {ep_path.name}")
        return []

    # Build compressed transcript representation
    lines = []
    for s in segments:
        sec = int(s.get("start", 0))
        m, sec_rem = divmod(sec, 60)
        h, m = divmod(m, 60)
        ts = f"{h:02d}:{m:02d}:{sec_rem:02d}"
        spk = s.get("speaker", "Speaker")
        txt = s.get("text", "").strip()
        if txt:
            lines.append(f"[{ts}] {spk}: {txt}")

    dialogue_text = "\n".join(lines)
    # If transcript is massive, sample high-signal turns
    if len(dialogue_text) > 400000:
        dialogue_text = dialogue_text[:400000] + "\n...[Transcript continues]..."

    system_prompt = (
        "You are an investigative documentary researcher working on THE PAPER TRAIL.\n"
        "The documentary's central subject is Angela Maggard's documented conduct—NOT interpersonal friendship drama centered on Logan.\n"
        "Extract the top 3 to 10 most consequential, testable statements, promises, admissions, denials, or witness accounts illuminating:\n"
        "- How Angela built trust or encouraged confidences (especially with vulnerable people/survivors)\n"
        "- Recording, monitoring, documenting, collecting, or retaining private information\n"
        "- Statements about confidentiality, protecting people, or accountability standards\n"
        "- Disclosing, threatening to disclose, or using private information during conflict\n"
        "- Firsthand human consequences described by affected individuals\n"
        "\n"
        "STRICT INVESTIGATIVE RULES:\n"
        "1. FILTER OUT BANTER & DRIFT: Discard jokes, sarcasm, unrelated Space chatter, and personal friendship arguments that do not reveal consequential conduct by Angela.\n"
        "2. VERBATIM ACCURACY: The 'exact_quote' field must be an exact substring from the spoken dialogue. Preserve original speaker labels faithfully.\n"
        "3. CATEGORIES: Choose strictly from: 'Trust & Confidences', 'Recording & Info Collection', 'Confidentiality & Accountability', 'Disclosure & Threats', 'Human Consequences', 'Alibi & Timeline', 'General Admission'.\n"
        "4. CONTRADICTION RISK: Mark contradiction_candidate=true if this statement could conflict with Angela's other recorded statements or actions.\n"
        "\n"
        "OUTPUT FORMAT: Return ONLY a valid JSON object with a single 'claims' array of objects:\n"
        "{\n"
        "  \"claims\": [\n"
        "    {\n"
        "      \"speaker\": \"Speaker Name\",\n"
        "      \"exact_quote\": \"verbatim quote here\",\n"
        "      \"category\": \"Category Name\",\n"
        "      \"why_it_matters\": \"1-2 sentence forensic explanation of why this recording is significant.\",\n"
        "      \"contradiction_candidate\": true,\n"
        "      \"time_window\": \"HH:MM:SS\"\n"
        "    }\n"
        "  ]\n"
        "}"
    )

    user_prompt = f"Episode Tag: {tag}\nTitle: {title}\nDate: {date_str}\n\nTRANSCRIPT:\n{dialogue_text}"

    print(f"[*] Analyzing '{title}' ({len(segments)} turns) with AI provider '{provider}'...")
    result = call_investigative_extraction(system_prompt, user_prompt, provider=provider)

    extracted = result.get("claims", [])
    print(f"[✓] Extracted {len(extracted)} candidate claim(s).")

    # Format for knowledge graph
    formatted_quotes = []
    is_post = date_str >= "2026-09-01" if date_str else False
    fallout_status = "POST-FALLOUT" if is_post else "PRE-FALLOUT"
    gem_key = load_gemini_api_key() if use_decisions else ""
    if use_decisions and gem_key and extracted:
        print(f"[*] Triaging {len(extracted)} claim(s) with Gemini Decisions ({DEFAULT_DECISION_MODEL}, audio={'on' if (use_audio and audio_url) else 'off'})...")

    kept_quotes = []
    filtered_drift = 0
    filtered_sarcasm = 0

    ep_max_end = max((float(s.get("end", 0.0) or 0.0) for s in segments), default=0.0)
    for c in extracted:
        quote_str = str(c.get("exact_quote") or "").strip()
        tw = str(c.get("time_window") or "").strip()
        st_sec, en_sec, ctx_text = _locate_quote_window(quote_str, tw, segments)
        item: Dict[str, Any] = {
            "speaker": c.get("speaker", "Unknown"),
            "date": date_str,
            "episode_title": title,
            "release_tag": tag,
            "exact_quote": quote_str,
            "category": c.get("category", "General Admission"),
            "target": c.get("speaker", "General"),
            "why_it_matters": c.get("why_it_matters", ""),
            "pre_or_post_fallout": fallout_status,
            "contradiction_candidate": bool(c.get("contradiction_candidate", False)),
            "time_window": tw,
        }
        if st_sec is not None:
            item["start_sec"] = round(st_sec, 2)
        if en_sec is not None:
            item["end_sec"] = round(en_sec, 2)

        if use_decisions and gem_key:
            audio_bytes = None
            if use_audio and audio_url and st_sec is not None and en_sec is not None:
                audio_bytes = slice_remote_audio_snippet(
                    audio_url, st_sec, en_sec, episode_duration_sec=ep_max_end or None
                )
            triage = triage_claim_with_decisions(
                item,
                surrounding_context=ctx_text,
                audio_bytes=audio_bytes,
                api_key=gem_key,
            )
            if triage:
                item["decision_triage"] = triage
                item["conduct_pillar"] = triage["conduct_pillar"]
                item["archival_priority_score"] = triage["archival_priority_score"]
                item["narrative_drift"] = triage["narrative_drift"]
                print(
                    f"  [Triage] {triage['archival_priority_score']:4.1f}/10 | pillar={triage['conduct_pillar']} "
                    f"| focus={triage['is_angela_conduct_focus']:.2f} literal={triage['literal_not_sarcasm']:.2f} "
                    f"arch={triage['archival_strength_0_4']}/4 bleed={triage['speaker_bleed_risk']:.2f} "
                    f"{'[audio+text]' if triage['audio_verified'] else '[text]'} | {item['speaker']}: \"{quote_str[:70]}\""
                )
                if triage["sarcasm_flagged"] and not include_drift:
                    filtered_sarcasm += 1
                    continue
                if triage["narrative_drift"] and not include_drift:
                    filtered_drift += 1
                    continue

        kept_quotes.append(item)

    if use_decisions and gem_key:
        kept_quotes.sort(key=lambda x: -float(x.get("archival_priority_score", 0.0) or 0.0))
        if filtered_drift or filtered_sarcasm:
            print(f"[*] Decisions triage filtered out {filtered_drift} narrative-drift and {filtered_sarcasm} sarcasm/banter candidate(s).")

    return kept_quotes


def append_to_knowledge_graph(new_claims: List[Dict[str, Any]], graph_path: Path):
    """Appends new claims to the knowledge graph JSON safely."""
    if not graph_path.exists():
        print(f"[!] Knowledge graph not found at {graph_path}")
        return

    with open(graph_path, "r", encoding="utf-8") as f:
        graph = json.load(f)

    existing_quotes = graph.get("quotes", [])
    existing_texts = {q.get("exact_quote", "").strip().lower() for q in existing_quotes}

    highest_id = 0
    for q in existing_quotes:
        qid = q.get("quote_id", "")
        if qid.startswith("AQ-"):
            try:
                num = int(qid.split("-")[1])
                highest_id = max(highest_id, num)
            except ValueError:
                pass

    added = 0
    for claim in new_claims:
        q_text = claim["exact_quote"].strip().lower()
        if q_text and q_text not in existing_texts:
            highest_id += 1
            claim["quote_id"] = f"AQ-{highest_id:04d}"
            existing_quotes.append(claim)
            existing_texts.add(q_text)
            added += 1

    graph["quotes"] = existing_quotes
    graph["stats"]["total_curated_quotes"] = len(existing_quotes)

    with open(graph_path, "w", encoding="utf-8") as f:
        json.dump(graph, f, indent=2)

    print(f"[✓] Added {added} new claims to {graph_path.name} (Total: {len(existing_quotes)})")


def main():
    parser = argparse.ArgumentParser(description="Extract investigative claims from episode transcripts.")
    parser.add_argument("--episode", type=str, help="Specific episode release tag or JSON filename")
    parser.add_argument("--provider", choices=["auto", "cohere", "agy", "gemini", "inception", "mercury", "openrouter"], default="auto", help="AI provider for claim extraction (default: auto)")
    parser.add_argument("--dry-run", action="store_true", help="Extract & triage claims without writing to investigative_knowledge_graph.json")
    parser.add_argument("--no-decisions", action="store_true", help="Skip Gemini Decisions API triage gate")
    parser.add_argument("--no-audio", action="store_true", help="Skip FFmpeg audio snippet attachment during Decisions triage")
    parser.add_argument("--include-drift", action="store_true", help="Include flagged narrative-drift / sarcasm items in output for review")
    parser.add_argument("--sync-qdrant", action="store_true", help="Automatically sync to Qdrant Cloud after extraction")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    load_env_local(repo_root)
    graph_path = repo_root / "public" / "transcripts" / "investigative_knowledge_graph.json"

    if args.episode:
        ep_name = args.episode if args.episode.endswith(".json") else f"{args.episode}.json"
        ep_path = repo_root / "public" / "transcripts" / "episodes" / ep_name
        if not ep_path.exists():
            print(f"[!] Episode file not found: {ep_path}")
            sys.exit(1)
        claims = extract_claims_from_episode(
            ep_path,
            provider=args.provider,
            use_decisions=not args.no_decisions,
            use_audio=not args.no_audio,
            include_drift=args.include_drift,
        )
        if claims and not args.dry_run:
            append_to_knowledge_graph(claims, graph_path)
        elif args.dry_run:
            print(f"\n[✓] Dry run complete: {len(claims)} high-signal claim(s) kept (no files modified).")
    else:
        print("[*] No episode specified. Usage: python scripts/extract_investigative_claims.py --episode <tag> [--provider <choice>] [--dry-run] [--sync-qdrant]")
        sys.exit(0)

    if args.sync_qdrant:
        print("\n[*] Triggering Qdrant Cloud synchronization...")
        sync_script = repo_root / "scripts" / "sync_qdrant_transcripts.py"
        subprocess.run([sys.executable, str(sync_script), "--quotes-only"])


if __name__ == "__main__":
    main()
