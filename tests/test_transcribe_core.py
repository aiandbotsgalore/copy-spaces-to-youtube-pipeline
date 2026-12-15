import os
import sys
import math
import shutil
import hashlib
import unittest
import numpy as np

# Ensure scripts / spaces directory is on sys.path
BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SPACES_DIR = os.path.join(BASE_DIR, "spaces", "zerogpu-transcriber")
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")

for p in [SPACES_DIR, SCRIPTS_DIR]:
    if p not in sys.path:
        sys.path.insert(0, p)

import spacepipe_transcribe_core as core


class TestSpacePipeTranscribeCore(unittest.TestCase):

    def test_crosstalk_subtraction(self):
        """
        Verify that overlapping speaker turns have their overlapping intervals subtracted,
        and only non-overlapping single-speaker intervals >= min_duration_sec (default 1.5s)
        are retained for biometric embedding extraction.
        """
        # Speaker A: 0.0 to 10.0
        # Speaker B: 8.0 to 16.0  (Overlap from 8.0 to 10.0)
        # Speaker C: 15.0 to 16.2 (Overlap with B from 15.0 to 16.0; C is 16.0-16.2 = 0.2s < 1.5s)
        raw_turns = [
            {"speaker": "SPEAKER_00", "start": 0.0, "end": 10.0},
            {"speaker": "SPEAKER_01", "start": 8.0, "end": 16.0},
            {"speaker": "SPEAKER_02", "start": 15.0, "end": 16.2},
        ]
        clean_intervals = core.subtract_crosstalk_intervals(raw_turns, min_duration_sec=1.5)

        # Expected:
        # A clean: [0.0, 8.0] (duration 8.0s >= 1.5s)
        # B clean: [10.0, 15.0] (duration 5.0s >= 1.5s)
        # C has no interval >= 1.5s
        speakers = [x["speaker"] for x in clean_intervals]
        self.assertIn("SPEAKER_00", speakers)
        self.assertIn("SPEAKER_01", speakers)
        self.assertNotIn("SPEAKER_02", speakers)

        spk0 = next(x for x in clean_intervals if x["speaker"] == "SPEAKER_00")
        self.assertAlmostEqual(spk0["start"], 0.0)
        self.assertAlmostEqual(spk0["end"], 8.0)

        spk1 = next(x for x in clean_intervals if x["speaker"] == "SPEAKER_01")
        self.assertAlmostEqual(spk1["start"], 10.0)
        self.assertAlmostEqual(spk1["end"], 15.0)

    def test_complete_linkage_clustering(self):
        """
        Verify that complete-linkage clustering avoids transitive chaining drift.
        In complete linkage, the distance between two clusters is the MAX distance
        between any single pair of points.
        """
        # Create 3 points in 1D/2D:
        # P1 = [1.0, 0.0]
        # P2 = [0.85, 0.52] (distance to P1 is small ~0.3)
        # P3 = [0.55, 0.83] (distance to P2 is small ~0.35, but distance to P1 is large ~0.9)
        # Single linkage would chain P1 - P2 - P3 into 1 cluster at threshold 0.4.
        # Complete linkage must NOT merge P1 and P3 at threshold 0.5 because max dist > 0.5.
        embeddings = np.array([
            [1.0, 0.0],
            [0.85, 0.52],
            [0.55, 0.83]
        ], dtype=np.float32)

        # Distances:
        # dist(P1, P2) ~ 0.15
        # dist(P2, P3) ~ 0.09
        # dist(P1, P3) ~ 0.45
        # At threshold 0.25:
        # Single linkage chains P1 - P2 - P3 into 1 cluster (chaining).
        # Complete linkage requires max distance <= 0.25, so P1 and P3 are not merged.
        clusters = core.cluster_speaker_embeddings(embeddings, distance_threshold=0.25)
        self.assertNotEqual(clusters[0], clusters[2], "Complete linkage must not chain distant points")

    def test_1_to_1_bipartite_profile_matching(self):
        """
        Verify that two distinct clusters cannot both be assigned the same enrolled profile,
        even if both exceed the similarity threshold.
        """
        enrolled_profiles = {
            "Logan": {
                "identity_verified": True, "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                "embedding": [1.0, 0.0, 0.0]
            },
            "Angela": {
                "identity_verified": True, "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                "embedding": [0.0, 1.0, 0.0]
            }
        }

        # Cluster 0 is very close to Logan (sim 0.95)
        # Cluster 1 is also somewhat close to Logan (sim 0.70) and Angela (0.2)
        # 1-to-1 bipartite matching must give Logan to Cluster 0, and NOT duplicate Logan onto Cluster 1.
        cluster_centroids = {
            "CLUSTER_0": [0.95, 0.05, 0.0],
            "CLUSTER_1": [0.70, 0.20, 0.1],
        }

        matches = core.match_biometrics_1to1(
            cluster_centroids,
            enrolled_profiles,
            min_similarity=0.54,
            min_margin=0.06
        )

        assigned_speakers = list(matches.values())
        self.assertEqual(matches.get("CLUSTER_0"), "Logan")
        self.assertNotEqual(matches.get("CLUSTER_1"), "Logan", "Duplicate identity assigned in violation of 1-to-1 bipartite constraint")

    def test_paused_best_match_leaves_cluster_unassigned(self):
        profiles = {
            "Angela": {"identity_verified": True, "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                       "embedding": [1, 0], "suggestions_paused": True},
            "Other": {"identity_verified": True, "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                      "embedding": [0.8, 0.6]},
        }
        self.assertEqual(core.match_biometrics_1to1({"cluster": [1, 0]}, profiles), {})
        self.assertEqual(core.match_biometrics_1to1({"cluster": [.8, .6]}, profiles), {"cluster": "Other"})

    def test_elimination_of_talk_time_host_dominance(self):
        """
        Verify that having the most talk time does NOT result in an automatic identity assignment
        if acoustic similarity does not meet threshold.
        """
        enrolled_profiles = {
            "Logan": {
                "identity_verified": True, "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                "embedding": [1.0, 0.0, 0.0]
            }
        }
        # Speaker 0 spoke for 5000 seconds, but their voice is orthogonal to Logan
        cluster_centroids = {
            "CLUSTER_0": [0.0, 1.0, 0.0]
        }
        talk_times = {
            "CLUSTER_0": 5000.0
        }

        matches = core.match_biometrics_1to1(
            cluster_centroids,
            enrolled_profiles,
            talk_times=talk_times,
            min_similarity=0.54,
            min_margin=0.06
        )

        self.assertNotIn("CLUSTER_0", matches, "Talk-time must not force an attribution without acoustic threshold match")

    def test_project_diarization_onto_segments_immutability_and_safe_word_get(self):
        """
        Verify that project_diarization_onto_segments updates speaker labels while
        guaranteeing 100% SHA-256 byte parity on all transcript words, and handles
        unaligned words lacking 'start'/'end' keys without KeyError.
        """
        segments = [
            {
                "id": 0,
                "seek": 0,
                "start": 0.0,
                "end": 4.5,
                "text": " Welcome to Twitter Spaces 2026.",
                "speaker": "SPEAKER_UNKNOWN",
                "words": [
                    {"word": "Welcome", "start": 0.0, "end": 0.8, "score": 0.9, "speaker": "SPEAKER_UNKNOWN"},
                    {"word": "to", "start": 0.8, "end": 1.1, "score": 0.9, "speaker": "SPEAKER_UNKNOWN"},
                    {"word": "Twitter", "start": 1.1, "end": 1.8, "score": 0.9, "speaker": "SPEAKER_UNKNOWN"},
                    {"word": "Spaces", "start": 1.8, "end": 2.5, "score": 0.9, "speaker": "SPEAKER_UNKNOWN"},
                    # Unaligned word with NO start/end keys!
                    {"word": "2026.", "score": 0.8, "speaker": "SPEAKER_UNKNOWN"}
                ]
            }
        ]

        turns = [
            {"speaker": "Logan", "start": 0.0, "end": 5.0}
        ]

        original_hash = core.compute_transcript_text_hash(segments)

        updated_segments = core.project_diarization_onto_segments(segments, turns)

        # Speaker should be updated to Logan
        self.assertEqual(updated_segments[0]["speaker"], "Logan")
        self.assertEqual(updated_segments[0]["words"][0]["speaker"], "Logan")
        self.assertEqual(updated_segments[0]["words"][4]["speaker"], "Logan")

        # SHA-256 text hash MUST be identical
        updated_hash = core.compute_transcript_text_hash(updated_segments)
        self.assertEqual(original_hash, updated_hash)

    def test_reconcile_chunk_speakers_merges_realistic_ecapa_drift_without_chaining(self):
        """
        Regression test for 35-97 speaker chunk explosions:
        - Same speaker across 6 chunks with realistic cross-chunk ECAPA cosine similarity (~0.66-0.73,
          below the old 0.75 complete-linkage wall) must collapse into ONE speaker.
        - A transitive chaining bridge (A~B, B~C, but A and C distant with sim < 0.50) must NEVER merge.
        """
        # 6 chunks of one voice drifting smoothly around a common ECAPA direction (pairwise sims ~0.64-0.96,
        # all pairs >= 0.62, below the old 0.75 complete-linkage wall that caused 35-97 speaker explosions)
        turns = [{"speaker": f"C{i}_SPEAKER_00", "start": i * 1800.0, "end": i * 1800.0 + 10.0} for i in range(6)]
        angles = [-0.42, -0.25, -0.08, 0.08, 0.25, 0.42]  # max angular spread 0.84 rad -> cos(0.84)=0.667 < 0.75
        embs = {
            f"C{i}_SPEAKER_00": [math.cos(a), math.sin(a), 0.0]
            for i, a in enumerate(angles)
        }
        reconciled, centroids = core.reconcile_chunk_speakers(turns, embs)
        unique_spks = {t["speaker"] for t in reconciled}
        self.assertEqual(len(unique_spks), 1, f"Same-speaker chunks failed to merge: {unique_spks}")
        self.assertEqual(len(centroids), 1)

        # Anti-chaining safety test: A~B (sim=0.75) and B~C (sim=0.80) but A vs C has sim=0.20 (< 0.50 floor)
        chain_turns = [
            {"speaker": "C0_SPEAKER_00", "start": 0.0, "end": 5.0},
            {"speaker": "C1_SPEAKER_00", "start": 100.0, "end": 105.0},
            {"speaker": "C2_SPEAKER_00", "start": 200.0, "end": 205.0},
        ]
        chain_embs = {
            "C0_SPEAKER_00": [1.0, 0.0],
            "C1_SPEAKER_00": [0.75, 0.6614],
            "C2_SPEAKER_00": [0.20, 0.9798],
        }
        chain_out, _ = core.reconcile_chunk_speakers(chain_turns, chain_embs)
        self.assertNotEqual(
            chain_out[0]["speaker"],
            chain_out[2]["speaker"],
            "Anti-chaining floor violated: distant speakers A and C (sim=0.20) merged via bridge B",
        )

    def test_reexport_shim(self):
        """
        Verify that scripts/spacepipe_transcribe_core.py can import and re-export
        all core attributes from spaces/zerogpu-transcriber/spacepipe_transcribe_core.py.
        """
        import spacepipe_transcribe_core as shim_core
        self.assertTrue(hasattr(shim_core, "subtract_crosstalk_intervals"))
        self.assertTrue(hasattr(shim_core, "cluster_speaker_embeddings"))
        self.assertTrue(hasattr(shim_core, "match_biometrics_1to1"))
        self.assertTrue(hasattr(shim_core, "project_diarization_onto_segments"))
        self.assertTrue(hasattr(shim_core, "split_segments_by_word_speakers"))

    def test_split_segments_by_word_speakers_splits_three_speakers(self):
        """Merged Whisper block with 3 word-level speakers splits into 3 clean turns."""
        segs = [
            {
                "start": 10.0,
                "end": 19.0,
                "speaker": "Multiple speakers",
                "text": "first speaker talking now second speaker jumps in third voice finishes",
                "words": [
                    {"word": "first", "start": 10.0, "end": 10.5, "speaker": "Speaker 1"},
                    {"word": "speaker", "start": 10.5, "end": 11.0, "speaker": "Speaker 1"},
                    {"word": "talking", "start": 11.0, "end": 11.5, "speaker": "Speaker 1"},
                    {"word": "now", "start": 11.5, "end": 12.0, "speaker": "Speaker 1"},
                    {"word": "second", "start": 12.2, "end": 12.8, "speaker": "Speaker 2"},
                    {"word": "speaker", "start": 12.8, "end": 13.4, "speaker": "Speaker 2"},
                    {"word": "jumps", "start": 13.4, "end": 14.0, "speaker": "Speaker 2"},
                    {"word": "in", "start": 14.0, "end": 14.4, "speaker": "Speaker 2"},
                    {"word": "third", "start": 15.0, "end": 15.8, "speaker": "Speaker 3"},
                    {"word": "voice", "start": 15.8, "end": 17.0, "speaker": "Speaker 3"},
                    {"word": "finishes", "start": 17.0, "end": 19.0, "speaker": "Speaker 3"},
                ],
            }
        ]
        out = core.split_segments_by_word_speakers(segs, min_words_for_switch=2)
        self.assertEqual(len(out), 3)
        self.assertEqual([s["speaker"] for s in out], ["Speaker 1", "Speaker 2", "Speaker 3"])
        self.assertEqual(out[0]["text"], "first speaker talking now")
        self.assertEqual(out[1]["text"], "second speaker jumps in")
        self.assertEqual(out[2]["text"], "third voice finishes")
        self.assertAlmostEqual(out[1]["start"], 12.2)
        self.assertAlmostEqual(out[1]["end"], 14.4)

    def test_split_segments_smooths_single_word_glitch_and_preserves_verified(self):
        """Isolated 1-word mid-sentence jitter is smoothed; verified turns stay intact."""
        segs = [
            {
                "start": 0.0,
                "end": 3.0,
                "speaker": "Multiple speakers",
                "text": "hello world how are you",
                "words": [
                    {"word": "hello", "start": 0.0, "end": 0.5, "speaker": "Speaker 1"},
                    {"word": "world", "start": 0.5, "end": 1.0, "speaker": "Speaker 1"},
                    {"word": "how", "start": 1.1, "end": 1.4, "speaker": "Speaker 2"},
                    {"word": "are", "start": 1.5, "end": 2.0, "speaker": "Speaker 1"},
                    {"word": "you", "start": 2.0, "end": 3.0, "speaker": "Speaker 1"},
                ],
            },
            {
                "start": 5.0,
                "end": 8.0,
                "speaker": "Logan",
                "speaker_verified": True,
                "text": "keep me intact",
                "words": [
                    {"word": "keep", "start": 5.0, "end": 6.0, "speaker": "Logan"},
                    {"word": "me", "start": 6.0, "end": 7.0, "speaker": "Speaker 2"},
                    {"word": "intact", "start": 7.0, "end": 8.0, "speaker": "Speaker 2"},
                ],
            },
        ]
        out = core.split_segments_by_word_speakers(segs, min_words_for_switch=2)
        self.assertEqual(len(out), 2)
        self.assertEqual(out[0]["speaker"], "Speaker 1")
        self.assertEqual(out[1]["speaker"], "Logan")
        self.assertEqual(out[1]["text"], "keep me intact")


if __name__ == "__main__":
    unittest.main()
