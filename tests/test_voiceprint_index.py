import json
from pathlib import Path

import numpy as np
import pytest

from scripts import voiceprint_index as vi


def _unit_vec(seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    v = rng.standard_normal(vi.EMBEDDING_DIM).astype(np.float32)
    return v / np.linalg.norm(v)


def test_save_load_roundtrip_preserves_cosine_similarity(tmp_path: Path):
    v1 = _unit_vec(1)
    v2 = _unit_vec(2)
    out = tmp_path / "speaker_voiceprints.npz"
    meta_out = tmp_path / "speaker_voiceprints_meta.json"

    meta = vi.save_voiceprint_index(
        out_path=out,
        embeddings=np.stack([v1, v2], axis=0),
        tags=["ep1", "ep2"],
        speakers=["Speaker 1", "Speaker 4"],
        n_clips=[2, 1],
        is_cbr=[True, False],
        scanned_tags=["ep1", "ep2", "ep3_no_unlabeled"],
        meta_path=meta_out,
    )

    assert out.exists()
    assert meta_out.exists()
    assert meta["total_clusters"] == 2
    assert meta["total_episodes_scanned"] == 3

    loaded = vi.load_voiceprint_index(out)
    assert loaded["tags"] == ["ep1", "ep2"]
    assert loaded["speakers"] == ["Speaker 1", "Speaker 4"]
    assert loaded["n_clips"] == [2, 1]
    assert loaded["is_cbr"] == [True, False]
    assert loaded["scanned_tags"] == {"ep1", "ep2", "ep3_no_unlabeled"}
    # Float16 quantization error on unit 192-dim vectors must be tiny
    assert abs(float(np.dot(loaded["embeddings"][0], v1)) - 1.0) < 0.002
    assert abs(float(np.dot(loaded["embeddings"][1], v2)) - 1.0) < 0.002


def test_merge_index_files_deduplicates_and_prefers_more_clips(tmp_path: Path):
    v_old = _unit_vec(10)
    v_new = _unit_vec(11)
    v_other = _unit_vec(12)

    s1 = tmp_path / "shard_0.npz"
    s2 = tmp_path / "shard_1.npz"
    out = tmp_path / "merged.npz"
    meta_out = tmp_path / "merged_meta.json"

    vi.save_voiceprint_index(
        s1,
        np.stack([v_old], axis=0),
        ["epA"],
        ["Speaker 2"],
        [1],
        [True],
        ["epA", "epEmpty"],
    )
    vi.save_voiceprint_index(
        s2,
        np.stack([v_new, v_other], axis=0),
        ["epA", "epB"],
        ["Speaker 2", "Speaker 5"],
        [2, 2],
        [True, True],
        ["epA", "epB"],
    )

    meta = vi.merge_index_files([s1, s2], out, meta_path=meta_out)
    assert meta["total_clusters"] == 2
    assert meta["total_episodes_scanned"] == 3

    loaded = vi.load_voiceprint_index(out)
    assert loaded["tags"] == ["epA", "epB"]
    assert loaded["speakers"] == ["Speaker 2", "Speaker 5"]
    assert loaded["n_clips"] == [2, 2]
    # epA/Speaker 2 must have taken the 2-clip vector v_new
    assert float(np.dot(loaded["embeddings"][0], v_new)) > 0.998


def test_shortlist_candidates_filters_already_labeled_and_ranks_matches(tmp_path: Path):
    target = _unit_vec(100)
    close = target * 0.85 + _unit_vec(101) * 0.52
    close /= np.linalg.norm(close)
    far = _unit_vec(102)

    ep_dir = tmp_path / "episodes"
    ep_dir.mkdir()
    for tag in ("ep_match", "ep_already_has_target", "ep_relabeled", "ep_far"):
        (ep_dir / f"{tag}.json").write_text("{}", encoding="utf-8")

    summary_map = {
        "ep_match": {"release_tag": "ep_match", "speakers": ["Logan", "Speaker 3"]},
        "ep_already_has_target": {"release_tag": "ep_already_has_target", "speakers": ["Sav", "Speaker 3"]},
        "ep_relabeled": {"release_tag": "ep_relabeled", "speakers": ["Logan", "Angela"]},
        "ep_far": {"release_tag": "ep_far", "speakers": ["Logan", "Speaker 7"]},
    }
    index_data = {
        "embeddings": np.stack([close, target, target, far], axis=0),
        "tags": ["ep_match", "ep_already_has_target", "ep_relabeled", "ep_far"],
        "speakers": ["Speaker 3", "Speaker 3", "Speaker 3", "Speaker 7"],
        "n_clips": [2, 2, 2, 2],
        "is_cbr": [True, True, True, True],
        "scanned_tags": set(summary_map.keys()),
        "meta": {},
    }

    shortlist, screened = vi.shortlist_candidates_from_index(
        index_data=index_data,
        target_emb=target,
        speaker="Sav",
        summary_map=summary_map,
        episodes_dir=ep_dir,
        screen_thresh_multi=0.40,
        screen_thresh_single=0.34,
    )

    assert screened == 2  # only ep_match and ep_far are still eligible
    assert len(shortlist) == 1
    assert shortlist[0][0] == "ep_match"
    assert shortlist[0][1] == "Speaker 3"
    assert shortlist[0][2] > 0.70


def test_load_r2_stream_lookup_and_pick_spaced_turns(tmp_path: Path):
    manifest = tmp_path / "r2.json"
    manifest.write_text(
        json.dumps(
            {
                "cdn_base": "https://cdn.example.com/",
                "by_url": {
                    "https://github.com/u/r/releases/download/tag/File Name.mp3": "streams/tag/file name.m4a",
                },
            }
        ),
        encoding="utf-8",
    )
    lookup = vi.load_r2_stream_lookup(manifest)
    assert (
        lookup["https://github.com/u/r/releases/download/tag/file name.mp3"]
        == "https://cdn.example.com/streams/tag/file%20name.m4a"
    )

    turns = [
        {"start": 100.0, "end": 108.0},
        {"start": 105.0, "end": 113.0},
        {"start": 250.0, "end": 259.0},
        {"start": 400.0, "end": 408.0},
    ]
    spaced = vi.pick_spaced_turns(turns, 2)
    assert len(spaced) == 2
    assert spaced[0]["start"] == 100.0
    assert spaced[1]["start"] == 250.0


def test_extract_unlabeled_candidates_respects_human_verified():
    ep_data = {
        "segments": [
            {"speaker": "Speaker 1", "start": 10.0, "end": 19.0, "speaker_verified": True},
            {"speaker": "Speaker 1", "start": 20.0, "end": 29.0, "attribution": {"method": "human_verified"}},
            {"speaker": "Speaker 2", "start": 30.0, "end": 39.0},
            {"speaker": "Logan", "start": 40.0, "end": 49.0},
        ]
    }
    cands = vi.extract_unlabeled_candidates(ep_data)
    assert "Speaker 1" not in cands
    assert "Logan" not in cands
    assert "Speaker 2" in cands and len(cands["Speaker 2"]) == 1
