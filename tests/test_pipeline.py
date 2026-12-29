import json
import shutil
import tempfile
import unittest
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import indicf5_core  # noqa: E402


class TestIndicF5Core(unittest.TestCase):
    def test_chunk_hindi_converts_rupee_and_percent(self):
        chunks = indicf5_core.chunk_hindi("बजट में ₹500 करोड़ का ऐलान हुआ और ब्याज दर 7.5% रही।")
        joined = " ".join(chunks)
        self.assertIn("500 रुपये करोड़", joined)
        self.assertIn("7.5 प्रतिशत", joined)
        self.assertNotIn("₹", joined)
        self.assertNotIn("%", joined)

    def test_chunk_hindi_merges_short_chunks(self):
        chunks = indicf5_core.chunk_hindi("नमस्कार! आज बड़ी खबर सामने आई है और देश की अर्थव्यवस्था मजबूत हुई है।")
        self.assertEqual(len(chunks), 1)
        self.assertIn("नमस्कार!", chunks[0])

    def test_upload_guard_blocks_empty_or_failed(self):
        self.assertFalse(indicf5_core.should_publish_completed_latest(0, []))
        self.assertFalse(indicf5_core.should_publish_completed_latest(2, [{"file": "story_02.mp3", "error": "boom"}]))
        self.assertTrue(indicf5_core.should_publish_completed_latest(2, []))

    def test_missing_ref_transcript_fails_clearly(self):
        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "ref_texts.json"
            p.write_text(json.dumps({"anchor_normal.wav": "नमस्कार।"}), encoding="utf-8")
            texts = indicf5_core.load_ref_texts(p)
            self.assertEqual(indicf5_core.get_ref_transcript(Path("anchor_normal.wav"), texts), "नमस्कार।")
            with self.assertRaises(ValueError):
                indicf5_core.get_ref_transcript(Path("anchor_aggressive.wav"), texts)

    def test_two_story_queue_and_approval_defaults(self):
        sample = {
            "batch_id": "2026-12-29_daily_1",
            "stories": [
                {"id": 1, "headline": "पहली खबर", "anchorScript": "₹100 की राहत।"},
                {"id": 2, "headline": "दूसरी खबर", "anchorScript": "महंगाई 5% घटी।"},
            ],
            "shorts": [
                {"id": "short_01", "headline": "शॉर्ट 1", "script": "टेस्ट", "approved": False},
            ],
        }
        q = indicf5_core.build_synth_queue(sample)
        self.assertEqual([name for name, _ in q], ["story_01.mp3", "story_02.mp3", "short_01.mp3"])
        self.assertFalse(sample["shorts"][0]["approved"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
