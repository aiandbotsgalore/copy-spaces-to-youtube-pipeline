#!/usr/bin/env python3
"""
scripts/youtube_content_filter.py

Content safety filter for YouTube Podcasts RSS feeds (podcast.xml and clips.xml).
Blocks any episode or highlight clip whose YouTube-bound text (title, description,
summary, highlight note, transcript quote, or keywords) contains sexually explicit
language, nudity/pornography references, or explicit anatomical/sexual-act slang
so YouTube Podcasts never auto-ingests policy-violating content onto the channel.

Items filtered here remain preserved in podcast_archive.xml and
public/clips/clips_catalog.json for private/local archive browsing; they are
only held back from YouTube-bound RSS feeds.
"""

from __future__ import annotations

import os
import re
import unicodedata
from typing import List, Tuple

# Benign proper nouns and non-sexual phrases masked BEFORE explicit-term checks
# so ordinary titles (e.g. "Philip K. Dick", "breast cancer", "oral history")
# are never falsely excluded.
_SAFE_CONTEXT_PATTERNS: Tuple[re.Pattern[str], ...] = (
    # Author / proper names containing "Dick" or benign handles ending in ".xxx"
    re.compile(r"\bphilip\s+k\.?\s+dick\b", re.IGNORECASE),
    re.compile(r"\bmob[yi]\s+dick\b", re.IGNORECASE),
    re.compile(r"\bdick\s+(?:williamson|cheney|tracy|van\s+dyke|clark|nixon|cavett|butt?kus|wolf)\b", re.IGNORECASE),
    re.compile(r"\bandy\s+dick\b", re.IGNORECASE),
    re.compile(r"\bcaptain[\s_]+loki\.?\s*xxx\b", re.IGNORECASE),
    # Medical / culinary / non-sexual idioms
    re.compile(r"\b(?:chicken|turkey|duck)\s+breasts?\b", re.IGNORECASE),
    re.compile(r"\bbreast\s+(?:cancer|feeding|feed|milk)\b", re.IGNORECASE),
    re.compile(r"\boral\s+(?:history|tradition|exam|hygiene|surgery|argument|arguments|testimony|report)\b", re.IGNORECASE),
    re.compile(r"\b(?:comic|gaza|vegas|las\s+vegas|sunset|power|test|magnetic|weather)\s+strip\b", re.IGNORECASE),
    re.compile(r"\bstrip\s+(?:mall|mining|mine|search|club\s+sandwich)\b", re.IGNORECASE),
    re.compile(r"\bhump\s*day\b", re.IGNORECASE),
    re.compile(r"\bbeach\s+balls?\b", re.IGNORECASE),
    re.compile(r"\bhaving\s+balls\b", re.IGNORECASE),
    re.compile(r"\bsex(?:ism|ist|ists)\b", re.IGNORECASE),
    re.compile(r"\bunisex\b", re.IGNORECASE),
)

# Explicit patterns checked against normalized titles.
# Each entry is (label, compiled_regex).
_EXPLICIT_PATTERNS: Tuple[Tuple[str, re.Pattern[str]], ...] = (
    # Direct sexual / adult / pornography / NSFW tags
    ("sex", re.compile(
        r"\b(?:sex|sexy|sexual|sexually|sexuality|sexting|sext|sexts|cybersex|"
        r"group\s+sex|oral\s+sex|oral\s+pleasure|phone\s+sex|sex\s+magic(?:k)?|"
        r"sex\s+cults?|sex\s+robots?|sex\s+maze|sex\s+crimes?|sex\s+change|"
        r"sex\s+work(?:er|ers)?|sex\s+tape|sex\s+toy(?:s)?|sex\s+shop)\b",
        re.IGNORECASE,
    )),
    ("pornography", re.compile(
        r"\b(?:porn|porno|pornography|pornographic|pornhub|xvideos|xnxx|brazzers|"
        r"hentai|ecchi|tentacle\s+porn|onlyfans|only\s+fans|chaturbate|camgirl|camboy|"
        r"cam\s+girl|cam\s+boy|playboy|hustler|brazzer)\b",
        re.IGNORECASE,
    )),
    ("nsfw_adult_rating", re.compile(
        r"(?:\bnsfw\b|\bxxx\b|\bx\s*rated\b|\badults?\s+only\b|(?<![a-z0-9])18\+(?![a-z0-9]))",
        re.IGNORECASE,
    )),
    ("erotica_smut", re.compile(
        r"\b(?:erotic|erotica|homoerotic|autoerotic|smut|smutty|lewd|raunchy|"
        r"horny|aroused|arousal|wet\s+dreams?)\b",
        re.IGNORECASE,
    )),
    # Nudity & sexualized attire
    ("nudity", re.compile(
        r"\b(?:nude|nudes|nudity|naked|topless|bottomless|panties|lingerie|"
        r"thong|thongs|g\s*string|pants\s+down|cleavage|upskirt|camel\s*toe|"
        r"flashing\s+(?:boobs|tits|breasts|her|him))\b",
        re.IGNORECASE,
    )),
    # Explicit sexual acts & fetishes
    ("sexual_acts", re.compile(
        r"\b(?:orgasm|orgasms|orgy|orgies|threesome|threesomes|foursome|foursomes|"
        r"gangbang|gang\s+bang|blowjob|blowjobs|blow\s+job|handjob|handjobs|hand\s+job|"
        r"rimjob|rimjobs|rim\s+job|footjob|foot\s+job|titjob|tit\s+job|titty\s+fuck|"
        r"deepthroat|deep\s+throat|bukkake|creampie|cream\s+pie|cunnilingus|fellatio|"
        r"sodomy|analingus|pegging|fisting|scissoring|motorboat(?:ing|ed|s)?|"
        r"masturbat(?:e|es|ed|ing|ion)|jack\s+off|jacking\s+off|jerk\s+off|jerking\s+off|"
        r"wank(?:er|ers|ing)?|fap(?:ping)?|cum|cumming|cumshot|cumshots|jizz|ejaculat(?:e|ed|es|ing|ion)|"
        r"semen|sperm|squirt(?:ing)?|intercourse|coitus|fornicat(?:e|ed|ing|ion)|"
        r"casting\s+couch|glory\s*holes?|happy\s+ending|dry\s+hump(?:ing)?)\b",
        re.IGNORECASE,
    )),
    ("anal_explicit", re.compile(
        r"\b(?:anal|anus|butthole|buttholes|butt\s+holes?|butt\s*plugs?|butt\s+buddies|"
        r"in\s+the\s+butt|eat\s+ass|eating\s+ass|ass\s+eating)\b",
        re.IGNORECASE,
    )),
    ("kink_fetish", re.compile(
        r"\b(?:fetish|fetishes|bdsm|bondage|dominatrix|femdom|kinky|kinks|"
        r"cuckold|cuckolding|swinger|swingers|incest|bestiality|zoophilia|"
        r"voyeur(?:ism)?|exhibitionist|exhibitionism)\b",
        re.IGNORECASE,
    )),
    # Explicit genitalia & sexualized anatomy
    ("explicit_anatomy", re.compile(
        r"\b(?:penis|penises|phallus|phallic|cock|cocks|cockblock(?:ed|ing|s)?|"
        r"dick|dicks|dick\s*pics?|dong|dongs|schlong|wiener|wieners|weiner|weiners|chode|"
        r"boner|boners|erection|erections|hard\s+on|vagina|vaginas|vulva|clit|clitoris|"
        r"labia|pussy|pussies|pocket\s+pussy|cunt|cunts|twat|twats|coochie|"
        r"boob|boobs|boobies|tits|titty|titties|nipple|nipples|areola|areolas|"
        r"testicle|testicles|scrotum|foreskin|ballsack|ball\s+sack|nutsack|nut\s+sack|"
        r"blue\s+balls|ball\s+shaver|sized\s+balls|suck\s+my\s+balls|"
        r"crotch|genital|genitals|genitalia|pubic|circumcis(?:e|ed|ing|ion))\b",
        re.IGNORECASE,
    )),
    # Sex toys
    ("sex_toys", re.compile(
        r"\b(?:dildo|dildos|vibrator|vibrators|fleshlight|fleshlights|sex\s+doll|sex\s+dolls)\b",
        re.IGNORECASE,
    )),
    # Sex work / adult entertainment venues
    ("sex_work", re.compile(
        r"\b(?:whorehouse|whorehouses|whore\s+houses?|whore|whores|"
        r"slut|sluts|slutty|hooker|hookers|prostitut(?:e|es|ion)|brothel|brothels|"
        r"bordello|strip\s+clubs?|striptease|strip\s+tease|stripper|strippers|"
        r"lap\s+dances?|peep\s+shows?|pimping\s+out|pimp\s+out)\b",
        re.IGNORECASE,
    )),
    # Explicit sexualized phrases using profanity or slang
    ("explicit_phrases", re.compile(
        r"\b(?:suck(?:ing|s|ed)?\s+(?:my\s+|a\s+|his\s+|their\s+|mad\s+|big\s+)?(?:dick|dicks|cock|cocks|balls)|"
        r"eat(?:ing|s)?\s+(?:my\s+|her\s+)?pussy|"
        r"slob\s+on\s+my\s+knob|"
        r"fuck(?:ing)?\s+(?:me|her|him|a\s+football|my\s+wife|my\s+husband))\b",
        re.IGNORECASE,
    )),
    # High-risk YouTube child-safety / sexual-exploitation terms
    ("exploitation_terms", re.compile(
        r"\b(?:pedo|pedos|pedophile|pedophiles|pedophilia|paedophile|paedophilia|chomo|csam)\b",
        re.IGNORECASE,
    )),
    # Common obfuscated / leetspeak variants (checked on pre-punctuation-stripped text too)
    ("obfuscated_explicit", re.compile(
        r"(?<![a-z0-9])(?:p[0*@]rn\w*|s[\*@]x(?:y|ual)?|c[\*0@]ck(?:s)?|d[\*1!@]ck(?:s)?|"
        r"p[\*@]ssy|c[\*@]nt(?:s)?|wh[\*0@]re(?:s)?|t[\*1!@]t(?:s|ty|ties)|"
        r"b[\*0@]{2}b(?:s)?|n[\*@]de(?:s)?|an[\*@]l)(?![a-z0-9])",
        re.IGNORECASE,
    )),
)


def _normalize_for_matching(title: str) -> str:
    """Normalize Unicode, underscores, and separators so word boundaries work reliably."""
    text = unicodedata.normalize("NFKC", str(title or ""))
    text = text.replace("\u2019", "'").replace("\u2018", "'").replace("\u201c", '"').replace("\u201d", '"')
    # Treat underscores, slashes, pipes, dashes, and common delimiters as word spaces
    text = re.sub(r"[_/\\|\-–—]+", " ", text)
    # Remove punctuation EXCEPT apostrophes, plus signs (for 18+), and obfuscation symbols (*@!)
    text = re.sub(r"[^\w\s'+*@!]", " ", text)
    # Collapse whitespace
    text = re.sub(r"\s+", " ", text).strip()
    return text


def _extra_blocked_patterns() -> List[Tuple[str, re.Pattern[str]]]:
    """Optional comma-separated extra terms from YOUTUBE_EXTRA_EXPLICIT_TERMS env var."""
    raw = os.environ.get("YOUTUBE_EXTRA_EXPLICIT_TERMS", "").strip()
    if not raw:
        return []
    out: List[Tuple[str, re.Pattern[str]]] = []
    for term in raw.split(","):
        cleaned = _normalize_for_matching(term)
        if not cleaned:
            continue
        escaped = re.escape(cleaned).replace(r"\ ", r"\s+")
        out.append((f"custom:{cleaned}", re.compile(rf"\b{escaped}\b", re.IGNORECASE)))
    return out


def match_explicit_title_terms(title: str) -> List[str]:
    """
    Return a list of matched sexually-explicit filter labels/tokens for `title`.
    Returns an empty list when the title is safe for YouTube Podcasts.
    """
    if not title or not str(title).strip():
        return []

    normalized = _normalize_for_matching(title)
    if not normalized:
        return []

    # Mask known benign proper nouns and non-sexual idioms first
    masked = normalized
    for safe_re in _SAFE_CONTEXT_PATTERNS:
        masked = safe_re.sub(" ", masked)
    masked = re.sub(r"\s+", " ", masked).strip()

    # Special guard: "hard on" is only explicit when preceded by a noun-phrase
    # determiner/adjective or hyphenated in the original title (e.g. "hard-on",
    # "got a hard on"), NOT in phrases like "Goes Hard on Airport Panic".
    orig_has_hyphen_hardon = bool(re.search(r"\bhard-on\b", str(title), re.IGNORECASE))

    matches: List[str] = []
    seen = set()

    for label, pattern in (*_EXPLICIT_PATTERNS, *_extra_blocked_patterns()):
        for m in pattern.finditer(masked):
            token = m.group(0).strip().lower()
            if token == "hard on" and not orig_has_hyphen_hardon:
                # Only trigger on noun usage like "a hard on", "got hard on", "huge hard on"
                before = masked[: m.start()].rstrip().lower()
                if not re.search(r"\b(?:a|an|my|his|your|their|huge|big|massive|raging|instant|total|full)\s*$", before):
                    continue
            key = f"{label}:{token}"
            if key not in seen:
                seen.add(key)
                matches.append(key)

    return matches


def match_explicit_youtube_text(*texts: str) -> List[str]:
    """
    Check one or more text fields bound for YouTube (title, description, summary,
    highlight note, transcript quote, keywords) and return all unique matched
    sexually-explicit filter labels/tokens. Returns an empty list when clean.
    """
    matches: List[str] = []
    seen = set()
    for text in texts:
        for hit in match_explicit_title_terms(text):
            if hit not in seen:
                seen.add(hit)
                matches.append(hit)
    return matches


def is_explicit_youtube_text(*texts: str) -> bool:
    """Return True if ANY text field bound for YouTube contains adult/explicit content."""
    return bool(match_explicit_youtube_text(*texts))


def is_explicit_youtube_title(title: str) -> bool:
    """Return True if `title` is sexually explicit and must NOT be sent to YouTube."""
    return bool(match_explicit_title_terms(title))


if __name__ == "__main__":
    import sys

    if len(sys.argv) < 2:
        print("Usage: python scripts/youtube_content_filter.py <title> [title ...]")
        sys.exit(2)

    any_flagged = False
    for arg in sys.argv[1:]:
        hits = match_explicit_title_terms(arg)
        if hits:
            any_flagged = True
            print(f"[BLOCKED] {arg} -> {', '.join(hits)}")
        else:
            print(f"[OK]      {arg}")
    sys.exit(1 if any_flagged else 0)
