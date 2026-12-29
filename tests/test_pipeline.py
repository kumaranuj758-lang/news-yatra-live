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
            self.assertEqual(indicf5_core.DEFAULT_TTS_SPEED, 0.94)
            patched = indicf5_core.patch_model_infer_process(m, 16, speed=0.94)
            self.assertTrue(patched)
            mock_mod.infer_process("text", ref_audio="a.wav")
            self.assertEqual(captured.get("nfe_step"), 16)
            self.assertEqual(captured.get("speed"), 0.94)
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

    def test_build_video_inner_bumper_overlay_coordinates(self):
        import subprocess
        js = r"""
        const assert = require('assert');
        const { buildInnerBumperFfmpegArgs } = require('./build-video');
        const args = buildInnerBumperFfmpegArgs(
          'bg.png',
          'bumper.mp4',
          'intro-music.mp3',
          { x: 642, y: 170, w: 1230, h: 676 },
          'out-bumper.mp4'
        );
        const fcIdx = args.indexOf('-filter_complex');
        assert.ok(fcIdx !== -1);
        const fc = args[fcIdx + 1];
        assert.ok(fc.includes('scale=1230:676:'));
        assert.ok(fc.includes('overlay=642:170:shortest=1'));
        assert.ok(!fc.includes('scale=1920:1080'));
        assert.ok(fc.includes('sidechaincompress='));
        console.log('INNER_BUMPER_OK');
        """
        res = subprocess.run(["node", "-e", js], cwd=str(ROOT), capture_output=True, text=True, check=True)
        self.assertIn("INNER_BUMPER_OK", res.stdout)
        build_src = (ROOT / "build-video.js").read_text(encoding="utf-8")
        self.assertIn("const bumperSlotLabel = stories[0]?.slotLabel || resolvedSlotLabel;", build_src)

    def test_numeric_comma_bullet_split_and_audio_tail_pad(self):
        fetch_src = (ROOT / "fetch-news.js").read_text(encoding="utf-8")
        self.assertIn("(?<!\\d)[,.](?!\\d)", fetch_src)
        self.assertIn("(?<!\\d),(?!\\d)|[:–—]", fetch_src)
        build_src = (ROOT / "build-video.js").read_text(encoding="utf-8")
        self.assertIn("apad=pad_dur=0.60", build_src)
        self.assertIn("(voSec + 0.30)", build_src)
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
        self.assertIn("सोर्स वेरीफाई करें", rev_html)
        img_py = (ROOT / "image_selector.py").read_text(encoding="utf-8")
        self.assertIn('"sourceUrl":', img_py)

        fetch_yml = (ROOT / ".github/workflows/fetch-and-draft.yml").read_text(encoding="utf-8")
        self.assertIn("Deploy audio_pending placeholder to GitHub Pages", fetch_yml)
        self.assertIn("?v=${BATCH_ID}", fetch_yml)

        audio_yml = (ROOT / ".github/workflows/generate-audio-only.yml").read_text(encoding="utf-8")
        self.assertIn("?v=${BATCH_ID}", audio_yml)
        self.assertIn("Waiting for Google Colab audio... attempt", audio_yml)
        render_yml = (ROOT / ".github/workflows/render-and-schedule.yml").read_text(encoding="utf-8")
        self.assertIn("Waiting for Google Colab audio... attempt", render_yml)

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
        import types
        import hf_audio_sync
        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            tpath = Path(tmp)
            stories_file = tpath / "stories.json"
            stories_file.write_text(json.dumps({
                "istDate": "2026-12-30",
                "batch_id": "2026-12-30_daily_new",
                "stories": [{"id": "s1"}],
                "shorts": [{"id": "short_01"}],
            }), encoding="utf-8")
            audio_dir = tpath / "output" / "2026-12-30_daily" / "audio"

            stale_meta = tpath / "stale_meta.json"
            stale_meta.write_text(json.dumps({"batch_id": "2026-12-30_daily_old", "istDate": "2026-12-30", "completedCount": 2}), encoding="utf-8")
            good_meta = tpath / "good_meta.json"
            good_meta.write_text(json.dumps({
                "batch_id": "2026-12-30_daily_new",
                "istDate": "2026-12-30",
                "completedCount": 2,
                "failedItems": [],
                "items": {
                    "story_01.mp3": {"story_id": "s1", "audio_lock_id": "2026-12-30_daily_new__s1", "sha256": "aaa"},
                    "short_01.mp3": {"story_id": "short_01", "audio_lock_id": "2026-12-30_daily_new__short_01", "sha256": "bbb"},
                },
            }), encoding="utf-8")
            s1_mp3 = tpath / "dl_story_01.mp3"
            s1_mp3.write_bytes(b"MP3DATA" * 1000)
            sh1_mp3 = tpath / "dl_short_01.mp3"
            sh1_mp3.write_bytes(b"MP3SHORT" * 1000)

            repo_files = [
                "completed/2026-12-30/_batch_meta.json",
                "completed/2026-12-30_daily_new/_batch_meta.json",
                "completed/2026-12-30_daily_new/story_01.mp3",
                "completed/2026-12-30_daily_new/short_01.mp3",
                "completed/2026-12-30_daily_new/extra.txt",
            ]
            fake_api = mock.Mock()
            fake_api.list_repo_files.return_value = repo_files

            def fake_download(repo_id, filename, repo_type, token):
                mapping = {
                    "completed/2026-12-30/_batch_meta.json": str(stale_meta),
                    "completed/2026-12-30_daily_new/_batch_meta.json": str(good_meta),
                    "completed/2026-12-30_daily_new/story_01.mp3": str(s1_mp3),
                    "completed/2026-12-30_daily_new/short_01.mp3": str(sh1_mp3),
                }
                return mapping[filename]

            fake_hf = types.ModuleType("huggingface_hub")
            fake_hf.hf_hub_download = fake_download
            with mock.patch.dict(sys.modules, {"huggingface_hub": fake_hf}), \
                 mock.patch.object(hf_audio_sync, "get_api_and_repo", return_value=(fake_api, "u/news-yatra-voice", "tok")):
                rc = hf_audio_sync.pull_completed(str(stories_file), str(audio_dir))

            self.assertEqual(rc, 0)
            self.assertTrue((audio_dir / "story_01.mp3").is_file())
            self.assertTrue((audio_dir / "short_01.mp3").is_file())

            # Empty/missing batch_id & completedCount=None in completed/latest/_batch_meta.json
            # must fall back cleanly and accept available MP3s even if expected_count is higher (e.g. 2 < 3)
            legacy_stories = tpath / "legacy_stories.json"
            legacy_stories.write_text(json.dumps({
                "istDate": "2026-12-30",
                "batch_id": "2026-12-30_daily_new",
                "stories": [{"id": "s1"}, {"id": "s2"}],
                "shorts": [{"id": "short_01"}],
            }), encoding="utf-8")
            legacy_dir = tpath / "legacy_audio"
            legacy_meta = tpath / "legacy_meta.json"
            legacy_meta.write_text(json.dumps({"batch_id": "", "istDate": "2026-12-30", "completedCount": None}), encoding="utf-8")
            legacy_files = [
                "completed/latest/_batch_meta.json",
                "completed/latest/story_01.mp3",
                "completed/latest/short_01.mp3",
            ]
            fake_api.list_repo_files.return_value = legacy_files

            def fake_download_legacy(repo_id, filename, repo_type, token):
                mapping = {
                    "completed/latest/_batch_meta.json": str(legacy_meta),
                    "completed/latest/story_01.mp3": str(s1_mp3),
                    "completed/latest/short_01.mp3": str(sh1_mp3),
                }
                return mapping[filename]

            fake_hf.hf_hub_download = fake_download_legacy
            with mock.patch.dict(sys.modules, {"huggingface_hub": fake_hf}), \
                 mock.patch.object(hf_audio_sync, "get_api_and_repo", return_value=(fake_api, "u/news-yatra-voice", "tok")):
                rc_legacy = hf_audio_sync.pull_completed(str(legacy_stories), str(legacy_dir))
            self.assertEqual(rc_legacy, 0)
            self.assertTrue((legacy_dir / "story_01.mp3").is_file())


if __name__ == "__main__":
    unittest.main(verbosity=2)
