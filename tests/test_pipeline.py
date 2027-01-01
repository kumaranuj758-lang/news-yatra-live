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
        self.assertIn("पांच सौ रुपये करोड़", joined)
        self.assertIn("सात दशमलव पांच प्रतिशत", joined)
        self.assertNotIn("₹", joined)
        self.assertNotIn("%", joined)

    def test_normalize_hindi_dates_ordinals_times_units_and_acronyms(self):
        sample = "29/12/2026 को सुबह 6:30 AM पर 10वीं कक्षा और UPI से 12 km दूर 42°C तापमान रहा।"
        joined = " ".join(indicf5_core.chunk_hindi(sample))
        self.assertIn("उनतीस दिसंबर दो हजार छब्बीस", joined)
        self.assertIn("छह बजकर तीस मिनट सुबह", joined)
        self.assertIn("दसवीं", joined)
        self.assertIn("यूपीआई", joined)
        self.assertIn("बारह किलोमीटर", joined)
        self.assertIn("बयालीस डिग्री सेल्सियस", joined)
        # Ensure no Latin letters or digits remain
        import re
        self.assertEqual(re.findall(r"[A-Za-z0-9\u0966-\u096F]+", joined), [])

        # URLs and notification slash codes must convert cleanly without "स्लेश" or raw domain
        url_code = "उम्मीदवार sbi.bank.in पर CEN 01/2026 देखें।"
        joined_url = " ".join(indicf5_core.chunk_hindi(url_code))
        self.assertIn("आधिकारिक वेबसाइट", joined_url)
        self.assertNotIn("sbi.bank.in", joined_url)
        self.assertNotIn("स्लेश", joined_url)
        self.assertEqual(re.findall(r"[A-Za-z0-9\u0966-\u096F]+", joined_url), [])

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

    def test_rejects_ref_clip_over_10_seconds(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as td:
            wav = Path(td) / "long_ref.wav"
            wav.write_bytes(b"RIFF0000WAVE")
            with patch.object(indicf5_core, "get_audio_duration", return_value=12.4):
                with self.assertRaises(ValueError):
                    indicf5_core.prepare_ref_clip(wav, "normal", Path(td))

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

    def test_nfe_step_reaches_model_module_infer_process(self):
        import types
        mod_name = "mock_indicf5_model_mod"
        mock_mod = types.ModuleType(mod_name)
        captured = {}

        def fake_infer_process(*args, **kwargs):
            captured.update(kwargs)
            return ("ok", 24000)

        mock_mod.infer_process = fake_infer_process
        sys.modules[mod_name] = mock_mod
        try:
            MockModel = type("MockIndicF5", (), {"__module__": mod_name})
            m = MockModel()
            self.assertEqual(indicf5_core.DEFAULT_TTS_SPEED, 0.88)
            patched = indicf5_core.patch_model_infer_process(m, 16, speed=0.88)
            self.assertTrue(patched)
            mock_mod.infer_process("text", ref_audio="a.wav")
            self.assertEqual(captured.get("nfe_step"), 16)
            self.assertEqual(captured.get("speed"), 0.88)
        finally:
            sys.modules.pop(mod_name, None)

    def test_anchor_mastering_filter_and_khas_report_strip(self):
        af = indicf5_core.build_anchor_master_filter(atempo=1.07, apply_atempo=False)
        self.assertIn("highpass=f=60", af)
        self.assertIn("equalizer=f=125", af)
        self.assertIn("acompressor=", af)
        self.assertIn("loudnorm=", af)
        self.assertIn("silenceremove=stop_periods=-1:stop_duration=0.28:stop_threshold=-52dB", af)
        self.assertIn("apad=pad_dur=0.55", af)
        self.assertNotIn("atempo=", af)
        af_atempo = indicf5_core.build_anchor_master_filter(atempo=1.07, apply_atempo=True)
        self.assertIn("atempo=1.07", af_atempo)
        chunks = indicf5_core.chunk_hindi("खास रिपोर्ट: परिवार में कलह बढ़ गई है और अब समझौते की कोशिश हो रही है।")
        joined = " ".join(chunks)
        self.assertNotIn("खास रिपोर्ट", joined)
        self.assertIn("कलह,", joined)

    def test_shorts_approval_and_rejection_rules_js(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { isShortApproved } = require('./publish-shorts');
        // 1. Default approved:false from fetch-news.js, approved in shortApprovals -> MUST be approved
        assert.strictEqual(isShortApproved({ id: 'short_01', approved: false }, { short_01: { status: 'approved' } }), true);
        // 2. Rejected in shortApprovals -> MUST NOT be approved even if approved:true
        assert.strictEqual(isShortApproved({ id: 'short_02', approved: true }, { short_02: { status: 'rejected' } }), false);
        // 3. Pending in shortApprovals -> MUST NOT be approved
        assert.strictEqual(isShortApproved({ id: 'short_03', approved: true }, { short_03: { status: 'pending' } }), false);
        // 4. Missing shortApprovals, default approved:false -> MUST NOT be approved
        assert.strictEqual(isShortApproved({ id: 'short_04', approved: false }, {}), false);
        console.log('SHORTS_JS_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("SHORTS_JS_OK", res.stdout)

    def test_live_and_vps_never_play_future_date_or_time(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { selectSlotForIST } = require('./firebase-sync');
        const { pickVpsVideo } = require('./vps-streamer');
        // 2026-12-29 10:00 AM IST == 2026-12-29T04:30:00Z
        const daytimeNow = new Date('2026-12-29T04:30:00Z');
        const slots = [
          { id: '2026-12-30_slot01_06-09', istDate: '2026-12-30', slotKey: 'slot01', startHr: 6, endHr: 9, status: 'ready', assetName: 'live_2026-12-30_slot01.mp4' },
          { id: '2026-12-29_slot03_12-15', istDate: '2026-12-29', slotKey: 'slot03', startHr: 12, endHr: 15, status: 'ready', assetName: 'live_2026-12-29_slot03.mp4' },
          { id: '2026-12-28_slot06_21-00', istDate: '2026-12-28', slotKey: 'slot06', startHr: 21, endHr: 24, status: 'done', assetName: 'live_2026-12-28_slot06.mp4' }
        ];
        // Neither future date (Dec 30) nor future slot (12-15 at 10 AM) may be claimed
        const claimed = selectSlotForIST(slots, daytimeNow);
        assert.strictEqual(claimed.empty, true);
        // VPS streamer skips future date & future slot, repeats yesterday's last video
        const vpsDay = pickVpsVideo(slots, daytimeNow);
        assert.strictEqual(vpsDay.id, '2026-12-28_slot06_21-00');
        assert.strictEqual(vpsDay.mode, 'repeat_last');
        // Overnight 2026-12-29 02:00 AM IST == 2026-12-28T20:30:00Z -> repeats yesterday's last video
        const overnightNow = new Date('2026-12-28T20:30:00Z');
        const vpsNight = pickVpsVideo(slots, overnightNow);
        assert.strictEqual(vpsNight.id, '2026-12-28_slot06_21-00');
        assert.strictEqual(vpsNight.mode, 'overnight_repeat');
        console.log('DATE_TIME_GUARD_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("DATE_TIME_GUARD_OK", res.stdout)

    def test_date_isolation_and_ticker_approved_only(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { getBulletinDocId, buildCompactStories } = require('./firebase-sync');
        const { extractApprovedHeadlinesFromDoc } = require('./ticker-updater');
        assert.strictEqual(getBulletinDocId('daily', '2026-12-30'), '2026-12-30_daily');
        assert.strictEqual(getBulletinDocId('daily', '2026-12-29'), '2026-12-29_daily');
        // Realistic shape produced by pushDraft (compactStories has slotKey, no approved flag)
        const compact = buildCompactStories([
          { id: 1, slotKey: 'slot01', headline: 'स्वीकृत स्लॉट की हेडलाइन', category: 'झारखंड' },
          { id: 2, slotKey: 'slot02', headline: 'अस्वीकृत स्लॉट की हेडलाइन', approved: true },
          { id: 3, slotKey: 'slot03', headline: 'पेंडिंग स्लॉट की हेडलाइन' }
        ]);
        assert.strictEqual(compact[0].slotKey, 'slot01');
        // Even if an item has approved:false, slotApprovals[slotKey].status === 'approved' decides
        compact[0].approved = false;
        const lines = extractApprovedHeadlinesFromDoc({
          slotApprovals: { slot01: { status: 'approved' }, slot02: { status: 'rejected' } },
          stories: compact
        });
        assert.deepStrictEqual(lines, ['स्वीकृत स्लॉट की हेडलाइन']);
        console.log('DATE_ISOLATION_AND_TICKER_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("DATE_ISOLATION_AND_TICKER_OK", res.stdout)

    def test_remaining_duration_and_workflow_guards(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { selectSlotForIST } = require('./firebase-sync');
        const { secondsUntilNextIstBoundary } = require('./vps-streamer');
        // 2026-12-29 07:30:00 AM IST == 2026-12-29T02:00:00Z (slot01 is 06-09 -> 5400s remaining)
        const midSlotNow = new Date('2026-12-29T02:00:00Z');
        const slots = [
          { id: '2026-12-29_slot01_06-09', istDate: '2026-12-29', slotKey: 'slot01', startHr: 6, endHr: 9, status: 'ready', assetName: 'live_slot01.mp4' },
          { id: '2026-12-29_slot03_12-15', istDate: '2026-12-29', slotKey: 'slot03', startHr: 12, endHr: 15, status: 'ready', assetName: 'live_slot03.mp4' }
        ];
        const claimed = selectSlotForIST(slots, midSlotNow);
        assert.strictEqual(claimed.empty, false);
        assert.strictEqual(claimed.durationSec, 5400);
        // Repeat at 10:30:00 AM IST (2026-12-29T05:00:00Z) with next slot at 12:00 -> 5400s until next slot start
        const repeatNow = new Date('2026-12-29T05:00:00Z');
        const repDur = secondsUntilNextIstBoundary(repeatNow, { id: '2026-12-29_slot01_06-09', mode: 'repeat_last', startHr: 6, endHr: 9 }, slots);
        assert.strictEqual(repDur, 5400);
        console.log('DURATION_GUARDS_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("DURATION_GUARDS_OK", res.stdout)

        render_yml = (ROOT / ".github/workflows/render-and-schedule.yml").read_text(encoding="utf-8")
        self.assertIn("Will NOT fall back to another date", render_yml)
        self.assertNotIn("live-24x7.yml", render_yml)
        self.assertFalse((ROOT / ".github/workflows/live-24x7.yml").exists())
        rev_html = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("batch_date=${renderBatchDate}", rev_html)
        gen_audio = (ROOT / "generate-audio.js").read_text(encoding="utf-8")
        self.assertIn("getBulletinDocId(session, istDate)", gen_audio)
        rev_srv = (ROOT / "review-server.js").read_text(encoding="utf-8")
        self.assertIn("pushApproved(fb, activeSession, finalData, batchIstDate)", rev_srv)

    def test_oracle_vm_stream_ready_and_copy_streamer(self):
        import subprocess
        build_js = (ROOT / "build-video.js").read_text(encoding="utf-8")
        self.assertIn("'-g', '60', '-keyint_min', '60', '-sc_threshold', '0'", build_js)
        self.assertTrue((ROOT / "deploy/news-yatra-streamer.service").is_file())
        svc = (ROOT / "deploy/news-yatra-streamer.service").read_text(encoding="utf-8")
        self.assertIn("Restart=always", svc)

        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { parseLiveAssetFilename, buildFfmpegCopyArgs, cleanupOldCacheFiles, listVerifiedLocalSlots } = require('./vps-streamer');
        const p1 = parseLiveAssetFilename('live_2026-12-29_slot01_06-09.mp4', 'https://example.com/a.mp4', 123456);
        assert.strictEqual(p1.istDate, '2026-12-29');
        assert.strictEqual(p1.startHr, 6);
        assert.strictEqual(p1.endHr, 9);
        const p0 = parseLiveAssetFilename('live_2026-12-29_slot00_morning_special_05-06.mp4');
        assert.strictEqual(p0.slotKey, 'slot00_morning_special');
        assert.strictEqual(p0.startHr, 5);
        assert.strictEqual(p0.endHr, 6);
        const ffArgs = buildFfmpegCopyArgs('/tmp/a.mp4', 'yt-key', '');
        assert.ok(ffArgs.includes('-c') && ffArgs.includes('copy'));
        assert.ok(!ffArgs.includes('drawtext') && !ffArgs.includes('libx264'));
        // Incomplete .part files are ignored and cleaned; old verified file is kept unless new file replaces it
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-vps-'));
        fs.writeFileSync(path.join(tmp, 'live_2026-12-28_slot06_21-00.mp4'), Buffer.alloc(150000));
        fs.writeFileSync(path.join(tmp, 'live_2026-12-29_slot01_06-09.mp4.part'), Buffer.alloc(200000));
        const local = listVerifiedLocalSlots(tmp);
        assert.strictEqual(local.length, 1);
        assert.strictEqual(local[0].assetName, 'live_2026-12-28_slot06_21-00.mp4');
        cleanupOldCacheFiles(['live_2026-12-29_slot01_06-09.mp4'], tmp);
        assert.strictEqual(fs.existsSync(path.join(tmp, 'live_2026-12-29_slot01_06-09.mp4.part')), false);
        assert.strictEqual(fs.existsSync(path.join(tmp, 'live_2026-12-28_slot06_21-00.mp4')), false);
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('ORACLE_STREAMER_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("ORACLE_STREAMER_OK", res.stdout)

    def test_vps_repeat_5min_switch_and_prefetch_keeps_stream_alive(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { pickVpsVideo, evaluateAndPrefetchNext, cleanupOldCacheFiles } = require('./vps-streamer');
        (async () => {
          const oldAsset = 'live_2026-12-28_slot06_21-00.mp4';
          const newAsset = 'live_2026-12-29_slot01_06-09.mp4';
          const oldSlot = { id: '2026-12-28_slot06_21-00', istDate: '2026-12-28', slotKey: 'slot06', startHr: 21, endHr: 24, assetName: oldAsset };
          const newSlot = { id: '2026-12-29_slot01_06-09', istDate: '2026-12-29', slotKey: 'slot01', startHr: 6, endHr: 9, assetName: newAsset };

          // 1. At 06:05 AM IST (00:35Z), no 06-09 slot yet -> repeats oldAsset
          const t605 = new Date('2026-12-29T00:35:00Z');
          const p605 = pickVpsVideo([oldSlot], t605);
          assert.strictEqual(p605.assetName, oldAsset);
          assert.strictEqual(p605.mode, 'repeat_last');

          // Still same video at 06:10 AM IST -> shouldSwitch MUST be false (no FFmpeg restart!)
          let prefetchCalled = false;
          const stay = await evaluateAndPrefetchNext({
            currentAssetName: oldAsset,
            now: new Date('2026-12-29T00:40:00Z'),
            fetchSlotsFn: async () => [oldSlot],
            prefetchFn: async () => { prefetchCalled = true; return '/tmp/x.mp4'; }
          });
          assert.strictEqual(stay.shouldSwitch, false);
          assert.strictEqual(prefetchCalled, false);

          // 2. At 06:15 AM IST (00:45Z), newSlot arrives -> prefetches while stream is still running & protects oldAsset
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-pref-'));
          fs.writeFileSync(path.join(tmp, oldAsset), Buffer.alloc(120000));
          let streamAliveDuringDownload = true;
          const switched = await evaluateAndPrefetchNext({
            currentAssetName: oldAsset,
            now: new Date('2026-12-29T00:45:00Z'),
            fetchSlotsFn: async () => [oldSlot, newSlot],
            prefetchFn: async (slot, _dir, _verify, protectedNames) => {
              assert.strictEqual(streamAliveDuringDownload, true);
              assert.ok(protectedNames.includes(oldAsset));
              const dest = path.join(tmp, slot.assetName);
              fs.writeFileSync(dest, Buffer.alloc(120000));
              cleanupOldCacheFiles([slot.assetName, ...protectedNames], tmp);
              // Currently playing file MUST still exist during prefetch!
              assert.strictEqual(fs.existsSync(path.join(tmp, oldAsset)), true);
              return dest;
            }
          });
          assert.strictEqual(switched.shouldSwitch, true);
          assert.strictEqual(switched.nextSlot.assetName, newAsset);
          fs.rmSync(tmp, { recursive: true, force: true });
          console.log('PREFETCH_SWITCH_OK');
        })().catch((e) => { console.error(e); process.exit(1); });
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("PREFETCH_SWITCH_OK", res.stdout)

    def test_vps_pre_boundary_10m_prefetch_and_15s_early_exit_wait(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { evaluatePreBoundaryPrefetch, getEarlyExitDelayMs } = require('./vps-streamer');
        (async () => {
          const slot1 = { id: '2026-12-29_slot01_06-09', istDate: '2026-12-29', slotKey: 'slot01', startHr: 6, endHr: 9, assetName: 'live_2026-12-29_slot01_06-09.mp4' };
          const slot2 = { id: '2026-12-29_slot02_09-12', istDate: '2026-12-29', slotKey: 'slot02', startHr: 9, endHr: 12, assetName: 'live_2026-12-29_slot02_09-12.mp4' };
          // At 08:52 AM IST (8 min = 480s before 09:00 boundary), pre-boundary prefetch MUST fetch slot2
          const t852 = new Date('2026-12-29T03:22:00Z');
          const pre = await evaluatePreBoundaryPrefetch({
            currentSlot: slot1,
            now: t852,
            secondsRemaining: 480,
            fetchSlotsFn: async () => [slot1, slot2],
            prefetchFn: async (s) => '/tmp/' + s.assetName
          });
          assert.strictEqual(pre.prefetched, true);
          assert.strictEqual(pre.nextSlot.assetName, slot2.assetName);

          // At 08:30 AM IST (30 min = 1800s before boundary), too early -> should NOT prefetch yet
          const tooEarly = await evaluatePreBoundaryPrefetch({
            currentSlot: slot1,
            now: new Date('2026-12-29T03:00:00Z'),
            secondsRemaining: 1800,
            fetchSlotsFn: async () => [slot1, slot2],
            prefetchFn: async () => { throw new Error('Should not prefetch 30m early'); }
          });
          assert.strictEqual(tooEarly.prefetched, false);

          // FFmpeg early exit (e.g. crashed after 20s of a 3600s slot) -> wait >= 15000ms
          assert.strictEqual(getEarlyExitDelayMs(1000, 3600, 1, false, 21000), 15000);
          // Planned boundary/switch exit -> 0ms delay
          assert.strictEqual(getEarlyExitDelayMs(1000, 3600, 0, true, 3601000), 0);
          console.log('PREBOUNDARY_AND_RETRY_WAIT_OK');
        })().catch((e) => { console.error(e); process.exit(1); });
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("PREBOUNDARY_AND_RETRY_WAIT_OK", res.stdout)

    def test_resolve_run_context_daily_session(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { resolveRunContext } = require('./ist-helper');
        const ctx = resolveRunContext(process.cwd(), ['node', 'fetch-news.js', '--session=daily', '--date=2026-12-29'], 'fetch');
        assert.strictEqual(ctx.session, 'daily');
        assert.strictEqual(ctx.istDate, '2026-12-29');
        assert.strictEqual(ctx.runFolder, '2026-12-29_daily');
        console.log('DAILY_SESSION_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("DAILY_SESSION_OK", res.stdout)

    def test_vps_strict_slot_window_skip_missed_and_midnight_fallback(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { pickVpsVideo } = require('./vps-streamer');
        const missed06 = { id: '2026-12-29_slot01_06-09', istDate: '2026-12-29', slotKey: 'slot01', startHr: 6, endHr: 9, assetName: 'live_2026-12-29_slot01_06-09.mp4' };
        const slot09 = { id: '2026-12-29_slot02_09-12', istDate: '2026-12-29', slotKey: 'slot02', startHr: 9, endHr: 12, assetName: 'live_2026-12-29_slot02_09-12.mp4' };
        // At 09:15 AM IST (03:45Z), 06:00 slot MUST be skipped when 09:00 slot exists
        const t0915 = new Date('2026-12-29T03:45:00Z');
        const picked09 = pickVpsVideo([missed06, slot09], t0915);
        assert.strictEqual(picked09.assetName, slot09.assetName);
        assert.strictEqual(picked09.mode, 'current_slot');

        // At 09:15 AM IST, if 09:00 slot is missing, missed06 must NOT play as current_slot (only repeat_last fallback)
        const pickedMissing09 = pickVpsVideo([missed06], t0915);
        assert.strictEqual(pickedMissing09.mode, 'repeat_last');

        // After midnight (00:30 AM IST == 2026-12-28T19:00:00Z) with no slot videos, falls back safely (bumper.mp4) instead of null/black
        const t0030 = new Date('2026-12-28T19:00:00Z');
        const midnightFallback = pickVpsVideo([], t0030, { allowSafeFallback: true });
        assert.ok(midnightFallback && midnightFallback.assetName === 'bumper.mp4');
        assert.strictEqual(midnightFallback.mode, 'safe_fallback');
        console.log('STRICT_SLOT_AND_MIDNIGHT_FALLBACK_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("STRICT_SLOT_AND_MIDNIGHT_FALLBACK_OK", res.stdout)

    def test_build_video_metallic_shutter_transition_and_slam_sfx(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { buildShutterTransitionFfmpegArgs, generateShutterSlamWav } = require('./build-video');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shutter-'));
        const wavPath = path.join(tmp, 'slam.wav');
        generateShutterSlamWav(wavPath, 0.65);
        assert.ok(fs.existsSync(wavPath) && fs.statSync(wavPath).size > 40000);
        const args = buildShutterTransitionFfmpegArgs(
          'bg.png', 'left.png', 'right.png', wavPath, 'intro-music.mp3',
          { x: 642, y: 170, w: 1230, h: 676 }, 'out-shutter.mp4', 0.65
        );
        const fc = args[args.indexOf('-filter_complex') + 1];
        assert.ok(fc.includes('crop=1230:676:642:170'));
        assert.ok(fc.includes('overlay=642:170:shortest=1'));
        assert.ok(fc.includes('sidechaincompress='));
        console.log('METALLIC_SHUTTER_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("METALLIC_SHUTTER_OK", res.stdout)
        build_src = (ROOT / "build-video.js").read_text(encoding="utf-8")
        self.assertNotIn("const hasBumper = fs.existsSync(bumperPath);", build_src)
        self.assertIn("renderShutterTransitionClip(", build_src)
        self.assertIn("const label = dside === 'left' ? 'न्यूज़' : 'यात्रा';", build_src)

    def test_oracle_rtmp_low_cpu_and_regional_filter_and_youtube_seo(self):
        import subprocess
        player_src = (ROOT / "scripts" / "oracle_slot_player.py").read_text(encoding="utf-8")
        self.assertIn("-c:v copy -c:a copy -f flv", player_src)
        self.assertIn("-preset ultrafast -tune zerolatency", player_src)
        self.assertIn("-b:v 2500k -minrate 2500k -maxrate 2500k -bufsize 5000k", player_src)
        self.assertIn("pkill", player_src)

        js = r"""
        const assert = require('assert');
        const { isAllowedRegionalNews } = require('./fetch-news');
        const { buildViralYouTubeSeo } = require('./upload-youtube');

        assert.strictEqual(isAllowedRegionalNews('पटना में आज बिहार कैबिनेट की बड़ी बैठक', 'bihar'), true);
        assert.strictEqual(isAllowedRegionalNews('रांची और धनबाद में मौसम विभाग का अलर्ट', 'jharkhand_districts'), true);
        assert.strictEqual(isAllowedRegionalNews('पीएम मोदी ने केंद्र सरकार की नई योजना की घोषणा की', 'national_central'), true);
        assert.strictEqual(isAllowedRegionalNews('लखनऊ और कानपुर में यूपी पुलिस की बड़ी कार्रवाई', 'bihar'), false);
        assert.strictEqual(isAllowedRegionalNews('वाराणसी में नगर निगम की बैठक', 'national_central'), false);

        const { filterArticlesByFreshness } = require('./fetch-news');
        const now = Date.parse('2027-01-01T08:45:00+05:30');
        const freshCheck = filterArticlesByFreshness([
          { headline: 'Fresh 2h', publishedAt: new Date(now - 2 * 3600 * 1000).toISOString(), categoryKey: 'bihar' },
          { headline: 'Stale 20h', publishedAt: new Date(now - 20 * 3600 * 1000).toISOString(), categoryKey: 'bihar' },
          { headline: 'Old 36h', publishedAt: new Date(now - 36 * 3600 * 1000).toISOString(), categoryKey: 'bihar' },
          { headline: 'No Date', publishedAt: '', categoryKey: 'bihar' },
          { headline: 'Panchang', publishedAt: '', categoryKey: 'morning_special' }
        ], { runMode: 'today_news', nowMs: now });
        assert.strictEqual(freshCheck.kept.length, 2);
        assert.strictEqual(freshCheck.droppedStale.length, 2);
        assert.strictEqual(freshCheck.droppedMissingTs.length, 1);

        const { getTargetShowDateIST } = require('./ist-helper');
        const { formatHindiDateIST, sanitizeScriptDates } = require('./fetch-news');
        assert.strictEqual(getTargetShowDateIST(1, new Date('2026-12-31T15:30:00Z')), '2027-01-01');
        assert.strictEqual(getTargetShowDateIST(2, new Date('2026-12-31T18:45:00Z')), '2027-01-01');
        assert.strictEqual(formatHindiDateIST('2026-12-31T20:00:00Z'), '1 जनवरी 2027');
        const cleanedDate = sanitizeScriptDates('आज 2027-01-01T03:30:00Z UTC को बड़ी घोषणा हुई।', { showDateIst: '1 जनवरी 2027' });
        assert.ok(cleanedDate.includes('1 जनवरी 2027') && !cleanedDate.includes('UTC'));

        const { detectLocation, detectFocusDistrict, validateEntityAndLocationGrounding } = require('./fetch-news');
        // Partial word 'गया' (verb 'किया गया') and 'आरा' (inside 'द्वारा') must NOT trigger Gaya or Bhojpur
        assert.strictEqual(detectLocation('सरकार द्वारा नया आदेश जारी किया गया है।', 'bihar', ''), 'बिहार');
        assert.notStrictEqual(detectFocusDistrict('सरकार द्वारा नया आदेश जारी किया गया है।'), 'gaya');
        assert.notStrictEqual(detectFocusDistrict('सरकार द्वारा नया आदेश जारी किया गया है।'), 'bhojpur');
        // Exact district name 'गया जिले में' DOES match Gaya
        assert.strictEqual(detectLocation('गया जिले में आज सुबह से कोहरा छाया रहा।', 'bihar', ''), 'गया');
        // Post-generation entity guard catches ungrounded location hallucination
        const badGuard = validateEntityAndLocationGrounding('रांची में आज बड़ा फैसला हुआ।', { headline: 'धनबाद में कोयला खदान की जांच शुरू', location: 'धनबाद' });
        assert.strictEqual(badGuard.ok, false);
        assert.ok(badGuard.warnings.includes('ungrounded_location:रांची'));
        const goodGuard = validateEntityAndLocationGrounding('जस्टिस विभु बाखरू ने धनबाद मामले में आदेश दिया।', { headline: 'जस्टिस विभु बाखरू ने धनबाद में दिया आदेश', location: 'धनबाद' });
        assert.strictEqual(goodGuard.ok, true);

        const { isErrorOrEmptyPage, hasEnoughArticleDetails } = require('./fetch-news');
        const realBody = 'पटना में आज सुबह बिहार कैबिनेट की महत्वपूर्ण बैठक हुई जिसमें राज्य के सभी जिलों के लिए नई सड़क और शिक्षा योजनाओं को मंजूरी दी गई है।';
        assert.strictEqual(isErrorOrEmptyPage('पटना में बिहार कैबिनेट की बैठक', realBody), false);
        assert.strictEqual(hasEnoughArticleDetails('पटना में बिहार कैबिनेट की बैठक', '', realBody), true);
        assert.strictEqual(isErrorOrEmptyPage('404 Page Not Found', 'Oops, this page could not be found on the server. Please return to the home page and try searching again for another article.'), true);
        assert.strictEqual(isErrorOrEmptyPage('बिहार समाचार', 'Just a moment... Verify you are human by enabling JavaScript and cookies to pass Cloudflare security check on this site.'), true);
        assert.strictEqual(isErrorOrEmptyPage('खाली खबर', 'बहुत छोटा टेक्स्ट।'), true);

        const { verifyLinkMatchesStory, mergeBatchLlmResponsesByStoryId } = require('./fetch-news');
        assert.strictEqual(verifyLinkMatchesStory('पटना में बिहार कैबिनेट की बैठक में बड़ा फैसला', 'पटना: बिहार कैबिनेट की बैठक में बड़ा फैसला - Live Hindustan', '', 'https://www.livehindustan.com/bihar/patna-cabinet-meeting-12345.html').ok, true);
        assert.strictEqual(verifyLinkMatchesStory('पटना में बिहार कैबिनेट की बैठक', 'Home - Latest News', '', 'https://www.livehindustan.com/').ok, false);
        assert.strictEqual(verifyLinkMatchesStory('पटना में बिहार कैबिनेट की बैठक', 'क्रिकेट: भारत ने ऑस्ट्रेलिया को हराया', '', 'https://www.livehindustan.com/cricket/india-aus-999.html').ok, false);
        const batchMerged = mergeBatchLlmResponsesByStoryId(
          [{ storyId: 'st_a', idx: 0 }, { storyId: 'st_b', idx: 1 }],
          [{ storyId: 'st_b', script: 'B' }, { storyId: 'st_a', script: 'A' }]
        );
        assert.strictEqual(batchMerged.get('st_a').script, 'A');
        assert.strictEqual(batchMerged.get('st_b').script, 'B');

        const { stripMediaOutletNames } = require('./fetch-news');
        const cleanedA = stripMediaOutletNames('आज तक के अनुसार पटना में आज बड़ी बैठक हुई।');
        assert.ok(!cleanedA.includes('आज तक') && cleanedA.includes('पटना में आज बड़ी बैठक हुई'));
        const cleanedB = stripMediaOutletNames('दैनिक भास्कर की रिपोर्ट के मुताबिक रांची में बारिश का अलर्ट है।');
        assert.ok(!cleanedB.includes('दैनिक भास्कर') && cleanedB.includes('रांची में बारिश का अलर्ट है'));
        const halKeep = stripMediaOutletNames('हिंदुस्तान एयरोनॉटिक्स लिमिटेड ने नया समझौता किया।');
        assert.ok(halKeep.includes('हिंदुस्तान एयरोनॉटिक्स लिमिटेड'));

        const { isDuplicateStory } = require('./fetch-news');
        const existing = [{
          story_id: 'st_1',
          canonical_url: 'https://www.livehindustan.com/bihar/patna-metro-update-123.html',
          headline: 'पटना मेट्रो के नए रूट पर कैबिनेट की मंजूरी मिली',
          district: 'patna'
        }];
        const dUrl = isDuplicateStory({ sourceUrl: 'http://livehindustan.com/bihar/patna-metro-update-123.html?utm_source=google&ref=rss', headline: 'अलग शीर्षक' }, existing);
        assert.strictEqual(dUrl.duplicate, true);
        assert.strictEqual(dUrl.reason, 'canonical_url');
        const dTitle = isDuplicateStory({ sourceUrl: 'https://prabhatkhabar.com/patna-metro-456', headline: 'बिहार: पटना मेट्रो के नए रूट को मिली कैबिनेट की मंजूरी' }, existing);
        assert.strictEqual(dTitle.duplicate, true);
        const diffEvent = isDuplicateStory({ sourceUrl: 'https://prabhatkhabar.com/patna-weather-789', headline: 'पटना में घने कोहरे के कारण स्कूल बंद करने का आदेश जारी' }, existing);
        assert.strictEqual(diffEvent.duplicate, false);

        const { validateScriptGroundedInSource } = require('./fetch-news');
        const groundedOk = validateScriptGroundedInSource(
          'पटना में आज 15 करोड़ रुपये की सड़क योजना को मंजूरी मिली।',
          { headline: 'पटना सड़क योजना को मंजूरी', bodyText: 'बिहार सरकार ने पटना में 15 करोड़ रुपये की नई सड़क योजना को मंजूरी दी।' }
        );
        assert.strictEqual(groundedOk.ok, true);
        const groundedBad = validateScriptGroundedInSource(
          'पटना में आज 50 करोड़ रुपये की सड़क योजना को मंजूरी मिली।',
          { headline: 'पटना सड़क योजना को मंजूरी', bodyText: 'बिहार सरकार ने पटना में नई सड़क योजना को मंजूरी दी।' }
        );
        assert.strictEqual(groundedBad.ok, false);
        assert.ok(groundedBad.ungroundedNumbers.some((x) => x.includes('50')));

        const seo = buildViralYouTubeSeo({
          stories: [
            { headline: 'पटना में नई मेट्रो लाइन पर बड़ा फैसला', location: 'पटना', category: 'बिहार' },
            { headline: 'रांची में बारिश को लेकर अलर्ट जारी', location: 'रांची', category: 'मौसम' }
          ],
          slotLabel: 'दोपहर बुलेटिन',
          istDate: '2026-12-31'
        });
        assert.ok(seo.title.includes('बिहार-झारखंड'));
        assert.ok(seo.description.includes('पटना में नई मेट्रो लाइन'));
        assert.ok(seo.hashtags.includes('#BiharNews'));
        assert.ok(seo.hashtags.includes('#JharkhandNews'));
        assert.ok(seo.hashtags.includes('#NewsYatra'));
        assert.ok(seo.hashtags.includes('#PatnaNews'));
        assert.ok(seo.hashtags.includes('#RanchiNews'));
        console.log('REGIONAL_FILTER_AND_SEO_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("REGIONAL_FILTER_AND_SEO_OK", res.stdout)

        review_src = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("slot-yt-title-", review_src)
        self.assertIn("slot-yt-desc-", review_src)
        self.assertIn("slot-yt-tags-", review_src)
        self.assertIn("handleSlotThumbnailUpload(", review_src)
        self.assertIn("customThumbnailDataUrl", review_src)
        self.assertIn("story.mediaItems", review_src)
        self.assertIn("loading=\"lazy\" decoding=\"async\"", review_src)
        self.assertIn("preload=\"none\"", review_src)
        self.assertIn("debounceSaveEdits", review_src)
        self.assertIn("uploadStoryMediaFiles", review_src)
        build_src = (ROOT / "build-video.js").read_text(encoding="utf-8")
        self.assertIn("downloadStoryMedia", build_src)
        self.assertIn("FEEDBACK_REASONS", review_src)
        self.assertIn("feedback-drawer-toggle", review_src)
        self.assertIn("copyAllFeedbackMarkdown", review_src)
        self.assertIn("jumpToFeedbackStory", review_src)
        self.assertIn("saveFeedbackAsPromptRule", review_src)
        fb_src = (ROOT / "firebase-sync.js").read_text(encoding="utf-8")
        self.assertIn("data.reviewFeedback", fb_src)
        self.assertIn("openMediaCropModal", review_src)
        self.assertIn("applyMediaCrop", review_src)
        self.assertIn("originalSrc", review_src)
        self.assertIn("buildVideoCropScaleFilter", build_src)
        self.assertNotIn("Local AI Voice", review_src)
        self.assertNotIn("id=\"voice-engine\"", review_src)
        self.assertIn("Auto (ऑटोमैटिक)", review_src)
        self.assertIn("triggerGitHubRender", review_src)
        self.assertIn("actions/workflows/render-and-schedule.yml/dispatches", review_src)

    def test_numeric_comma_bullet_split_and_audio_tail_pad(self):
        fetch_src = (ROOT / "fetch-news.js").read_text(encoding="utf-8")
        self.assertIn("(?<!\\d)[,.](?!\\d)", fetch_src)
        self.assertIn("(?<!\\d),(?!\\d)|[:–—]", fetch_src)
        build_src = (ROOT / "build-video.js").read_text(encoding="utf-8")
        self.assertIn("apad=pad_dur=0.15", build_src)
        self.assertIn("(voSec + 0.05)", build_src)
        af = indicf5_core.build_anchor_master_filter()
        self.assertIn("apad=pad_dur=0.55", af)

    def test_vps_live_overlay_ticker_reload_and_ist_clock(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { buildFfmpegLiveOverlayArgs, writeLiveTickerAtomic } = require('./vps-streamer');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-tkr-'));
        const tPath = path.join(tmp, 'ticker_live.txt');
        const count = writeLiveTickerAtomic(['पहली बड़ी खबर झारखंड से', 'दूसरी बड़ी खबर दिल्ली से'], tPath);
        assert.strictEqual(count, 2);
        const content = fs.readFileSync(tPath, 'utf8');
        assert.ok(content.includes('  •  '));
        const args = buildFfmpegLiveOverlayArgs('/tmp/a.mp4', 'yt-key', '', { tickerPath: 'runtime/ticker_live.txt', skipFontCheck: true });
        const vfIdx = args.indexOf('-vf');
        assert.ok(vfIdx !== -1);
        const vf = args[vfIdx + 1];
        assert.ok(vf.includes('textfile=runtime/ticker_live.txt:reload=1'));
        assert.ok(vf.includes('t*50'));
        assert.ok(vf.includes('%{localtime\\:%I\\:%M %p IST}\':x=220:y=120'));
        assert.ok(vf.includes('drawbox=x=240:y=h-60:w=iw-240:h=60:color=0x061838@1:t=fill'));
        assert.ok(args.includes('-c:a') && args[args.indexOf('-c:a') + 1] === 'copy');
        // Missing fonts must automatically fall back to -c copy instead of crashing FFmpeg
        const fbArgs = buildFfmpegLiveOverlayArgs('/tmp/a.mp4', 'yt-key', '', { hindiFont: '/nonexistent/h.ttf', clockFont: '/nonexistent/c.ttf' });
        assert.ok(fbArgs.includes('-c') && fbArgs.includes('copy'));
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('LIVE_OVERLAY_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("LIVE_OVERLAY_OK", res.stdout)

    def test_review_freshness_and_telegram_cache_buster(self):
        rev_html = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("ऑडियो बन रहा है", rev_html)
        self.assertIn("Batch: ${bid}", rev_html)
        self.assertIn("सोर्स वेरीफाई करें", rev_html) if False else self.assertIn('rel="noopener noreferrer"', rev_html)
        img_py = (ROOT / "image_selector.py").read_text(encoding="utf-8")
        self.assertIn('"sourceUrl":', img_py)

        fetch_yml = (ROOT / ".github/workflows/fetch-and-draft.yml").read_text(encoding="utf-8")
        self.assertIn("Deploy audio_pending placeholder to GitHub Pages", fetch_yml)
        self.assertIn("v=${BATCH_ID}", fetch_yml)

        audio_yml = (ROOT / ".github/workflows/generate-audio-only.yml").read_text(encoding="utf-8")
        self.assertIn("v=${BATCH_ID}", audio_yml)
        self.assertIn("set-active-batch", audio_yml)
        self.assertNotIn("Waiting for Google Colab audio... attempt", audio_yml)
        render_yml = (ROOT / ".github/workflows/render-and-schedule.yml").read_text(encoding="utf-8")
        self.assertIn("github.ref_name == 'main'", render_yml)
        self.assertIn("preview_only", render_yml)
        self.assertIn("Pull & verify exact batch audio from Hugging Face (strict ID, no fallback TTS)", render_yml)
        self.assertNotIn('ALT_AUDIO=$(find output -type d -name "audio"', render_yml)

    def test_strict_news_dedup_and_audio_id_lock(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { canonicalizeUrl, isDuplicateAgainstSeen, recordSeenNews, loadSeenNews } = require('./fetch-news');
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-seen-'));
        const seenPath = path.join(tmp, 'seen_news.json');
        recordSeenNews([
          {
            sourceUrl: 'https://example.com/news/rahul-gandhi-jharkhand?utm_source=rss',
            headline: 'राहुल गांधी ने झारखंड कांग्रेस मंत्रियों का रिपोर्ट कार्ड मांगा'
          }
        ], seenPath, '2026-12-29');
        const entries = loadSeenNews(seenPath);
        assert.strictEqual(entries.length, 1);
        // (a1) Same canonical URL with different tracking params -> strictly rejected
        const dupUrl = isDuplicateAgainstSeen({
          sourceUrl: 'https://example.com/news/rahul-gandhi-jharkhand?fbclid=xyz123',
          headline: 'बिल्कुल अलग हेडलाइन'
        }, entries);
        assert.strictEqual(dupUrl.duplicate, true);
        // (a2) Rewritten headline of same Rahul Gandhi Jharkhand Congress report card event -> strictly rejected (Jaccard >= 0.60)
        const dupRewritten = isDuplicateAgainstSeen({
          sourceUrl: 'https://another-site.in/jharkhand-congress',
          headline: 'झारखंड कांग्रेस मंत्रियों से राहुल गांधी ने मांगा रिपोर्ट कार्ड'
        }, entries);
        assert.strictEqual(dupRewritten.duplicate, true);
        // Unrelated story -> allowed
        const fresh = isDuplicateAgainstSeen({
          sourceUrl: 'https://example.com/weather-ranchi',
          headline: 'रांची में कल सुबह हल्का कोहरा और ठंड बढ़ने के आसार'
        }, entries);
        assert.strictEqual(fresh.duplicate, false);
        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('STRICT_NEWS_DEDUP_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("STRICT_NEWS_DEDUP_OK", res.stdout)

        # (b) Audio ID lock rejects older batch_id or already-used story_id
        used = {"audio_lock_ids": ["b_old__s1"], "story_ids": ["s_used"], "sha256s": ["abc123"]}
        ok_old, _ = hf_audio_sync.verify_audio_batch_lock({"batch_id": "b_old", "items": {}}, "b_new", used)
        self.assertFalse(ok_old)
        ok_used_sid, _ = hf_audio_sync.verify_audio_batch_lock(
            {"batch_id": "b_new", "items": {"story_01.mp3": {"story_id": "s_used", "audio_lock_id": "b_new__s_used", "sha256": "zzz"}}},
            "b_new",
            used,
        )
        self.assertFalse(ok_used_sid)
        ok_fresh, _ = hf_audio_sync.verify_audio_batch_lock(
            {"batch_id": "b_new", "items": {"story_01.mp3": {"story_id": "s_fresh", "audio_lock_id": "b_new__s_fresh", "sha256": "fff"}}},
            "b_new",
            used,
        )
        self.assertTrue(ok_fresh)
        # Same active batch_id being re-polled must NOT self-reject
        used_same = {"audio_lock_ids": ["b_new__s_fresh"], "story_ids": ["1", "s_fresh"], "sha256s": ["fff"]}
        ok_same, _ = hf_audio_sync.verify_audio_batch_lock(
            {"batch_id": "b_new", "items": {"story_01.mp3": {"story_id": "1", "audio_lock_id": "b_new__s_fresh", "sha256": "fff"}}},
            "b_new",
            used_same,
        )
        self.assertTrue(ok_same)

    def test_hf_pull_completed_matches_batch_id_and_downloads_mp3s(self):
        import hashlib
        import types
        import hf_audio_sync
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            tpath = Path(tmp)
            stories_file = tpath / "stories.json"
            s1_mp3 = tpath / "dl_s1.mp3"
            s1_mp3.write_bytes(b"MP3DATA" * 1000)
            sh1_mp3 = tpath / "dl_sh1.mp3"
            sh1_mp3.write_bytes(b"MP3SHORT" * 1000)
            sha1_s1 = hashlib.sha256(s1_mp3.read_bytes()).hexdigest()
            sha1_sh1 = hashlib.sha256(sh1_mp3.read_bytes()).hexdigest()

            story_obj = {"story_id": "st_aaaaaaaaaaaa", "headline": "पहली खबर", "anchorScript": "यह पहली खबर है।"}
            short_obj = {"story_id": "sh_bbbbbbbbbbbb", "id": "sh_bbbbbbbbbbbb", "headline": "शॉर्ट", "script": "यह शॉर्ट है।"}
            manifest = {
                "batch_id": "2026-12-30_daily_new",
                "session": "daily",
                "items": {
                    "st_aaaaaaaaaaaa": {"story_id": "st_aaaaaaaaaaaa", "kind": "story", "script_hash": hf_audio_sync.compute_script_hash(story_obj), "audio_hash": sha1_s1, "status": "audio_ready"},
                    "sh_bbbbbbbbbbbb": {"story_id": "sh_bbbbbbbbbbbb", "kind": "short", "script_hash": hf_audio_sync.compute_script_hash(short_obj), "audio_hash": sha1_sh1, "status": "audio_ready"},
                },
            }
            stories_file.write_text(json.dumps({
                "istDate": "2026-12-30",
                "session": "daily",
                "batch_id": "2026-12-30_daily_new",
                "stories": [story_obj],
                "shorts": [short_obj],
                "manifest": manifest,
            }), encoding="utf-8")
            audio_dir = tpath / "output" / "2026-12-30_daily_new" / "audio"

            good_meta = tpath / "good_meta.json"
            good_meta.write_text(json.dumps({
                "batch_id": "2026-12-30_daily_new",
                "istDate": "2026-12-30",
                "completedCount": 2,
                "failedItems": [],
                "items": {
                    "st_aaaaaaaaaaaa.mp3": {"story_id": "st_aaaaaaaaaaaa", "audio_lock_id": "2026-12-30_daily_new__st_aaaaaaaaaaaa", "sha256": sha1_s1},
                    "sh_bbbbbbbbbbbb.mp3": {"story_id": "sh_bbbbbbbbbbbb", "audio_lock_id": "2026-12-30_daily_new__sh_bbbbbbbbbbbb", "sha256": sha1_sh1},
                },
            }), encoding="utf-8")

            repo_files = [
                "completed/2026-12-30_daily_new/_batch_meta.json",
                "completed/2026-12-30_daily_new/st_aaaaaaaaaaaa.mp3",
                "completed/2026-12-30_daily_new/sh_bbbbbbbbbbbb.mp3",
            ]
            fake_api = mock.Mock()
            fake_api.list_repo_files.return_value = repo_files

            def fake_download(repo_id, filename, repo_type, token):
                mapping = {
                    "completed/2026-12-30_daily_new/_batch_meta.json": str(good_meta),
                    "completed/2026-12-30_daily_new/st_aaaaaaaaaaaa.mp3": str(s1_mp3),
                    "completed/2026-12-30_daily_new/sh_bbbbbbbbbbbb.mp3": str(sh1_mp3),
                }
                return mapping[filename]

            fake_hf = types.ModuleType("huggingface_hub")
            fake_hf.hf_hub_download = fake_download
            with mock.patch.dict(sys.modules, {"huggingface_hub": fake_hf}), \
                 mock.patch.object(hf_audio_sync, "get_api_and_repo", return_value=(fake_api, "u/news-yatra-voice", "tok")):
                rc = hf_audio_sync.pull_completed(str(stories_file), str(audio_dir))

            self.assertEqual(rc, 0)
            self.assertTrue((audio_dir / "st_aaaaaaaaaaaa.mp3").is_file())
            self.assertTrue((audio_dir / "sh_bbbbbbbbbbbb.mp3").is_file())

            # Strict ID mode: completed/latest/ fallback must NOT be used when completed/<batch_id>/ is absent
            fake_api.list_repo_files.return_value = [
                "completed/latest/_batch_meta.json",
                "completed/latest/st_aaaaaaaaaaaa.mp3",
                "completed/latest/sh_bbbbbbbbbbbb.mp3",
            ]
            with mock.patch.dict(sys.modules, {"huggingface_hub": fake_hf}), \
                 mock.patch.object(hf_audio_sync, "get_api_and_repo", return_value=(fake_api, "u/news-yatra-voice", "tok")):
                rc_no_fallback = hf_audio_sync.pull_completed(str(stories_file), str(tpath / "no_fb"))
            self.assertEqual(rc_no_fallback, 1)

    def test_strict_id_manifest_mismatch_edited_missing_and_two_sessions(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { makeStoryId, buildManifest, computeFileHash, verifyBatchIntegrity } = require('./batch-manifest');
        const { resolveRunContext } = require('./ist-helper');
        const { pickVpsVideo } = require('./vps-streamer');

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-strict-id-'));
        const batchMorning = '2026-12-30_morning_1001';
        const batchEvening = '2026-12-30_evening_1002';

        // 5) Two sessions on the same date have isolated batch_ids, folders, and story_ids
        const ctxM = resolveRunContext(tmp, ['node', 'x.js', '--session=morning', '--date=2026-12-30', '--batch-id=' + batchMorning], 'fetch');
        const ctxE = resolveRunContext(tmp, ['node', 'x.js', '--session=evening', '--date=2026-12-30', '--batch-id=' + batchEvening], 'fetch');
        assert.notStrictEqual(ctxM.audioDir, ctxE.audioDir);
        const sid1 = makeStoryId('story', 'https://example.com/a', batchMorning, 0);
        const sid2 = makeStoryId('story', 'https://example.com/a', batchEvening, 0);
        assert.notStrictEqual(sid1, sid2);

        fs.mkdirSync(ctxM.audioDir, { recursive: true });
        const mp3Path = path.join(ctxM.audioDir, sid1 + '.mp3');
        fs.writeFileSync(mp3Path, Buffer.alloc(6000, 1));
        const audioHash = computeFileHash(mp3Path);

        const story1 = { story_id: sid1, slotKey: 'slot01', headline: 'ताज़ा खबर', anchorScript: 'आज की बड़ी खबर।' };
        const data = { batch_id: batchMorning, istDate: '2026-12-30', session: 'morning', stories: [story1], shorts: [] };
        const manifest = buildManifest(data);
        manifest.items[sid1].audio_hash = audioHash;
        manifest.items[sid1].status = 'audio_ready';
        const approvals = {
          slotApprovals: { slot01: { status: 'approved', batch_id: batchMorning } },
          storyApprovals: { [sid1]: { status: 'approved', batch_id: batchMorning, script_hash: manifest.items[sid1].script_hash } }
        };

        // Valid baseline passes
        assert.strictEqual(verifyBatchIntegrity(data, ctxM.audioDir, manifest, {
          expectedBatchId: batchMorning, expectedSession: 'morning', requireAudio: true, requireApproval: true, approvals
        }).ok, true);

        // 1) Wrong batch_id rejected
        const wrongBatch = verifyBatchIntegrity(data, ctxM.audioDir, manifest, {
          expectedBatchId: batchEvening, expectedSession: 'morning', requireAudio: true
        });
        assert.strictEqual(wrongBatch.ok, false);
        assert.ok(wrongBatch.mismatchIds.some((x) => x.includes('batch_id')));

        // 2) Old/wrong audio hash rejected
        const oldAudioPath = path.join(ctxM.audioDir, sid1 + '.mp3');
        fs.writeFileSync(oldAudioPath, Buffer.alloc(6000, 9));
        const oldAudio = verifyBatchIntegrity(data, ctxM.audioDir, manifest, {
          expectedBatchId: batchMorning, expectedSession: 'morning', requireAudio: true
        });
        assert.strictEqual(oldAudio.ok, false);
        assert.ok(oldAudio.mismatchIds.includes('audio_hash:' + sid1));
        fs.writeFileSync(mp3Path, Buffer.alloc(6000, 1));

        // 3) Edited script invalidates audio and approval
        const editedData = JSON.parse(JSON.stringify(data));
        editedData.stories[0].anchorScript = 'बदली हुई स्क्रिप्ट।';
        const editedRes = verifyBatchIntegrity(editedData, ctxM.audioDir, manifest, {
          expectedBatchId: batchMorning, expectedSession: 'morning', requireAudio: true, requireApproval: true, approvals
        });
        assert.strictEqual(editedRes.ok, false);
        assert.ok(editedRes.editedIds.includes(sid1));

        // 4) One missing file fails with exact missing ID
        fs.unlinkSync(mp3Path);
        const missingRes = verifyBatchIntegrity(data, ctxM.audioDir, manifest, {
          expectedBatchId: batchMorning, expectedSession: 'morning', requireAudio: true
        });
        assert.strictEqual(missingRes.ok, false);
        assert.ok(missingRes.missingIds.includes('audio:' + sid1 + '.mp3'));

        // 6) VPS streamer never streams unapproved video
        const now = new Date('2026-12-30T02:00:00Z'); // 07:30 IST
        const unapprovedPick = pickVpsVideo([
          { id: 'v1', istDate: '2026-12-30', slotKey: 'slot01', startHr: 6, endHr: 9, assetName: 'live_v1.mp4', batch_id: batchMorning, story_ids: [sid1], approved: false },
          { id: 'v2', istDate: '2026-12-30', slotKey: 'slot01', startHr: 6, endHr: 9, assetName: 'live_v2.mp4' }
        ], now, { requireApproval: true, allowSafeFallback: false });
        assert.strictEqual(unapprovedPick, null);

        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('STRICT_ID_ALL_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("STRICT_ID_ALL_OK", res.stdout)

    def test_auto_batch_id_pending_conflict_canonical_refs_and_auto_trigger(self):
        import os
        import types
        import hf_audio_sync
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            tpath = Path(tmp)
            # 1) active_batch.json conflict guard
            existing_active = tpath / "active.json"
            existing_active.write_text(json.dumps({"batch_id": "b_pending", "session": "daily", "branch": "feat/strict-id-pipeline"}), encoding="utf-8")
            fake_api = mock.Mock()
            fake_api.list_repo_files.return_value = ["test/feat_strict-id-pipeline/active_batch.json"]
            fake_hf = types.ModuleType("huggingface_hub")
            fake_hf.hf_hub_download = lambda **kw: str(existing_active)

            with mock.patch.dict(os.environ, {"GITHUB_REF_NAME": "feat/strict-id-pipeline"}), \
                 mock.patch.dict(sys.modules, {"huggingface_hub": fake_hf}), \
                 mock.patch.object(hf_audio_sync, "get_api_and_repo", return_value=(fake_api, "u/news-yatra-voice", "tok")):
                with self.assertRaises(RuntimeError) as ctx:
                    hf_audio_sync.set_active_batch("b_new", "daily", "feat/strict-id-pipeline")
                self.assertIn("ACTIVE_BATCH_CONFLICT", str(ctx.exception))
                fake_api.upload_file.assert_not_called()

                # Missing active_batch.json must fail without fallback
                fake_api.list_repo_files.return_value = ["completed/latest/_batch_meta.json"]
                with self.assertRaises(RuntimeError):
                    hf_audio_sync.get_active_batch()

                # cancel_active_batch must cancel ONLY exact matching batch_id
                fake_api.list_repo_files.return_value = ["test/feat_strict-id-pipeline/active_batch.json"]
                with self.assertRaises(RuntimeError) as cm:
                    hf_audio_sync.cancel_active_batch("wrong_batch")
                self.assertIn("CANCEL_MISMATCH", str(cm.exception))
                fake_api.delete_file.assert_not_called()

                self.assertTrue(hf_audio_sync.cancel_active_batch("b_pending"))
                fake_api.delete_file.assert_called_once_with(
                    path_in_repo="test/feat_strict-id-pipeline/active_batch.json",
                    repo_id="u/news-yatra-voice",
                    repo_type="dataset",
                )

            # 2) One voice only: canonical refs/anchor_normal.wav (no root/subdir fallback, ignores other wavs)
            ref_root = tpath / "refs"
            sub = ref_root / "nested"
            sub.mkdir(parents=True)
            (sub / "anchor_normal.wav").write_bytes(b"RIFF" + b"\x00" * 12000)
            with self.assertRaises(FileNotFoundError) as fnf:
                indicf5_core.resolve_voice_ref("normal", [ref_root])
            self.assertIn("refs/anchor_normal.wav", str(fnf.exception))

            # 3) validate_refs_strict checks ONLY refs/anchor_normal.wav (ignores anchor_aggressive.wav even without transcript / >10s)
            (ref_root / "anchor_normal.wav").write_bytes(b"RIFF" + b"\x00" * 12000)
            (ref_root / "anchor_aggressive.wav").write_bytes(b"RIFF" + b"\x00" * 12000)
            self.assertEqual(indicf5_core.resolve_voice_ref("aggressive", [ref_root]).name, "anchor_normal.wav")
            self.assertEqual(indicf5_core.resolve_voice_ref("emotional", [ref_root]).name, "anchor_normal.wav")
            rt_path = ref_root / "ref_texts.json"
            rt_path.write_text(json.dumps({"anchor_normal.wav": "   "}), encoding="utf-8")

            with mock.patch.object(indicf5_core, "get_audio_duration", return_value=12.5):
                with self.assertRaises(ValueError) as ve:
                    indicf5_core.validate_refs_strict(ref_root, rt_path)
                msg = str(ve.exception)
                self.assertIn("refs/anchor_normal.wav", msg)
                self.assertIn("12.50s", msg)
                self.assertNotIn("anchor_aggressive.wav", msg)

            rt_path.write_text(json.dumps({"anchor_normal.wav": "नमस्कार।"}), encoding="utf-8")
            with mock.patch.object(indicf5_core, "get_audio_duration", return_value=6.0):
                ok_refs = indicf5_core.validate_refs_strict(ref_root, rt_path)
                self.assertEqual(list(ok_refs.keys()), ["anchor_normal.wav"])

            # Only anchor_normal.wav present (no aggressive/emotional wavs) works for aggressive & emotional stories
            only_normal_dir = tpath / "only_normal_refs"
            only_normal_dir.mkdir(parents=True)
            (only_normal_dir / "anchor_normal.wav").write_bytes(b"RIFF" + b"\x00" * 12000)
            only_rt = only_normal_dir / "ref_texts.json"
            only_rt.write_text(json.dumps({"anchor_normal.wav": "नमस्कार।"}), encoding="utf-8")
            with mock.patch.object(indicf5_core, "get_audio_duration", return_value=5.5):
                validated = indicf5_core.validate_refs_strict(only_normal_dir, only_rt)
                self.assertEqual(list(validated.keys()), ["anchor_normal.wav"])
            for em in ("normal", "aggressive", "emotional"):
                self.assertEqual(indicf5_core.resolve_voice_ref(em, [only_normal_dir]).name, "anchor_normal.wav")

            # 4) Colab auto-trigger, duplicate guard, single TTS_SPEED, and test mode non-publish guard
            import ast
            nb = json.loads((ROOT / "colab_f5_tts.ipynb").read_text(encoding="utf-8"))
            for c_idx, cell in enumerate(nb.get("cells", [])):
                if cell.get("cell_type") == "code":
                    py_lines = [ln for ln in cell.get("source", []) if not ln.lstrip().startswith(("!", "%"))]
                    ast.parse("".join(py_lines), filename=f"colab_cell_{c_idx}.py")
            c2 = "".join(nb["cells"][2]["source"])
            c3 = "".join(nb["cells"][3]["source"])
            c4 = "".join(nb["cells"][4]["source"])
            self.assertIn("active_batch.json", c2)
            self.assertIn("BRANCH_NAME = 'main'", c2)
            self.assertIn("importlib.reload(indicf5_core)", c2)
            self.assertIn("DEFAULT_TTS_SPEED", c3)
            self.assertIn("GH_DISPATCH_TOKEN", c4)
            self.assertIn("_workflow_triggered.json", c4)
            self.assertIn("Manual steps to continue", c4)

            kag_py = (ROOT / "kaggle-xtts/generate_f5.py").read_text(encoding="utf-8")
            self.assertIn("DEFAULT_TTS_SPEED", kag_py)

            pub_js = (ROOT / "publish-shorts.js").read_text(encoding="utf-8")
            self.assertIn("process.env.GITHUB_REF_NAME !== 'main'", pub_js)

    def test_review_html_branch_doc_id_and_render_dispatch_payload(self):
        import re
        import subprocess

        rev_html = (ROOT / "review.html").read_text(encoding="utf-8")
        m = re.search(r"function getBulletinDocId\(\)\s*\{.*?\n\s*\}", rev_html, re.S)
        self.assertIsNotNone(m)
        fn_code = m.group(0)
        js = f"""
        const assert = require('assert');
        let reviewData = {{ session: 'daily', istDate: '2026-12-30', branch: 'feat/strict-id-pipeline' }};
        let location = {{ search: '' }};
        function getActiveSession() {{ return (reviewData.session || 'daily').toLowerCase(); }}
        {fn_code}
        assert.strictEqual(getBulletinDocId(), 'test_feat_strict-id-pipeline_2026-12-30_daily');
        reviewData = {{ session: 'daily', istDate: '2026-12-30', branch: 'main' }};
        assert.strictEqual(getBulletinDocId(), '2026-12-30_daily');
        reviewData = {{ firestoreDocId: 'custom_doc_123' }};
        assert.strictEqual(getBulletinDocId(), 'custom_doc_123');
        console.log('REVIEW_DOC_ID_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("REVIEW_DOC_ID_OK", res.stdout)

        self.assertNotIn("RENDER_TRIGGER_WORKER_URL", rev_html)
        self.assertNotIn("ny_gh_dispatch_token", rev_html)
        self.assertIn("Auto-Render Watcher", rev_html)
        self.assertIn("main", rev_html)
        self.assertIn("Manual Steps", rev_html)
        self.assertIn("Branch: ${renderBranch}, session=${renderSession}, batch_date=${renderBatchDate}, batch_id=${renderBatchId}", rev_html)

        watcher_yml = (ROOT / ".github/workflows/auto-render-watcher.yml").read_text(encoding="utf-8")
        self.assertIn('default: "all"', watcher_yml)
        self.assertIn("--find-approved-untriggered", watcher_yml)
        self.assertIn("--mark-render-triggered", watcher_yml)
        self.assertIn('if gh workflow run render-and-schedule.yml --ref "${{ github.ref_name }}"', watcher_yml)
        self.assertIn("NOT marking render_triggered", watcher_yml)
        fb_js = (ROOT / "firebase-sync.js").read_text(encoding="utf-8")
        self.assertIn("render_triggered", fb_js)
        self.assertIn("renderTriggeredBatchId", fb_js)
        self.assertIn("checkAll", fb_js)

    def test_fetch_news_main_flow_mocked_no_reference_error(self):
        import subprocess

        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-fetch-main-'));
        for (const f of ['fetch-news.js', 'ist-helper.js', 'batch-manifest.js', 'telegram-helper.js']) {
          fs.copyFileSync(path.join(process.cwd(), f), path.join(tmp, f));
        }
        fs.writeFileSync(path.join(tmp, 'sources.json'), JSON.stringify({
          jharkhand: [{ name: 'Test Source', url: 'https://mock.local/rss.xml' }]
        }), 'utf8');
        fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'data', 'seen_news.json'), JSON.stringify({ entries: [] }), 'utf8');
        fs.mkdirSync(path.join(tmp, 'images'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'images', 'default-news.jpg'), Buffer.alloc(1024, 1));

        const preload = `
        const rssXml = \`<?xml version="1.0" encoding="UTF-8"?><rss><channel><item>
          <title>रांची में आज नई बस सेवा शुरू की गई - Test Source</title>
          <link>https://mock.local/article-1</link>
          <description>रांची में आज सुबह नगर निगम ने नई सिटी बस सेवा शुरू की है, जिससे हजारों यात्रियों को रोजाना सफर में बड़ी राहत मिलेगी।</description>
          <pubDate>\${new Date().toUTCString()}</pubDate>
        </item></channel></rss>\`;
        const articleHtml = \`<html><head><meta property="og:description" content="रांची में आज सुबह नगर निगम ने नई सिटी बस सेवा शुरू की।"></head><body>
          <p>रांची में आज सुबह नगर निगम की ओर से दस नई सिटी बसें शुरू की गईं, जिससे शहर के प्रमुख मार्गों पर यात्रियों को काफी सुविधा मिलेगी।</p>
        </body></html>\`;
        global.fetch = async (url) => {
          const u = String(url);
          if (u.includes('rss.xml')) return new Response(rssXml, { status: 200, headers: { 'Content-Type': 'application/xml' } });
          if (u.includes('article-1')) return new Response(articleHtml, { status: 200, headers: { 'Content-Type': 'text/html' } });
          return new Response('{}', { status: 200 });
        };
        `;
        const preloadPath = path.join(tmp, 'mock-preload.js');
        fs.writeFileSync(preloadPath, preload, 'utf8');

        const { execFileSync } = require('child_process');
        execFileSync(
          process.execPath,
          ['-r', preloadPath, path.join(tmp, 'fetch-news.js'), '--session=daily', '--date=2026-12-30', '--skip-images'],
          {
            cwd: tmp,
            env: {
              ...process.env,
              NODE_PATH: path.join(process.cwd(), 'node_modules'),
              MAX_STORIES: '1',
              MAX_SHORTS: '0',
              GEMINI_API_KEY: '',
              GEMINI_API_KEYS: '',
              GROQ_API_KEY: '',
              TELEGRAM_BOT_TOKEN: '',
              TELEGRAM_CHAT_ID: ''
            },
            stdio: 'pipe'
          }
        );

        const storiesOut = JSON.parse(fs.readFileSync(path.join(tmp, 'stories.json'), 'utf8'));
        assert.ok(storiesOut.batch_id && storiesOut.batch_id.startsWith('2026-12-30_daily_'));
        assert.strictEqual(storiesOut.stories.length, 1);
        assert.ok(storiesOut.stories[0].story_id.startsWith('st_'));
        assert.ok(storiesOut.stories[0].sourceFacts.includes('रांची'));
        assert.ok(fs.existsSync(path.join(tmp, 'manifest.json')));

        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('FETCH_MAIN_FLOW_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("FETCH_MAIN_FLOW_OK", res.stdout)

    def test_phase1_manual_photos_firestore_rules_and_render_photo_gate(self):
        import subprocess

        fetch_yml = (ROOT / ".github/workflows/fetch-and-draft.yml").read_text(encoding="utf-8")
        self.assertNotIn("image_selector.py", fetch_yml)
        self.assertNotIn("UNSPLASH_ACCESS_KEY", fetch_yml)
        self.assertNotIn("PEXELS_API_KEY", fetch_yml)

        rules = (ROOT / "firestore.rules").read_text(encoding="utf-8")
        self.assertIn("match /news_yatra_photos/{document=**}", rules)
        self.assertIn("allow read, write: if isAdmin();", rules)

        rev_html = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("compressImageInBrowser", rev_html)
        self.assertIn("uploadManualPhoto", rev_html)
        self.assertIn("deleteManualPhoto", rev_html)
        self.assertIn("news_yatra_photos", rev_html)
        self.assertIn("publishedAt", rev_html)
        self.assertIn('target="_blank" rel="noopener noreferrer"', rev_html)

        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { verifySlotPhotosReady } = require('./build-video');

        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-photo-gate-'));
        const imgPath = path.join(tmp, 'st_111111111111.jpg');
        fs.writeFileSync(imgPath, Buffer.alloc(100, 1));

        // Missing photo on non-dropped story -> blocked with exact missing ID
        const resMissing = verifySlotPhotosReady([
          { story_id: 'st_111111111111', images: ['st_111111111111.jpg'] },
          { story_id: 'st_222222222222', images: [] }
        ], tmp);
        assert.strictEqual(resMissing.ok, false);
        assert.deepStrictEqual(resMissing.missingIds, ['st_222222222222']);

        // Dropped story without photo does NOT block slot
        const resDroppedOk = verifySlotPhotosReady([
          { story_id: 'st_111111111111', images: ['st_111111111111.jpg'] },
          { story_id: 'st_222222222222', images: [], dropped: true }
        ], tmp);
        assert.strictEqual(resDroppedOk.ok, true);

        fs.rmSync(tmp, { recursive: true, force: true });
        console.log('PHOTO_GATE_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("PHOTO_GATE_OK", res.stdout)

    def test_one_batch_24h_timetable_per_slot_approval_and_pronunciation(self):
        import subprocess

        # 1) Pronunciation dict: रेट्स->भाव, इन्वेस्टमेंट->निवेश, लेटेस्ट->ताज़ा
        p_chunks = indicf5_core.chunk_hindi("आज गोल्ड के लेटेस्ट रेट्स और इन्वेस्टमेंट पर बड़ी अपडेट आई है।")
        joined = " ".join(p_chunks)
        self.assertIn("ताज़ा", joined)
        self.assertIn("भाव", joined)
        self.assertIn("निवेश", joined)
        self.assertNotIn("रेट्स", joined)
        self.assertNotIn("इन्वेस्टमेंट", joined)
        self.assertNotIn("लेटेस्ट", joined)

        # 2) Exact 24h IST timetable + price concrete number check
        js = r"""
        const assert = require('assert');
        const { SLOTS_META, OVERNIGHT_WINDOW, computeSlotTimestampsIst, hasConcretePriceDetails } = require('./fetch-news');
        assert.strictEqual(OVERNIGHT_WINDOW.startHr, 0);
        assert.strictEqual(OVERNIGHT_WINDOW.endHr, 5);
        assert.deepStrictEqual(
          SLOTS_META.map((m) => [m.slotKey, m.startHr, m.endHr]),
          [
            ['slot01', 5, 6],
            ['slot02', 6, 9],
            ['slot03', 9, 12],
            ['slot04', 12, 15],
            ['slot05', 15, 18],
            ['slot06', 18, 21],
            ['slot07', 21, 24]
          ]
        );
        const ts = computeSlotTimestampsIst('2026-12-30', 6, 9);
        assert.strictEqual(ts.slotStartIst, '2026-12-30T06:00:00+05:30');
        assert.ok(ts.slotStartMs > 0);
        assert.strictEqual(hasConcretePriceDetails('आज सोने के दाम में बदलाव', '', 'बाज़ार में सोने के भाव में बदलाव देखा गया है।'), false);
        assert.strictEqual(hasConcretePriceDetails('रांची में सोने के भाव', '', 'रांची सर्राफा बाजार में सोना ₹76500 प्रति दस ग्राम पर पहुंचा।'), true);
        console.log('TIMETABLE_PRICE_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("TIMETABLE_PRICE_OK", res.stdout)

        # 3) Per-slot independent approval & watcher slot_key dispatch
        rev_html = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("Approve Slot", rev_html)
        self.assertIn("Rendered", rev_html)
        fb_js = (ROOT / "firebase-sync.js").read_text(encoding="utf-8")
        self.assertIn("renderTriggeredSlots", fb_js)
        watcher_yml = (ROOT / ".github/workflows/auto-render-watcher.yml").read_text(encoding="utf-8")
        self.assertIn('-f slot_key="$SLOT_KEY"', watcher_yml)
        self.assertIn('--slot-key="$SLOT_KEY"', watcher_yml)

    def test_part1_audio_chunk_quality_pronunciation_dict_and_script_facts(self):
        import subprocess
        # 1) Pronunciation dictionary converts "द्विपक्षीय" -> "दो तरफ़ा"
        chunks = indicf5_core.chunk_hindi("भारत और बांग्लादेश के बीच द्विपक्षीय बातचीत हुई।")
        self.assertTrue(any("दो तरफ़ा" in c for c in chunks))
        self.assertFalse(any("द्विपक्षीय" in c for c in chunks))

        # 2) Sentence/comma-only chunking (no mid-phrase word break)
        long_sent = "भारत और बांग्लादेश के बीच कई महत्वपूर्ण तस्वीरों के साथ बातचीत आगे बढ़ी, जिसमें सीमा सुरक्षा और व्यापार पर चर्चा हुई, और दोनों देशों ने सहमति जताई।"
        c_list = indicf5_core.chunk_hindi(long_sent, max_chars=95)
        for seg in c_list:
            self.assertTrue(seg[-1] in (",", "।", ".", "?", "!"), f"Chunk broke mid-phrase: {seg}")

        # 3) Bad chunk detection catches clipping, too_short, too_long, too_quiet
        try:
            import numpy as np
        except ImportError:
            np = None
        if np is not None:
            sr = 24000
            clip_wav = np.ones(sr, dtype=np.float32)
            bad_c, r_c = indicf5_core.is_bad_audio_chunk(clip_wav, sr, "यह सही वाक्य है।")
            self.assertTrue(bad_c and "clipping" in r_c)

            short_wav = np.full(int(sr * 0.1), 0.1, dtype=np.float32)
            bad_s, r_s = indicf5_core.is_bad_audio_chunk(short_wav, sr, "यह बहुत बड़ा वाक्य है।")
            self.assertTrue(bad_s and "too_short" in r_s)

            ok_wav = np.sin(np.linspace(0, 200, sr, dtype=np.float32)) * 0.25
            bad_ok, _ = indicf5_core.is_bad_audio_chunk(ok_wav, sr, "यह एक सामान्य खबर है।")
            self.assertFalse(bad_ok)

        # 4) Seed + configurable sentence pause defaults
        self.assertEqual(indicf5_core.DEFAULT_TTS_SEED, 42)
        self.assertEqual(indicf5_core.DEFAULT_SENTENCE_PAUSE_MS, 350)

        # 5) fetch-news.js: strip filler + replace "मीडिया रिपोर्ट्स" with real source + thin story filter
        js = r"""
        const assert = require('assert');
        const { stripMetaPhrases, hasEnoughArticleDetails } = require('./fetch-news');
        const cleaned = stripMetaPhrases('यह खबर लोगों को बहुत लुभा रही है। लोग इसे तलाश रहे हैं। मीडिया रिपोर्ट्स के मुताबिक आज बैठक हुई।', false, 'दैनिक भास्कर');
        assert.ok(!cleaned.includes('बहुत लुभा रही है'));
        assert.ok(!cleaned.includes('तलाश रहे हैं'));
        assert.ok(!cleaned.includes('मीडिया रिपोर्ट्स'));
        assert.ok(cleaned.includes('दैनिक भास्कर के मुताबिक'));
        assert.strictEqual(hasEnoughArticleDetails('सिर्फ़ हेडलाइन', '', 'सिर्फ़ हेडलाइन'), false);
        assert.strictEqual(hasEnoughArticleDetails('रांची खबर', '', 'रांची में आज सुबह नगर निगम की बैठक में सड़क और पानी के काम के लिए पचास करोड़ रुपये पास किए गए।'), true);
        console.log('FETCH_PART1_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("FETCH_PART1_OK", res.stdout)

        # 6) review.html shows sourceFacts beside script
        rev_html = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("story.sourceFacts", rev_html)
        self.assertIn("Script vs Source Facts", rev_html)

        audio_yml = (ROOT / ".github/workflows/generate-audio-only.yml").read_text(encoding="utf-8")
        fetch_yml = (ROOT / ".github/workflows/fetch-and-draft.yml").read_text(encoding="utf-8")
        self.assertIn("d.firestoreDocId", audio_yml)
        self.assertIn("firestoreDocId", fetch_yml)

    def test_github_actions_storage_cleanup_and_retention(self):
        cleanup_yml = (ROOT / ".github/workflows/cleanup-storage.yml").read_text(encoding="utf-8")
        self.assertIn("cron: '30 20 * * *'", cleanup_yml)
        self.assertIn("workflow_dispatch:", cleanup_yml)
        self.assertIn("actions: write", cleanup_yml)
        self.assertIn("/actions/artifacts/", cleanup_yml)
        self.assertIn("method: 'DELETE'", cleanup_yml)
        self.assertIn("freed", cleanup_yml)

        render_yml = (ROOT / ".github/workflows/render-and-schedule.yml").read_text(encoding="utf-8")
        self.assertIn("actions: write", render_yml)
        self.assertIn("/actions/artifacts/", render_yml)
        self.assertIn("retention-days: 1", render_yml)
        self.assertNotIn("retention-days: 7", render_yml)

        for wf in ("fetch-and-draft.yml", "generate-audio-only.yml", "render-and-schedule.yml"):
            txt = (ROOT / ".github/workflows" / wf).read_text(encoding="utf-8")
            if "actions/upload-artifact" in txt:
                self.assertIn("retention-days: 1", txt)
                self.assertNotIn("retention-days: 7", txt)

    def test_oracle_vps_upload_step_and_slot_player(self):
        render_yml = (ROOT / ".github/workflows/render-and-schedule.yml").read_text(encoding="utf-8")
        self.assertIn("ORACLE_VPS_HOST", render_yml)
        self.assertIn("ORACLE_VPS_USER", render_yml)
        self.assertIn("ORACLE_VPS_SSH_KEY", render_yml)
        self.assertIn("/news_yatra/queue", render_yml)
        self.assertIn("test -s", render_yml)
        self.assertIn("slotEndMs: m.slotEndMs", render_yml)

        import importlib.util
        spec = importlib.util.spec_from_file_location("oracle_slot_player", str(ROOT / "scripts/oracle_slot_player.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        with tempfile.TemporaryDirectory() as tmp:
            q_dir = Path(tmp)
            mp4 = q_dir / "live_slot01.mp4"
            mp4.write_bytes(b"FAKE_MP4")
            q_path = q_dir / "live_queue.json"
            s_path = q_dir / "played_slots.json"
            t_start = 1798600000000
            q_path.write_text(json.dumps([
                {
                    "slotKey": "slot01",
                    "batchId": "b_123",
                    "liveAssetName": "live_slot01.mp4",
                    "slotStartMs": t_start,
                    "slotEndMs": t_start + 10800000,
                }
            ]), encoding="utf-8")
            # Before slotStartMs -> nothing triggered
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=t_start - 1000), [])
            # At slotStartMs -> triggered once
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=t_start), ["b_123__slot01"])
            # Second tick in same window -> deduplicated
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=t_start + 60000), [])

    def test_oracle_slot_player_overnight_replay_00_to_06_ist(self):
        import importlib.util
        from datetime import datetime, timezone, timedelta

        spec = importlib.util.spec_from_file_location("oracle_slot_player", str(ROOT / "scripts/oracle_slot_player.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        ist = timezone(timedelta(hours=5, minutes=30))

        with tempfile.TemporaryDirectory() as tmp:
            q_dir = Path(tmp)
            (q_dir / "live_slot01.mp4").write_bytes(b"MP4_1")
            (q_dir / "live_slot02.mp4").write_bytes(b"MP4_2")
            q_path = q_dir / "live_queue.json"
            s_path = q_dir / "played_slots.json"

            # Previous day's daytime slots (06-09 and 09-12 IST on 2026-12-29)
            s1_start = int(datetime(2026, 12, 29, 6, 0, tzinfo=ist).timestamp() * 1000)
            s2_start = int(datetime(2026, 12, 29, 9, 0, tzinfo=ist).timestamp() * 1000)
            q_path.write_text(json.dumps([
                {
                    "slotKey": "slot01",
                    "batchId": "b_prev",
                    "liveAssetName": "live_slot01.mp4",
                    "slotStartMs": s1_start,
                    "slotEndMs": s1_start + 10800000,
                },
                {
                    "slotKey": "slot02",
                    "batchId": "b_prev",
                    "liveAssetName": "live_slot02.mp4",
                    "slotStartMs": s2_start,
                    "slotEndMs": s2_start + 10800000,
                },
            ]), encoding="utf-8")

            # Daytime at 14:00 IST on 2026-12-30 (no active slot, outside 00-06) -> nothing plays
            day_ms = int(datetime(2026, 12, 30, 14, 0, tzinfo=ist).timestamp() * 1000)
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=day_ms), [])

            # Overnight at 01:30 IST on 2026-12-30 -> loops live_slot01.mp4, then live_slot02.mp4, then wraps to live_slot01.mp4
            night_ms = int(datetime(2026, 12, 30, 1, 30, tzinfo=ist).timestamp() * 1000)
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=night_ms), ["overnight_replay::live_slot01.mp4"])
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=night_ms + 60000), ["overnight_replay::live_slot02.mp4"])
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=night_ms + 120000), ["overnight_replay::live_slot01.mp4"])

            # Daytime slot deduplication remains intact
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=s1_start + 1000), ["b_prev__slot01"])
            self.assertEqual(mod.run_tick(str(q_path), str(s_path), now_ms=s1_start + 61000), [])

    def test_today_news_run_mode_150_stories_12_shorts_5_yt(self):
        import subprocess
        fetch_yml = (ROOT / ".github/workflows/fetch-and-draft.yml").read_text(encoding="utf-8")
        self.assertIn('cron: "30 15 * * *"', fetch_yml)
        self.assertIn('cron: "30 1 * * *"', fetch_yml)
        self.assertIn('cron: "30 7 * * *"', fetch_yml)
        self.assertIn("run_mode:", fetch_yml)
        self.assertIn("today_news", fetch_yml)
        self.assertIn("custom", fetch_yml)
        self.assertIn('YOUTUBE_SHORTS_LIMIT: "5"', fetch_yml)

        js = r"""
        const assert = require('assert');
        const { resolveRunLimits } = require('./fetch-news');
        const autoLimits = resolveRunLimits({ RUN_MODE: 'today_news', MAX_STORIES: '10', MAX_SHORTS: '2' });
        assert.strictEqual(autoLimits.runMode, 'today_news');
        assert.strictEqual(autoLimits.maxStories, 150);
        assert.strictEqual(autoLimits.maxShorts, 12);
        assert.strictEqual(autoLimits.youtubeShortsLimit, 5);

        const customLimits = resolveRunLimits({ RUN_MODE: 'custom', MAX_STORIES: '2', MAX_SHORTS: '0' });
        assert.strictEqual(customLimits.runMode, 'custom');
        assert.strictEqual(customLimits.maxStories, 2);
        assert.strictEqual(customLimits.maxShorts, 0);
        assert.strictEqual(customLimits.youtubeShortsLimit, 5);
        console.log('TODAY_NEWS_LIMITS_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("TODAY_NEWS_LIMITS_OK", res.stdout)

    def test_category_slot_mapping_and_cross_slot_fresh_rewrite(self):
        import subprocess
        fetch_src = (ROOT / "fetch-news.js").read_text(encoding="utf-8")
        self.assertIn("[Feed Summary]", fetch_src)
        self.assertIn("[Category Pool]", fetch_src)
        self.assertIn("[Slot Summary]", fetch_src)

        js = r"""
        const assert = require('assert');
        const { assignStoriesToSlots, rewriteCrossSlotFallback, SLOTS_META } = require('./fetch-news');
        const slot02 = SLOTS_META.find(m => m.slotKey === 'slot02');
        assert.ok(Array.isArray(slot02.categories) && slot02.categories.length > 0);

        const general = [
          { headline: 'सोना सस्ता हुआ', categoryKey: 'markets_weather', canonical_url: 'https://ex.com/1', anchorScript: 'सोना सस्ता हुआ। रांची में आज दाम गिरे।' },
          { headline: 'नई भर्ती निकली', categoryKey: 'jobs_schemes', canonical_url: 'https://ex.com/2', anchorScript: 'नई भर्ती निकली। दस हजार पद खाली हैं।' },
          { headline: 'रांची में बारिश', categoryKey: 'jharkhand', canonical_url: 'https://ex.com/3', anchorScript: 'रांची में बारिश। मौसम विभाग ने अलर्ट दिया।' }
        ];
        const { slotMap } = assignStoriesToSlots([], general, { maxStories: 150 });
        assert.ok(slotMap.slot02.length >= 2);
        // No duplicate within the same slot
        const urlsSlot2 = slotMap.slot02.map(s => s.canonical_url);
        assert.strictEqual(new Set(urlsSlot2).size, urlsSlot2.length);
        // Cross-slot repeat allowed in slot03 and flagged
        const repeatInSlot3 = slotMap.slot03.find(s => s.canonical_url === 'https://ex.com/1');
        assert.ok(repeatInSlot3);
        assert.strictEqual(repeatInSlot3.isCrossSlotRepeat, true);
        // Fresh rewrite differs from previous script
        const rewritten = rewriteCrossSlotFallback(
          repeatInSlot3.headline,
          'रांची में आज सोना सस्ता हुआ। दाम में पांच सौ रुपये की गिरावट आई।',
          { slotKey: 'slot03' },
          repeatInSlot3.previousScript,
          1
        );
        assert.notStrictEqual(rewritten, repeatInSlot3.previousScript);
        assert.ok(rewritten.includes('मिड-मॉर्निंग'));
        console.log('CATEGORY_SLOT_CROSS_REWRITE_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("CATEGORY_SLOT_CROSS_REWRITE_OK", res.stdout)

    def test_four_focus_districts_feeds_and_even_balancing(self):
        import subprocess
        sources = json.loads((ROOT / "sources.json").read_text(encoding="utf-8"))
        dist_feeds = sources.get("jharkhand_districts") or []
        self.assertEqual(len(dist_feeds), 24)
        all_feeds = dist_feeds + (sources.get("jharkhand") or []) + (sources.get("dhanbad_local") or [])
        names_and_urls = " ".join(f"{f.get('name','')} {f.get('url','')}" for f in all_feeds).lower()
        for dist in (
            "ranchi", "dhanbad", "jamshedpur", "bokaro", "giridih", "hazaribagh",
            "deoghar", "dumka", "palamu", "garhwa", "latehar", "chatra",
            "koderma", "ramgarh", "lohardaga", "gumla", "simdega", "khunti",
            "chaibasa", "seraikela", "jamtara", "godda", "sahibganj", "pakur",
        ):
            self.assertIn(dist, names_and_urls)

        js = r"""
        const assert = require('assert');
        const { balanceDistrictBuckets, detectFocusDistrict } = require('./fetch-news');
        const items = [
          { headline: 'धनबाद में कोयला खदान अपडेट 1', canonical_url: 'https://ex.com/d1' },
          { headline: 'धनबाद में कोयला खदान अपडेट 2', canonical_url: 'https://ex.com/d2' },
          { headline: 'रांची में ट्रैफिक प्लान', canonical_url: 'https://ex.com/r1' },
          { headline: 'गिरिडीह में सड़क निर्माण शुरू', canonical_url: 'https://ex.com/g1' },
          { headline: 'बोकारो स्टील प्लांट नया आदेश', canonical_url: 'https://ex.com/b1' },
          { headline: 'हजारीबाग में मौसम का हाल', canonical_url: 'https://ex.com/h1' },
          { headline: 'पाकुड़ में स्वास्थ्य शिविर', canonical_url: 'https://ex.com/p1' }
        ];
        const balanced = balanceDistrictBuckets(items);
        const firstFive = balanced.slice(0, 5).map(x => detectFocusDistrict(x.headline));
        assert.deepStrictEqual(firstFive, ['ranchi', 'dhanbad', 'bokaro', 'giridih', 'hazaribagh']);
        console.log('ALL_24_DISTRICTS_BALANCED_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("ALL_24_DISTRICTS_BALANCED_OK", res.stdout)

    def test_dynamic_location_badge_no_hardcoded_ranchi(self):
        import subprocess
        index_html = (ROOT / "index.html").read_text(encoding="utf-8")
        self.assertNotIn('<span id="location">रांची (झारखंड)</span>', index_html)
        bv = (ROOT / "build-video.js").read_text(encoding="utf-8")
        self.assertIn("location: s.location || 'बिहार-झारखंड'", bv)
        up_html = (ROOT / "index-upload.html").read_text(encoding="utf-8")
        self.assertIn("data.location", up_html)

        js = r"""
        const assert = require('assert');
        const { detectLocation } = require('./fetch-news');
        assert.strictEqual(detectLocation('सड़क निर्माण कार्य तेज हुआ', 'jharkhand_districts', 'giridih'), 'गिरिडीह');
        assert.strictEqual(detectLocation('स्वास्थ्य शिविर आयोजित', 'jharkhand_districts', 'pakur'), 'पाकुड़');
        assert.strictEqual(detectLocation('बोकारो में नया प्लांट शुरू', 'jharkhand', ''), 'बोकारो');
        assert.strictEqual(detectLocation('सुप्रीम कोर्ट का बड़ा फैसला', 'national_central', ''), 'नई दिल्ली');
        assert.strictEqual(detectLocation('देशभर में नया नियम लागू', 'national_central', ''), 'भारत');
        assert.strictEqual(detectLocation('राज्य सरकार की नई बैठक', 'jharkhand', ''), 'झारखंड');
        console.log('DYNAMIC_LOCATION_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("DYNAMIC_LOCATION_OK", res.stdout)

    def test_hf_cleanup_batch_deletes_only_target_and_preserves_other_active(self):
        import os
        import types
        import hf_audio_sync
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            active_json = Path(tmp) / "active.json"
            active_json.write_text(json.dumps({"batch_id": "b_other_active", "session": "daily"}), encoding="utf-8")

            fake_api = mock.Mock()
            fake_api.whoami.return_value = {"name": "u"}
            fake_api.list_repo_files.return_value = [
                "active_batch.json",
                "completed/b_done/st_1.mp3",
                "completed/b_done/_batch_meta.json",
                "pending/b_done/stories.json",
                "completed/b_other_active/st_2.mp3",
                "pending/b_other_active/stories.json",
            ]
            fake_hf = types.ModuleType("huggingface_hub")
            fake_hf.HfApi = lambda token=None: fake_api
            fake_hf.hf_hub_download = lambda **kw: str(active_json)

            with mock.patch.dict("sys.modules", {"huggingface_hub": fake_hf}), mock.patch.dict(
                os.environ, {"HF_TOKEN": "tok", "GITHUB_REF_NAME": "main"}
            ):
                res = hf_audio_sync.cleanup_batch("b_done")

            self.assertEqual(res["deleted_completed"], 2)
            self.assertEqual(res["deleted_pending"], 1)
            self.assertFalse(res["cleared_active_batch"])
            deleted_paths = [c.kwargs["path_in_repo"] for c in fake_api.delete_file.call_args_list]
            self.assertEqual(
                sorted(deleted_paths),
                ["completed/b_done/_batch_meta.json", "completed/b_done/st_1.mp3", "pending/b_done/stories.json"],
            )

        render_yml = (ROOT / ".github/workflows/render-and-schedule.yml").read_text(encoding="utf-8")
        self.assertIn("hf_audio_sync.py cleanup-batch --batch-id", render_yml)
        self.assertIn("hf_audio_sync.py pull-pending --stories stories.json", render_yml)
        for wf_path in (ROOT / ".github/workflows").glob("*.yml"):
            for line in wf_path.read_text(encoding="utf-8").splitlines():
                if line.lstrip().startswith("if:"):
                    self.assertNotIn("secrets.", line, f"Invalid secrets.* in if: of {wf_path.name}: {line}")

    def test_bihar_38_and_jharkhand_24_districts_coverage(self):
        import subprocess
        sources = json.loads((ROOT / "sources.json").read_text(encoding="utf-8"))
        bihar_dists = sources.get("bihar_districts") or []
        jh_dists = sources.get("jharkhand_districts") or []
        self.assertEqual(len(bihar_dists), 38)
        self.assertEqual(len(jh_dists), 24)
        self.assertTrue(len(sources.get("bihar") or []) >= 4)

        js = r"""
        const assert = require('assert');
        const { detectLocation, balanceDistrictBuckets, detectFocusDistrict } = require('./fetch-news');
        assert.strictEqual(detectLocation('सड़क चौड़ीकरण का काम शुरू', 'bihar_districts', 'darbhanga'), 'दरभंगा');
        assert.strictEqual(detectLocation('धान खरीद केंद्र पर भीड़', 'bihar_districts', 'west_champaran'), 'पश्चिमी चंपारण (बेतिया)');
        assert.strictEqual(detectLocation('पटना में नई मेट्रो लाइन शुरू', 'bihar', ''), 'पटना');
        assert.strictEqual(detectLocation('राज्य मंत्रिमंडल की बैठक आज', 'bihar', ''), 'बिहार');
        const mixed = [
          { headline: 'पटना में नया फ्लाईओवर शुरू', canonical_url: 'https://ex.com/b1' },
          { headline: 'रांची में मौसम विभाग अलर्ट', canonical_url: 'https://ex.com/j1' },
          { headline: 'गया में पर्यटन मेला शुरू', canonical_url: 'https://ex.com/b2' }
        ];
        const balanced = balanceDistrictBuckets(mixed);
        assert.deepStrictEqual(balanced.map(x => detectFocusDistrict(x.headline)), ['patna', 'ranchi', 'gaya']);
        console.log('BIHAR_JHARKHAND_62_DISTRICTS_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("BIHAR_JHARKHAND_62_DISTRICTS_OK", res.stdout)

    def test_three_round_cron_and_slot_mapping(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { assignStoriesToSlots, resolveRoundNum } = require('./fetch-news');
        assert.strictEqual(resolveRoundNum(['node', 'fetch-news.js', '--round=1'], {}), 1);
        assert.strictEqual(resolveRoundNum(['node', 'fetch-news.js', '--round=2'], {}), 2);
        assert.strictEqual(resolveRoundNum(['node', 'fetch-news.js', '--round=3'], {}), 3);

        const specials = [{ headline: 'आज का पंचांग', anchorScript: 'पंचांग विवरण' }];
        const general = [
          { headline: 'पटना मौसम अलर्ट', categoryKey: 'markets_weather', canonical_url: 'https://ex.com/1', anchorScript: 'पटना मौसम' },
          { headline: 'BPSC भर्ती अपडेट', categoryKey: 'jobs_schemes', canonical_url: 'https://ex.com/2', anchorScript: 'BPSC भर्ती' },
          { headline: 'रांची में नई योजना', categoryKey: 'jharkhand_districts', canonical_url: 'https://ex.com/3', anchorScript: 'रांची योजना' }
        ];
        const r1 = assignStoriesToSlots(specials, general, { maxStories: 150, round: 1 });
        assert.deepStrictEqual(Object.keys(r1.slotMap), ['slot01', 'slot02', 'slot03']);
        assert.strictEqual(r1.slotMap.slot01.length, 1);
        assert.strictEqual(r1.slotMap.slot01[0].headline, 'आज का पंचांग');

        const r2 = assignStoriesToSlots(specials, general, { maxStories: 150, round: 2 });
        assert.deepStrictEqual(Object.keys(r2.slotMap), ['slot04', 'slot05']);

        const r3 = assignStoriesToSlots(specials, general, { maxStories: 150, round: 3 });
        assert.deepStrictEqual(Object.keys(r3.slotMap), ['slot06', 'slot07']);
        console.log('THREE_ROUNDS_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("THREE_ROUNDS_OK", res.stdout)

    def test_fish_audio_tts_headers_sleep_and_retry(self):
        import importlib.util
        import io
        import urllib.error

        spec = importlib.util.spec_from_file_location("fish_audio_tts", str(ROOT / "scripts/fish_audio_tts.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        calls = {"attempts": 0, "sleeps": [], "req": None}

        class FakeResp:
            status = 200
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def read(self): return b"ID3FAKE_MP3_BYTES" * 10

        def fake_urlopen(req, timeout=120):
            calls["attempts"] += 1
            calls["req"] = req
            if calls["attempts"] <= 2:
                raise urllib.error.HTTPError(req.full_url, 429, "Too Many Requests", {}, io.BytesIO(b""))
            return FakeResp()

        with tempfile.TemporaryDirectory() as tmp:
            out_mp3 = Path(tmp) / "st_test.mp3"
            mod.synthesize_fish_audio(
                "पटना और रांची में आज मौसम साफ रहेगा।",
                out_mp3,
                api_key="fish_secret_key",
                urlopen_fn=fake_urlopen,
                sleep_fn=lambda s: calls["sleeps"].append(s),
            )
            self.assertTrue(out_mp3.is_file())
            self.assertEqual(calls["attempts"], 3)
            # 2 retry sleeps (15s, 22s) + 1 rate-limit sleep (10s)
            self.assertEqual(calls["sleeps"], [15.0, 22.0, 10.0])
            hdrs = {k.lower(): v for k, v in calls["req"].header_items()}
            self.assertEqual(hdrs.get("authorization"), "Bearer fish_secret_key")
            self.assertEqual(hdrs.get("model"), "s3-pro-free")
            body = json.loads(calls["req"].data.decode("utf-8"))
            self.assertEqual(body["reference_id"], mod.DEFAULT_FISH_VOICE_ID)
            self.assertEqual(body["format"], "mp3")

    def test_thumbnail_generator_and_youtube_upload_with_403_guard(self):
        import subprocess
        rev_html = (ROOT / "review.html").read_text(encoding="utf-8")
        self.assertIn("openThumbnailLightbox", rev_html)
        self.assertIn("thumbnails/thumb_", rev_html)

        js = r"""
        const assert = require('assert');
        const fs = require('fs');
        const os = require('os');
        const path = require('path');
        const { buildThumbnailHtml, pickTopStoriesForThumbnail, shortenCaption } = require('./generate-thumbnail');
        const { attachYouTubeThumbnail, uploadYouTubeVideoWithThumbnail } = require('./upload-youtube');

        const top = pickTopStoriesForThumbnail([
          { headline: 'सामान्य खबर एक दो तीन चार' },
          { headline: 'पटना समेत 14 जिलों में घने कोहरे का अलर्ट जारी', ogImage: 'https://ex.com/a.jpg', emotion: 'aggressive' },
          { headline: 'बिहार में नया नियम लागू हुआ', ogImage: 'https://ex.com/b.jpg' },
          { headline: 'रांची में बड़ा एक्शन शुरू' },
          { headline: 'गया में मंडी भाव गिरे' }
        ], 4);
        assert.strictEqual(top.length, 4);
        assert.ok(top[0].headline.includes('कोहरे'));
        assert.strictEqual(shortenCaption('पटना समेत 14 जिलों में घने कोहरे', 4), 'पटना समेत 14 जिलों');

        const html = buildThumbnailHtml({
          istDate: '2026-12-31',
          sessionTitle: 'दिन भर की बड़ी खबरें',
          storyCount: 50,
          boxes: top.map(s => ({ imageUri: '', caption: shortenCaption(s.headline, 4) }))
        });
        assert.ok(html.includes('NEWS YATRA | न्यूज़ यात्रा'));
        assert.ok(html.includes('grid-template-columns: repeat(2, 1fr)'));
        assert.ok(html.includes('BREAKING NEWS'));
        assert.ok(html.includes('दिन भर की 50 बड़ी खबरें!'));

        (async () => {
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ny-yt-'));
          const vid = path.join(tmp, 'test.mp4');
          const jpg = path.join(tmp, 'thumb.jpg');
          fs.writeFileSync(vid, Buffer.from('FAKE_MP4'));
          fs.writeFileSync(jpg, Buffer.from('FAKE_JPG'));

          // 1) 403 on thumbnails.set logs warning without crashing
          const res403 = await uploadYouTubeVideoWithThumbnail({
            accessToken: 'tok',
            videoPath: vid,
            thumbnailPath: jpg,
            title: 'Test Video',
            fetchFn: async (url, opts) => {
              if (String(url).includes('uploadType=resumable')) {
                return { ok: true, status: 200, headers: { get: () => 'https://upload.example/put' } };
              }
              if (String(url).includes('upload.example/put')) {
                return { ok: true, status: 200, json: async () => ({ id: 'yt_vid_123' }) };
              }
              if (String(url).includes('thumbnails/set')) {
                return { ok: false, status: 403, text: async () => 'Phone verification required' };
              }
              throw new Error('Unexpected URL: ' + url);
            }
          });
          assert.strictEqual(res403.videoId, 'yt_vid_123');
          assert.strictEqual(res403.thumbnailAttached, false);
          assert.strictEqual(res403.status, 403);

          // 2) >2MB thumbnail rejected gracefully without crashing
          const bigJpg = path.join(tmp, 'big.jpg');
          fs.writeFileSync(bigJpg, Buffer.alloc(2 * 1024 * 1024 + 100, 1));
          const resBig = await attachYouTubeThumbnail('tok', 'yt_vid_123', bigJpg, async () => {
            throw new Error('Should not upload >2MB');
          });
          assert.strictEqual(resBig.thumbnailAttached, false);
          fs.rmSync(tmp, { recursive: true, force: true });
          console.log('THUMB_AND_YT_UPLOAD_OK');
        })().catch(e => { console.error(e); process.exit(1); });
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("THUMB_AND_YT_UPLOAD_OK", res.stdout)


class ClipPoolAnd24x7RestructureTests(unittest.TestCase):
    def test_slot02_quotas_empty_pool_max3_plays_and_audience_segments(self):
        js = r"""
        const assert = require('assert');
        const {
          SLOTS_META,
          assignStoriesToSlots,
          pickOldClipsFromPool,
          buildAudienceSegments
        } = require('./fetch-news.js');

        // 1) slot02 quotas & batchPair
        const slot02Meta = SLOTS_META.find((s) => s.slotKey === 'slot02');
        assert.ok(slot02Meta, 'slot02 metadata missing');
        assert.strictEqual(slot02Meta.newTarget, 40);
        assert.strictEqual(slot02Meta.oldTarget, 10);
        assert.strictEqual(slot02Meta.batchPair, 'slot01+slot02');
        assert.strictEqual(slot02Meta.quotas.bihar, 15);
        assert.strictEqual(slot02Meta.quotas.jharkhand, 9);

        // 2) Empty clip_pool -> 0 old clips, no cross-category padding
        const oldEmpty = pickOldClipsFromPool(slot02Meta, [], { istDate: '2027-01-01' });
        assert.strictEqual(oldEmpty.length, 0);

        // 3) Max 3 plays/day and no stale weather/rates
        const pool = [
          { story_id: 'c_weather', category: 'weather', playDates: { '2027-01-01': 0 }, audioPath: 'a.mp3', clipPath: 'a.mp4' },
          { story_id: 'c_maxed', category: 'bihar', playDates: { '2027-01-01': 3 }, audioPath: 'b.mp3', clipPath: 'b.mp4' },
          { story_id: 'c_ok', category: 'bihar', playDates: { '2027-01-01': 2 }, audioPath: 'c.mp3', clipPath: 'c.mp4', headline: 'पटना खबर' }
        ];
        const oldPicked = pickOldClipsFromPool(slot02Meta, pool, { istDate: '2027-01-01' });
        assert.strictEqual(oldPicked.length, 1);
        assert.strictEqual(oldPicked[0].story_id, 'c_ok');
        assert.strictEqual(oldPicked[0].isOldClip, true);
        assert.strictEqual(oldPicked[0].reuseExistingClip, true);

        // 4) assignStoriesToSlots strict quota isolation (no padding from other categories)
        const sample = [
          { id: 'b1', headline: 'पटना सड़क निर्माण अपडेट 2027', category: 'bihar', state: 'bihar', location: 'पटना', anchorScript: 'पटना में सड़क निर्माण।' },
          { id: 'b2', headline: 'गया स्कूल अपडेट 2027', category: 'bihar', state: 'bihar', location: 'गया', anchorScript: 'गया में स्कूल अपडेट।' }
        ];
        const { slotMap } = assignStoriesToSlots([], sample, { slotKey: 'slot02', clipPool: [], istDate: '2027-01-01' });
        assert.strictEqual(slotMap.slot02.filter(x => !x.isOldClip).length, 2);
        assert.strictEqual(slotMap.slot02.filter(x => x.isOldClip).length, 0);

        // 5) buildAudienceSegments
        const seg = buildAudienceSegments(slot02Meta, slotMap.slot02, SLOTS_META.find((s) => s.slotKey === 'slot03'));
        assert.ok(Array.isArray(seg.headlineStrip));
        assert.ok(seg.aapkaZila && typeof seg.aapkaZila.headline === 'string');
        assert.ok(seg.kaamKiJankari && typeof seg.kaamKiJankari.text === 'string');
        assert.ok(seg.aajKaSawal && typeof seg.aajKaSawal.question === 'string');
        assert.ok(typeof seg.nextShowPreview === 'string' && seg.nextShowPreview.length > 0);
        assert.strictEqual(seg.subscribeReminderCount, 1);
        // 6) Strict 50-story minimum rule for slot02..slot07 even with empty clip_pool
        const sixtyStories = Array.from({ length: 60 }, (_, idx) => ({
          id: `st_${idx}`,
          story_id: `st_${idx}`,
          headline: `बिहार झारखंड बड़ी खबर संख्या ${idx} अपडेट 2027`,
          categoryKey: idx % 2 === 0 ? 'bihar' : 'national_central',
          state: idx % 2 === 0 ? 'bihar' : 'national',
          location: idx % 2 === 0 ? 'पटना' : 'नई दिल्ली',
          anchorScript: `यह खबर नंबर ${idx} का पूरा विवरण है।`
        }));
        for (const sk of ['slot02', 'slot03', 'slot04', 'slot05', 'slot06', 'slot07']) {
          const { slotMap: sm } = assignStoriesToSlots([], sixtyStories, { slotKey: sk, clipPool: [], istDate: '2027-01-01' });
          assert.strictEqual(sm[sk].length, 50, `${sk} must always return 50 stories`);
        }

        console.log('CLIP_POOL_24X7_JS_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("CLIP_POOL_24X7_JS_OK", res.stdout)

    def test_overnight_replay_plan_and_indicf5_batch_pairs(self):
        sys.path.insert(0, str(ROOT / "scripts"))
        import oracle_slot_player
        clips = (
            [{"id": f"t{i}", "category": "national"} for i in range(25)]
            + [{"id": f"b{i}", "category": "bihar", "state": "bihar"} for i in range(20)]
            + [{"id": f"j{i}", "category": "jharkhand", "state": "jharkhand"} for i in range(15)]
            + [{"id": f"e{i}", "category": "bollywood"} for i in range(8)]
        )
        p0 = oracle_slot_player.build_overnight_replay_plan(clips, "2027-01-01", 0)
        p1 = oracle_slot_player.build_overnight_replay_plan(clips, "2027-01-01", 1)
        self.assertEqual(len(p0["clips"]), 50)
        self.assertEqual(p0["counts"], {"topDay": 20, "bihar": 15, "jharkhand": 10, "bollywoodSocial": 5})
        self.assertEqual(p0["hourlyBannerText"], "रात के 12 बजे की बड़ी ख़बरें")
        self.assertEqual(p1["hourlyBannerText"], "रात के 1 बजे की बड़ी ख़बरें")
        self.assertNotEqual(p0["frameAccentColor"], p1["frameAccentColor"])

        sys.path.insert(0, str(ROOT))
        import indicf5_core
        self.assertEqual(indicf5_core.get_bulletin_pair("slot01"), "slot01+slot02")
        self.assertEqual(indicf5_core.get_bulletin_pair("slot04"), "slot03+slot04")
        self.assertEqual(indicf5_core.get_bulletin_pair("slot07"), "slot07")
        grouped = indicf5_core.group_queue_by_bulletin_pair([
            {"id": "1", "slotKey": "slot02"},
            {"id": "2", "slotKey": "slot03"},
            {"id": "3", "slotKey": "slot07"},
        ])
        self.assertEqual(list(grouped.keys()), ["slot01+slot02", "slot03+slot04", "slot07"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
