import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
import indicf5_core  # noqa: E402
import hf_audio_sync  # noqa: E402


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

    def test_two_story_plus_one_short_queue_e2e_dry(self):
        sample = {
            "batch_id": "2026-12-29_daily_1",
            "stories": [
                {"id": 1, "headline": "पहली खबर", "anchorScript": "₹100 की राहत।"},
                {"id": 2, "headline": "दूसरी खबर", "anchorScript": "महंगाई 5% घटी।"},
            ],
            "shorts": [
                {"id": "short_01", "headline": "शॉर्ट 1", "script": "7.5% ब्याज दर।", "approved": False},
            ],
        }
        q = indicf5_core.build_synth_queue(sample)
        self.assertEqual([name for name, _ in q], ["story_01.mp3", "story_02.mp3", "short_01.mp3"])
        self.assertFalse(sample["shorts"][0]["approved"])
        for _, item in q:
            txt = item.get("anchorScript") or item.get("script") or ""
            chunks = indicf5_core.chunk_hindi(txt)
            self.assertTrue(len(chunks) >= 1)

    def test_item5_generate_audio_returns_kaggle_running(self):
        src = (ROOT / "generate-audio.js").read_text(encoding="utf-8")
        self.assertIn("return 'kaggle_running';", src)
        self.assertIn("prevRetryCount >= 1", src)

    def test_item6_stale_lock_expiry(self):
        now = datetime.now(timezone.utc)
        fresh = {"batch_id": "b1", "owner": "kaggle", "lockedAt": (now - timedelta(minutes=10)).isoformat()}
        stale = {"batch_id": "b1", "owner": "kaggle", "lockedAt": (now - timedelta(hours=3)).isoformat()}
        self.assertTrue(hf_audio_sync.is_lock_active(fresh, "b1"))
        self.assertFalse(hf_audio_sync.is_lock_active(stale, "b1"))

    def test_item9_and_10_review_html_writes_slot_and_short_approvals(self):
        html = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("function setShortApproval(", html)
        self.assertIn("shortApprovals: shortApprovalsState", html)
        self.assertIn("slotApprovals: computedSlotApprovals", html)


if __name__ == "__main__":
    unittest.main(verbosity=2)
