const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { getIstNowParts, getSlotDateStr } = require('./firebase-sync');

const WORK_DIR = __dirname;
const CACHE_DIR = path.join(WORK_DIR, 'vps_cache');

function parseSlotStartEnd(slot) {
  const sHr = Number(slot.startHr ?? 6);
  const eHr = Number(slot.endHr ?? (slot.slotKey === 'slot00_morning_special' ? sHr + 1 : sHr + 3));
  return { sHr, eHr };
}

/**
 * Pick the video for a VPS/PC 24x7 FFmpeg streamer using full IST date + time.
 * Rules:
 * - NEVER play a video from a future date (slotDate > istDate) or future hour (slotDate === istDate && startHr > istHour).
 * - Between 00:00 and 04:59 IST: repeat the last video from yesterday (or latest past date).
 * - Between 05:00 and 23:59 IST: play the current IST slot for today if available; otherwise repeat the most recent past video.
 */
function pickVpsVideo(slots, now = new Date()) {
  const { istDate, istHour } = getIstNowParts(now);
  const valid = (slots || []).filter((s) => {
    if (!s || !s.assetName) return false;
    const d = getSlotDateStr(s);
    if (!d) return false;
    if (d > istDate) return false; // NEVER play future date
    const { sHr } = parseSlotStartEnd(s);
    if (d === istDate && sHr > istHour) return false; // NEVER play future slot today
    return true;
  });

  if (!valid.length) return null;

  // Overnight 12 AM - 5 AM IST: repeat yesterday's (or latest past day's) last slot
  if (istHour >= 0 && istHour < 5) {
    const pastDays = valid
      .filter((s) => getSlotDateStr(s) < istDate)
      .sort((a, b) => {
        const dc = getSlotDateStr(b).localeCompare(getSlotDateStr(a));
        if (dc !== 0) return dc;
        return Number(b.startHr ?? 0) - Number(a.startHr ?? 0);
      });
    return pastDays.length ? { ...pastDays[0], mode: 'overnight_repeat' } : null;
  }

  // Daytime 5 AM - 12 AM IST: exact current IST slot today first
  const exactToday = valid
    .filter((s) => {
      if (getSlotDateStr(s) !== istDate) return false;
      const { sHr, eHr } = parseSlotStartEnd(s);
      return istHour >= sHr && istHour < eHr;
    })
    .sort((a, b) => Number(a.startHr ?? 0) - Number(b.startHr ?? 0));

  if (exactToday.length) {
    return { ...exactToday[0], mode: 'current_slot' };
  }

  // Otherwise repeat the latest past video (earlier today or previous days)
  const fallback = valid.sort((a, b) => {
    const dc = getSlotDateStr(b).localeCompare(getSlotDateStr(a));
    if (dc !== 0) return dc;
    return Number(b.startHr ?? 0) - Number(a.startHr ?? 0);
  });
  return { ...fallback[0], mode: 'repeat_last' };
}

function secondsUntilNextIstBoundary(now = new Date(), slot, allSlots = []) {
  const { istDate, istHour } = getIstNowParts(now);
  const istParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(now);
  const min = Number(istParts.find((p) => p.type === 'minute')?.value || 0);
  const sec = Number(istParts.find((p) => p.type === 'second')?.value || 0);
  const { eHr } = parseSlotStartEnd(slot || {});
  if (istHour < 5) {
    return Math.max(60, (5 - istHour) * 3600 - min * 60 - sec);
  }
  if (eHr > istHour && slot?.mode === 'current_slot') {
    return Math.max(60, (eHr - istHour) * 3600 - min * 60 - sec);
  }
  // When repeating, stop at the start of the next slot (from today's slots or standard IST boundaries)
  const futureStarts = (allSlots || [])
    .filter((s) => getSlotDateStr(s) === istDate)
    .map((s) => parseSlotStartEnd(s).sHr)
    .filter((h) => h > istHour);
  const stdBoundaries = [5, 6, 9, 12, 15, 18, 21, 24].filter((h) => h > istHour);
  const nextStart = futureStarts.length ? Math.min(...futureStarts) : (stdBoundaries.length ? stdBoundaries[0] : 24);
  return Math.max(60, (nextStart - istHour) * 3600 - min * 60 - sec);
}

async function fetchSlotsFromFirestore() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) throw new Error('FIREBASE_SERVICE_ACCOUNT is required for vps-streamer.js');
  const serviceAccount = raw.startsWith('{') ? JSON.parse(raw) : JSON.parse(fs.readFileSync(raw, 'utf8'));
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  }
  const db = admin.firestore();
  const snap = await db.collection('live_queue').orderBy('id', 'desc').limit(30).get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

function ensureLocalAsset(slot) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const localPath = path.join(CACHE_DIR, slot.assetName);
  if (fs.existsSync(localPath) && fs.statSync(localPath).size > 100000) {
    return localPath;
  }
  console.log(`Downloading ${slot.assetName} from release ${slot.releaseTag}...`);
  execFileSync('gh', ['release', 'download', slot.releaseTag, '-p', slot.assetName, '--dir', CACHE_DIR, '--clobber'], {
    stdio: 'inherit'
  });
  return localPath;
}

function streamVideoOnce(mp4Path, durationSec) {
  const ytKey = (process.env.YOUTUBE_STREAM_KEY || '').trim();
  const fbKey = (process.env.FACEBOOK_STREAM_KEY || '').trim();
  if (!ytKey) throw new Error('YOUTUBE_STREAM_KEY is required');

  const hindiFont = process.env.HINDI_FONT || '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf';
  const dejavuFont = process.env.DEJAVU_FONT || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf';
  const vf = [
    `drawtext=fontfile=${hindiFont}:expansion=strftime:text='%-I बजे तक की बड़ी खबरें':x=(w-text_w)/2:y=22:fontsize=34:fontcolor=0xFACC15:box=1:boxcolor=0x061838@0.92:boxborderw=10`,
    `drawtext=fontfile=${dejavuFont}:expansion=strftime:text='LIVE  |  %d %b %Y  |  %I\\:%M\\:%S %p IST':x=42:y=122:fontsize=22:fontcolor=white:box=1:boxcolor=0x061838@0.92:boxborderw=8`,
    `drawtext=fontfile=${hindiFont}:textfile=ticker.txt:reload=1:x=240:y=h-44:fontsize=24:fontcolor=white:box=1:boxcolor=0x061838@1.0:boxborderw=10`
  ].join(',');

  const args = [
    '-hide_banner', '-loglevel', 'warning',
    '-re', '-stream_loop', '-1', '-i', mp4Path,
    '-vf', vf,
    '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k',
    '-pix_fmt', 'yuv420p', '-g', '60',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '44100'
  ];

  if (fbKey) {
    args.push(
      '-flags', '+global_header',
      '-f', 'tee', '-map', '0:v', '-map', '0:a',
      `[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/${ytKey}|[f=flv:onfail=ignore]rtmps://live-api-s.facebook.com:443/rtmp/${fbKey}`
    );
  } else {
    args.push('-f', 'flv', `rtmp://a.rtmp.youtube.com/live2/${ytKey}`);
  }

  return new Promise((resolve) => {
    const child = spawn('ffmpeg', args, {
      cwd: WORK_DIR,
      env: { ...process.env, TZ: 'IST-5:30' },
      stdio: 'inherit'
    });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, durationSec * 1000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve(code ?? 0);
    });
  });
}

async function runDaemon() {
  const ticker = spawn(process.execPath, [path.join(WORK_DIR, 'ticker-updater.js'), '--watch'], {
    cwd: WORK_DIR,
    stdio: 'inherit'
  });
  process.on('SIGTERM', () => {
    ticker.kill('SIGTERM');
    process.exit(0);
  });

  while (true) {
    try {
      const slots = await fetchSlotsFromFirestore();
      const chosen = pickVpsVideo(slots);
      if (!chosen) {
        console.log('No eligible past/current video found in live_queue; waiting 60s...');
        await new Promise((r) => setTimeout(r, 60000));
        continue;
      }
      const mp4Path = ensureLocalAsset(chosen);
      const dur = secondsUntilNextIstBoundary(new Date(), chosen, slots);
      console.log(`[VPS Streamer] Playing ${chosen.id} (mode=${chosen.mode}) for ${dur}s...`);
      await streamVideoOnce(mp4Path, dur);
    } catch (err) {
      console.error('[VPS Streamer] Loop error:', err.message);
      await new Promise((r) => setTimeout(r, 15000));
    }
  }
}

if (require.main === module) {
  runDaemon().catch((err) => {
    console.error('VPS STREAMER FATAL:', err);
    process.exit(1);
  });
}

module.exports = { pickVpsVideo, secondsUntilNextIstBoundary };
