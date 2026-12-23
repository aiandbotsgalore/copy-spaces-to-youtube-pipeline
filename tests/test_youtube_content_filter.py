import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import generate_rss
from youtube_content_filter import (
    is_explicit_youtube_text,
    is_explicit_youtube_title,
    match_explicit_title_terms,
    match_explicit_youtube_text,
)


@pytest.mark.parametrize(
    "title",
    [
        "GOTHIC_MILKSHAKE_A.I._GOD_SEX_WAR_-_PANTS_DOWN_MICS_OPEN",
        "LOVERS EXPOSED - UFO WHORE HOUSE",
        "Ronny Dawson: Best Alien Abduction Story Ever-17” Cat Penis",
        "Wild Stories ⚠️⚠️NSFW⚠️⚠️",
        "SEX Magick / Healing the Rift & Raising Your Frequency with love",
        "XXX freedom",
        "UFO GROOMING - How vulnerable men fall into homoerotic cults.",
        "Sunrise vs. Oral Pleasure Debate",
        "Judging the Baseball Bat Penis Pic",
        "Airport Glory Holes and Wheelchairs",
        "Posting Cock in the Chat",
        "Magical AI Girlfriend and Tentacle Porn",
        "Sucking Dick For Tylenol",
        "Chakra Healing Butt Plugs",
        "Dildos on the Good Trouble Show",
        "Don't Turn Experiences Into OnlyFans",
        "Handjobs During Oppenheimer Litigation",
        "Analogue Computers Made of Orgies",
        "Fix Your Brain, Shut The F*ck Up, Go Jack Off!",
        "The Sex Maze and the Glory Hole Mustaches",
        "After Hours 18+ Special",
        "Late Night P0rn Debate",
        "Talking About S*x Toys",
        "He Got a Hard-On During the Space",
        "Singing Slob on My Knob",
    ],
)
def test_blocks_sexually_explicit_titles(title: str):
    assert is_explicit_youtube_title(title) is True, f"Expected explicit title to be blocked: {title!r}"
    assert len(match_explicit_title_terms(title)) >= 1


@pytest.mark.parametrize(
    "title",
    [
        "MUFON Ron James New UFO documentary interview 🔥",
        "Vegas Ruined The Dollar Shrimp Cocktail",
        "Burleson is a Raging Scumbag",
        "Shane's Hedge Trimming and Layoff Rant",
        "Performing Exorcisms in Baptist Church Basements",
        "Grandma Goes Hard on Airport Panic",
        "jammmin + Philip K dick",
        "The Chip 'The Screw' Whiffle and Dick Williamson show(private)",
        "UFO HUMPDAY",
        "Dancing with Purple Beach Ball UFOs",
        "It's Not Policing, It's Having Balls!",
        "Pressing The Mass Heart Attack Button",
        "Butterflies Do Not Mourn Caterpillars",
        "The Infamous Virginia Login: A Hacker's Tale?",
        "Analog Computers Like Battlestar Galactica",
        "Cotton Candy and Bus Analogies",
        "Oral History of UFO Disclosure",
        "Breast Cancer Research Fundraiser",
        "Las Vegas Strip Sightings",
        "Unisex Merch Drop",
        "The Tao of Not Giving a Fuck",
        "Who The Fuck Told You That",
        "Twitter Space participated by 🪶Captain_Loki.xxx, Kimball, Oor",
        "I started a book club about mobi dick and indie games",
    ],
)
def test_allows_benign_and_lookalike_titles(title: str):
    hits = match_explicit_title_terms(title)
    assert is_explicit_youtube_title(title) is False, f"False positive on {title!r}: {hits}"


def test_custom_env_blocked_terms(monkeypatch):
    assert is_explicit_youtube_title("Secret Pineapple Club") is False
    monkeypatch.setenv("YOUTUBE_EXTRA_EXPLICIT_TERMS", "pineapple club, spicy taco")
    assert is_explicit_youtube_title("Secret Pineapple Club") is True
    assert is_explicit_youtube_title("Late Night Spicy_Taco Show") is True


def test_generate_rss_filters_explicit_titles_from_youtube_feeds(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "public" / "clips").mkdir(parents=True)

    releases = [
        {
            "id": 1001,
            "tag_name": "20261201_safe",
            "name": "UFO Disclosure Roundtable",
            "published_at": "2026-12-01T12:00:00Z",
            "body": "METADATA::DURATION::01:00:00\nMETADATA::YOUTUBE_STATUS::APPROVED",
            "assets": [
                {
                    "id": 11,
                    "name": "20261201_safe.m4a",
                    "size": 1234567,
                    "browser_download_url": "https://example.com/20261201_safe.m4a",
                }
            ],
        },
        {
            "id": 1002,
            "tag_name": "20261202_explicit",
            "name": "GOTHIC_MILKSHAKE_A.I._GOD_SEX_WAR_-_PANTS_DOWN_MICS_OPEN",
            "published_at": "2026-12-02T12:00:00Z",
            "body": "METADATA::DURATION::01:30:00\nMETADATA::YOUTUBE_STATUS::APPROVED",
            "assets": [
                {
                    "id": 12,
                    "name": "20261202_explicit.m4a",
                    "size": 2234567,
                    "browser_download_url": "https://example.com/20261202_explicit.m4a",
                }
            ],
        },
        {
            "id": 1003,
            "tag_name": "20261203_explicit_desc",
            "name": "Late Night Space Chat",
            "published_at": "2026-12-03T12:00:00Z",
            "body": "Notes: graphic tentacle porn discussion.\nMETADATA::DURATION::01:15:00\nMETADATA::YOUTUBE_STATUS::APPROVED",
            "assets": [
                {
                    "id": 13,
                    "name": "20261203_explicit_desc.m4a",
                    "size": 1934567,
                    "browser_download_url": "https://example.com/20261203_explicit_desc.m4a",
                }
            ],
        },
    ]
    (tmp_path / "releases.json").write_text(json.dumps(releases), encoding="utf-8")

    clips = [
        {
            "id": "clip-safe-1",
            "title": "Orb Sighting Over Phoenix",
            "category": "Wild Stories",
            "duration": 45.0,
            "start_seconds": 10.0,
            "end_seconds": 55.0,
            "reason": "Wild sighting near Phoenix.",
            "transcript_snippet": "We watched the lights hover over the desert.",
            "episode": "GOTHIC_MILKSHAKE_A.I._GOD_SEX_WAR_-_PANTS_DOWN_MICS_OPEN",
            "episode_date": "2026-12-02",
            "release_tag": "20261202_explicit",
            "download_url": "https://cdn.example.com/clip-safe-1.mp3",
        },
        {
            "id": "clip-explicit-1",
            "title": "Magical AI Girlfriend and Tentacle Porn",
            "category": "Humor & Banter",
            "duration": 38.0,
            "start_seconds": 100.0,
            "end_seconds": 138.0,
            "episode": "UFO Disclosure Roundtable",
            "episode_date": "2026-12-01",
            "release_tag": "20261201_safe",
            "download_url": "https://cdn.example.com/clip-explicit-1.mp3",
        },
        {
            "id": "clip-explicit-quote",
            "title": "Cotton Candy and Bus Analogies",
            "category": "Humor & Banter",
            "duration": 42.0,
            "start_seconds": 200.0,
            "end_seconds": 242.0,
            "reason": "Clean summary with benign title.",
            "transcript_snippet": "He literally talked about masturbating on the bus.",
            "episode": "UFO Disclosure Roundtable",
            "episode_date": "2026-12-01",
            "release_tag": "20261201_safe",
            "download_url": "https://cdn.example.com/clip-explicit-quote.mp3",
        },
        {
            "id": "clip-explicit-reason",
            "title": "Late Night Kitchen Banter",
            "category": "Humor & Banter",
            "duration": 35.0,
            "start_seconds": 300.0,
            "end_seconds": 335.0,
            "reason": "Wild story about a strip club confrontation.",
            "transcript_snippet": "We walked right back out the front door.",
            "episode": "UFO Disclosure Roundtable",
            "episode_date": "2026-12-01",
            "release_tag": "20261201_safe",
            "download_url": "https://cdn.example.com/clip-explicit-reason.mp3",
        },
    ]
    (tmp_path / "public" / "clips" / "clips_catalog.json").write_text(
        json.dumps(clips), encoding="utf-8"
    )

    generate_rss.generate_podcast_rss()
    generate_rss.generate_clips_rss()

    pod_titles = [it.findtext("title") for it in ET.parse(tmp_path / "podcast.xml").findall(".//item")]
    arc_titles = [it.findtext("title") for it in ET.parse(tmp_path / "podcast_archive.xml").findall(".//item")]
    clip_items = ET.parse(tmp_path / "clips.xml").findall(".//item")
    clip_titles = [it.findtext("title") for it in clip_items]
    clip_descs = [it.findtext("description") or "" for it in clip_items]

    assert pod_titles == ["UFO Disclosure Roundtable"]
    assert len(arc_titles) == 3
    assert "GOTHIC_MILKSHAKE_A.I._GOD_SEX_WAR_-_PANTS_DOWN_MICS_OPEN" in arc_titles
    assert "Late Night Space Chat" in arc_titles
    assert clip_titles == ["[Wild Stories] Orb Sighting Over Phoenix"]
    # Explicit parent episode title must NOT leak into clips.xml description
    assert "GOD_SEX_WAR" not in clip_descs[0]
    assert "Original Space:" not in clip_descs[0]
    assert is_explicit_youtube_text("Clean Title", "Explicit quote mentioning dildos") is True
    assert match_explicit_youtube_text("Clean Title", "Completely clean text") == []
