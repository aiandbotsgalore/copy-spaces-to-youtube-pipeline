import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))

import build_transcripts_index as bti  # noqa: E402


def test_build_episode_record_returns_record_for_valid_transcript():
    release = {
        "id": 1,
        "tag_name": "20261202_TESTTAG",
        "name": "Test Space",
        "published_at": "2026-12-02T00:00:00Z",
        "body": "",
        "assets": [{"name": "Test_Space.mp3", "size": 2_000_000, "browser_download_url": "https://example.com/a.mp3"}],
    }
    raw = json.dumps({"segments": [
        {"start": 0.0, "end": 4.0, "speaker": "Speaker 1", "text": "Hello there everyone, welcome in."},
        {"start": 4.0, "end": 9.0, "speaker": "Speaker 2", "text": "Thanks for having me on tonight."},
    ]})
    record = bti._build_episode_record(release, raw, {"name": "Test_Space.json"}, False)
    assert record is not None
    assert record["release_tag"] == "20261202_TESTTAG"
    assert record["segment_count"] == len(record["segments"]) > 0
