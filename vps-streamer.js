const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { spawn, execFileSync } = require('child_process');

const WORK_DIR = __dirname;
const CACHE_DIR = path.join(WORK_DIR, 'vps_cache');
const DEFAULT_REPO = (process.env.GITHUB_REPOSITORY || 'kumaranuj758-lang/news-yatra-live').trim();

function getIstNowParts(now = new Date()) {
  const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
  const istHour = Number(new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    hour12: false
  }).format(now)) % 24;
  return { istDate, istHour };
}

/**
 * Parse slot metadata directly from public release MP4 filename:
 * e.g. live_2026-12-29_slot01_06-09.mp4 or live_2026-12-29_slot00_morning_special_05-06.mp4
 */
function parseLiveAssetFilename(assetName, downloadUrl = '', expectedSize = 0, releaseTag = '') {
  const mBatch = String(assetName || '').match(/^live_(\d{4}-\d{2}-\d{2}_[a-z]+_\d+)_(slot\d+.*)_(\d{2})-(\d{2})\.mp4$/i);
  if (mBatch) {
    const batchId = mBatch[1];
    const [istDate, session] = batchId.split('_');
    const sHr = Number(mBatch[3]);
    let eHr = Number(mBatch[4]);
    if (eHr === 0 && sHr >= 21) eHr = 24;
    return {
      id: `${batchId}_${mBatch[2]}_${mBatch[3]}-${mBatch[4]}`,
      batch_id: batchId,
      session,
      istDate,
      slotKey: mBatch[2],
      startHr: sHr,
      endHr: eHr,
      assetName,
      downloadUrl,
      expectedSize: Number(expectedSize || 0),
      releaseTag
    };
  }
  const m = String(assetName || '').match(/^live_(\d{4}-\d{2}-\d{2})_(slot\d+[^_]*)_(\d{2})-(\d{2})\.mp4$/i);
  if (!m) {
    // Also handle multi-word slotKey like slot00_morning_special
    const m2 = String(assetName || '').match(/^live_(\d{4}-\d{2}-\d{2})_(slot\d+.*)_(\d{2})-(\d{2})\.mp4$/i);
    if (!m2) return null;
    const sHr = Number(m2[3]);
    let eHr = Number(m2[4]);
    if (eHr === 0 && sHr >= 21) eHr = 24;
    return {
      id: `${m2[1]}_${m2[2]}_${m2[3]}-${m2[4]}`,
      istDate: m2[1],
      slotKey: m2[2],
      startHr: sHr,
      endHr: eHr,
      assetName,
      downloadUrl,
      expectedSize: Number(expectedSize || 0),
      releaseTag
    };
  }
  const sHr = Number(m[3]);
  let eHr = Number(m[4]);
  if (eHr === 0 && sHr >= 21) eHr = 24;
  return {
    id: `${m[1]}_${m[2]}_${m[3]}-${m[4]}`,
    istDate: m[1],
    slotKey: m[2],
    startHr: sHr,
    endHr: eHr,
    assetName,
    downloadUrl,
    expectedSize: Number(expectedSize || 0),
    releaseTag
  };
}

function getSlotDateStr(slot) {
  if (slot && slot.istDate && /^\d{4}-\d{2}-\d{2}$/.test(String(slot.istDate))) {
    return String(slot.istDate);
  }
  const m = String(slot?.id || slot?.assetName || '').match(/(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : '';
}

function parseSlotStartEnd(slot) {
  const sHr = Number(slot.startHr ?? 6);
  let eHr = Number(slot.endHr ?? (slot.slotKey === 'slot00_morning_special' ? sHr + 1 : sHr + 3));
  if (eHr === 0 && sHr >= 21) eHr = 24;
  return { sHr, eHr };
}

function getSafeFallbackVideo(cacheDir = CACHE_DIR, workDir = WORK_DIR) {
  const local = listVerifiedLocalSlots(cacheDir).sort((a, b) => {
    const dc = getSlotDateStr(b).localeCompare(getSlotDateStr(a));
    if (dc !== 0) return dc;
    return Number(b.startHr ?? 0) - Number(a.startHr ?? 0);
  });
  if (local.length) {
    return { ...local[0], mode: 'repeat_last' };
  }
  const bumper = path.join(workDir, 'bumper.mp4');
  if (fs.existsSync(bumper) && fs.statSync(bumper).size > 10000) {
    return { id: 'fallback_bumper', assetName: 'bumper.mp4', mode: 'safe_fallback', localPath: bumper };
  }
  return null;
}

/**
 * Pick the video for Oracle VM 24x7 FFmpeg -c copy streamer using full IST date + time.
 * - Strict slot window: a slot ONLY plays as current_slot within its exact [startHr, endHr) IST window on istDate.
 * - Missed slots NEVER shift into the next slot; if the current slot isn't ready, falls back to repeat_last / safe_fallback.
 * - Between 00:00 and 04:59 IST: repeats yesterday's last video (or safe fallback) so there is never a black screen.
 */
function isSlotApprovedForStream(slot, requireApproval = false) {
  if (!slot) return false;
  if (slot.approved === false) return false;
  if (!requireApproval) return true;
  if (slot.isLegacy && !slot.batch_id && process.env.ALLOW_LEGACY_RELEASES !== 'false') {
    return true;
  }
  if (!String(slot.batch_id || '').trim()) return false;
  if (!Array.isArray(slot.story_ids) || slot.story_ids.length === 0) return false;
  return slot.approved === true;
}

function pickVpsVideo(slots, now = new Date(), options = {}) {
  const { istDate, istHour } = getIstNowParts(now);
  const requireApproval = Boolean(options.requireApproval);
  const valid = (slots || []).filter((s) => {
    if (!s || !s.assetName) return false;
    if (!isSlotApprovedForStream(s, requireApproval)) return false;
    const d = getSlotDateStr(s);
    if (!d || d > istDate) return false;
    const { sHr } = parseSlotStartEnd(s);
    if (d === istDate && sHr > istHour) return false;
    return true;
  });

  if (istHour >= 0 && istHour < 5) {
    const pastDays = valid
      .filter((s) => getSlotDateStr(s) < istDate)
      .sort((a, b) => {
        const dc = getSlotDateStr(b).localeCompare(getSlotDateStr(a));
        if (dc !== 0) return dc;
        return Number(b.startHr ?? 0) - Number(a.startHr ?? 0);
      });
    if (pastDays.length) {
      return { ...pastDays[0], mode: 'overnight_repeat' };
    }
    return options.allowSafeFallback ? getSafeFallbackVideo(options.cacheDir, options.workDir) : null;
  }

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

  const fallback = valid.sort((a, b) => {
    const dc = getSlotDateStr(b).localeCompare(getSlotDateStr(a));
    if (dc !== 0) return dc;
    return Number(b.startHr ?? 0) - Number(a.startHr ?? 0);
  });
  if (fallback.length) {
    return { ...fallback[0], mode: 'repeat_last' };
  }
  return options.allowSafeFallback ? getSafeFallbackVideo(options.cacheDir, options.workDir) : null;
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
  const futureStarts = (allSlots || [])
    .filter((s) => getSlotDateStr(s) === istDate)
    .map((s) => parseSlotStartEnd(s).sHr)
    .filter((h) => h > istHour);
  const stdBoundaries = [5, 6, 9, 12, 15, 18, 21, 24].filter((h) => h > istHour);
  const nextStart = futureStarts.length ? Math.min(...futureStarts) : (stdBoundaries.length ? stdBoundaries[0] : 24);
  return Math.max(60, (nextStart - istHour) * 3600 - min * 60 - sec);
}

/**
 * Fetch available live_*.mp4 assets from public GitHub Releases (no Firebase or gh login required).
 */
async function fetchSlotsFromPublicReleases(repo = DEFAULT_REPO) {
  const url = `https://api.github.com/repos/${repo}/releases?per_page=10`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'NewsYatra-Oracle-Streamer/1.0',
      Accept: 'application/vnd.github+json'
    },
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) {
    throw new Error(`GitHub Releases API HTTP ${res.status}`);
  }
  const releases = await res.json();
  const slots = [];
  for (const rel of releases || []) {
    if (rel.draft) continue;
    let queueMetaByAsset = new Map();
    const qAsset = (rel.assets || []).find((a) => a.name === 'live_queue.json' && a.browser_download_url);
    if (qAsset) {
      try {
        const qRes = await fetch(qAsset.browser_download_url, { signal: AbortSignal.timeout(10000) });
        if (qRes.ok) {
          const qItems = await qRes.json();
          if (Array.isArray(qItems)) {
            for (const qi of qItems) {
              if (qi && qi.assetName) queueMetaByAsset.set(qi.assetName, qi);
            }
          }
        }
      } catch {}
    }
    for (const asset of rel.assets || []) {
      const parsed = parseLiveAssetFilename(asset.name, asset.browser_download_url, asset.size, rel.tag_name);
      if (parsed) {
        const qm = queueMetaByAsset.get(asset.name);
        if (qm) {
          parsed.batch_id = qm.batch_id || parsed.batch_id || '';
          parsed.session = qm.session || parsed.session || '';
          parsed.story_ids = Array.isArray(qm.story_ids) ? qm.story_ids : [];
          parsed.approved = qm.approved === true;
        } else if (!qAsset && !parsed.batch_id) {
          parsed.isLegacy = true;
        }
        slots.push(parsed);
      }
    }
  }
  return slots;
}

function listVerifiedLocalSlots(cacheDir = CACHE_DIR) {
  if (!fs.existsSync(cacheDir)) return [];
  const slots = [];
  for (const name of fs.readdirSync(cacheDir)) {
    if (!name.endsWith('.mp4')) continue; // skips .part files automatically
    const full = path.join(cacheDir, name);
    try {
      if (fs.statSync(full).size <= 100000) continue;
      const parsed = parseLiveAssetFilename(name, '', fs.statSync(full).size, 'local-cache');
      if (parsed) slots.push(parsed);
    } catch {}
  }
  return slots;
}

function verifyMp4WithFfprobe(filePath) {
  if (!fs.existsSync(filePath)) return false;
  const sz = fs.statSync(filePath).size;
  if (sz <= 100000) return false;
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { encoding: 'utf8', timeout: 15000 }
    ).trim();
    const dur = Number(out);
    return Number.isFinite(dur) && dur > 1;
  } catch {
    return false;
  }
}

function cleanupStrayParts(cacheDir = CACHE_DIR) {
  if (!fs.existsSync(cacheDir)) return;
  for (const name of fs.readdirSync(cacheDir)) {
    if (name.endsWith('.part')) {
      try { fs.unlinkSync(path.join(cacheDir, name)); } catch {}
    }
  }
}

function cleanupOldCacheFiles(keepNames = [], cacheDir = CACHE_DIR, maxAgeMs = 72 * 60 * 60 * 1000) {
  if (!fs.existsSync(cacheDir)) return;
  const keepSet = new Set(['overnight_alert.mp4', ...keepNames]);
  const nowMs = Date.now();
  for (const name of fs.readdirSync(cacheDir)) {
    const fullPath = path.join(cacheDir, name);
    if (name.endsWith('.part')) {
      try {
        fs.unlinkSync(fullPath);
        console.log(`[Cleanup] Removed ${fullPath} (stray .part file)`);
      } catch {}
      continue;
    }
    if (!name.endsWith('.mp4') || keepSet.has(name)) continue;
    try {
      const stat = fs.statSync(fullPath);
      if ((nowMs - stat.mtimeMs) < maxAgeMs) continue;
      fs.unlinkSync(fullPath);
      console.log(`[Cleanup] Removed ${fullPath} (>72h expired)`);
    } catch {}
  }
}

/**
 * Download to .part, verify size + ffprobe duration, atomically rename, and ONLY THEN clean old cache files
 * (never deleting any file in protectedNames, such as the currently playing MP4).
 */
async function ensureVerifiedAsset(slot, cacheDir = CACHE_DIR, verifyFn = verifyMp4WithFfprobe, protectedNames = []) {
  if (slot && slot.localPath && fs.existsSync(slot.localPath)) {
    return slot.localPath;
  }
  fs.mkdirSync(cacheDir, { recursive: true });
  const finalPath = path.join(cacheDir, slot.assetName);
  if (fs.existsSync(finalPath) && verifyFn(finalPath)) {
    return finalPath;
  }
  if (!slot.downloadUrl) {
    throw new Error(`No downloadUrl for ${slot.assetName} and not in local cache.`);
  }

  const partPath = `${finalPath}.part`;
  fs.rmSync(partPath, { force: true });
  console.log(`[Download] Prefetching ${slot.assetName} -> ${partPath}...`);
  const res = await fetch(slot.downloadUrl, {
    headers: { 'User-Agent': 'NewsYatra-Oracle-Streamer/1.0' },
    signal: AbortSignal.timeout(30 * 60 * 1000)
  });
  if (!res.ok || !res.body) {
    throw new Error(`Download failed (${res.status}) for ${slot.assetName}`);
  }
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(partPath));

  const dlSize = fs.statSync(partPath).size;
  if (slot.expectedSize && dlSize !== slot.expectedSize) {
    fs.rmSync(partPath, { force: true });
    throw new Error(`Incomplete download for ${slot.assetName}: got ${dlSize} bytes, expected ${slot.expectedSize}`);
  }
  if (!verifyFn(partPath)) {
    fs.rmSync(partPath, { force: true });
    throw new Error(`ffprobe verification failed for ${slot.assetName}; discarding incomplete file.`);
  }

  fs.renameSync(partPath, finalPath);
  cleanupOldCacheFiles([slot.assetName, ...(protectedNames || [])], cacheDir);
  return finalPath;
}

const POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const PREFETCH_LEAD_SEC = 10 * 60; // 10 minutes before boundary
const EARLY_EXIT_RETRY_MS = 15 * 1000; // 15s minimum wait if FFmpeg exits early
const RUNTIME_DIR = path.join(WORK_DIR, 'runtime');
const TICKER_LIVE_PATH = path.join(RUNTIME_DIR, 'ticker_live.txt');
const TICKER_REFRESH_MS = Math.min(30, Math.max(15, Number(process.env.TICKER_REFRESH_MIN || 20))) * 60 * 1000;

function sanitizeTickerText(str = '') {
  return String(str || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[:'%\\\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);
}

function writeLiveTickerAtomic(headlines = [], tickerPath = TICKER_LIVE_PATH) {
  fs.mkdirSync(path.dirname(tickerPath), { recursive: true });
  const cleanList = (headlines || []).map((h) => sanitizeTickerText(h)).filter((h) => h.length >= 10).slice(0, 10);
  const line = cleanList.length ? cleanList.join('  •  ') : 'News Yatra — ताज़ा बड़ी खबरें';
  const tmpPath = `${tickerPath}.tmp`;
  fs.writeFileSync(tmpPath, `${line}\n`, 'utf8');
  fs.renameSync(tmpPath, tickerPath);
  return cleanList.length;
}

async function refreshLiveTicker(tickerPath = TICKER_LIVE_PATH, sourcesPath = path.join(WORK_DIR, 'sources.json')) {
  const collected = [];
  if (fs.existsSync(sourcesPath)) {
    try {
      const sources = JSON.parse(fs.readFileSync(sourcesPath, 'utf8'));
      const feeds = [];
      for (const [k, list] of Object.entries(sources)) {
        if (k === 'sensitiveKeywords' || !Array.isArray(list)) continue;
        for (const src of list) {
          if (src && src.url) feeds.push(src);
        }
      }
      await Promise.all(
        feeds.slice(0, 18).map(async (src) => {
          try {
            const res = await fetch(src.url, {
              headers: { 'User-Agent': 'Mozilla/5.0' },
              signal: AbortSignal.timeout(7000)
            });
            if (!res.ok) return;
            const xml = await res.text();
            for (const m of [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].slice(0, 4)) {
              const tMatch = m[1].match(/<title[^>]*>([\s\S]*?)<\/title>/i);
              if (!tMatch) continue;
              const parts = sanitizeTickerText(tMatch[1]).split(' - ');
              if (parts.length > 1) parts.pop();
              const clean = parts.join(' - ').trim();
              if (clean.length >= 12) collected.push(clean);
            }
          } catch {}
        })
      );
    } catch {}
  }

  const deduped = [];
  const seen = new Set();
  for (const h of collected) {
    const key = h.toLowerCase().slice(0, 45);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(h);
    if (deduped.length >= 10) break;
  }

  if (deduped.length > 0) {
    writeLiveTickerAtomic(deduped, tickerPath);
    console.log(`[Live Ticker] Updated ${tickerPath} with ${deduped.length} fresh headlines.`);
    return deduped;
  }
  if (!fs.existsSync(tickerPath) || fs.statSync(tickerPath).size === 0) {
    writeLiveTickerAtomic([], tickerPath);
  }
  return [];
}

/**
 * Zero-transcode FFmpeg -c copy RTMP streamer (fallback when live overlay is disabled).
 */
function buildFfmpegCopyArgs(mp4Path, ytKey, fbKey = '') {
  const args = [
    '-hide_banner', '-loglevel', 'warning',
    '-re', '-stream_loop', '-1', '-i', mp4Path,
    '-c', 'copy'
  ];
  if (fbKey) {
    args.push(
      '-f', 'tee', '-map', '0:v', '-map', '0:a',
      `[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/${ytKey}|[f=flv:onfail=ignore]rtmps://live-api-s.facebook.com:443/rtmp/${fbKey}`
    );
  } else {
    args.push('-f', 'flv', `rtmp://a.rtmp.youtube.com/live2/${ytKey}`);
  }
  return args;
}

/**
 * Live RTMP FFmpeg args with real-time IST clock (top-left .live-row slot) and full-width ticker strip (reload=1).
 * Automatically falls back to zero-transcode -c copy if required font files are missing on the host.
 */
function buildFfmpegLiveOverlayArgs(mp4Path, ytKey, fbKey = '', options = {}) {
  const tickerFile = (options.tickerPath || 'runtime/ticker_live.txt').replace(/\\/g, '/');
  const hindiFont = (options.hindiFont || process.env.HINDI_FONT || '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf').replace(/\\/g, '/');
  const clockFont = (options.clockFont || process.env.DEJAVU_FONT || '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf').replace(/\\/g, '/');

  if (!options.skipFontCheck && (!fs.existsSync(hindiFont) || !fs.existsSync(clockFont))) {
    console.warn(`⚠️ Missing live overlay font(s) (${hindiFont} or ${clockFont}); falling back to zero-transcode -c copy.`);
    return buildFfmpegCopyArgs(mp4Path, ytKey, fbKey);
  }

  const frameAccent = String(options.frameAccentColor || '0x061838').replace(/^#/, '0x');
  const bannerText = String(options.hourlyBannerText || '').replace(/'/g, '').trim();
  const vfParts = [
    `drawtext=fontfile=${clockFont}:text='%{localtime\\:%I\\:%M %p IST}':x=220:y=120:fontsize=26:fontcolor=0xFACC15:box=1:boxcolor=${frameAccent}@0.92:boxborderw=10`,
    `drawbox=x=240:y=h-60:w=iw-240:h=60:color=${frameAccent}@1:t=fill`,
    `drawtext=fontfile=${hindiFont}:textfile=${tickerFile}:reload=1:x=w-mod(t*50\\,w+tw):y=h-46:fontsize=26:fontcolor=white:box=1:boxcolor=${frameAccent}@0.92:boxborderw=10`
  ];
  if (bannerText) {
    vfParts.push(
      `drawtext=fontfile=${hindiFont}:text='${bannerText}':x=220:y=80:fontsize=24:fontcolor=white:box=1:boxcolor=${frameAccent}@0.92:boxborderw=8`
    );
  }
  const vf = vfParts.join(',');

  const args = [
    '-hide_banner', '-loglevel', 'warning',
    '-re', '-stream_loop', '-1', '-i', mp4Path,
    '-vf', vf,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-maxrate', '3500k', '-bufsize', '7000k',
    '-pix_fmt', 'yuv420p', '-g', '60',
    '-c:a', 'copy'
  ];
  if (fbKey) {
    args.push(
      '-f', 'tee', '-map', '0:v', '-map', '0:a',
      `[f=flv:onfail=ignore]rtmp://a.rtmp.youtube.com/live2/${ytKey}|[f=flv:onfail=ignore]rtmps://live-api-s.facebook.com:443/rtmp/${fbKey}`
    );
  } else {
    args.push('-f', 'flv', `rtmp://a.rtmp.youtube.com/live2/${ytKey}`);
  }
  return args;
}

/**
 * Evaluate whether the running stream should prefetch & switch to a different slot,
 * or keep the current FFmpeg process running untouched.
 */
async function evaluateAndPrefetchNext({
  currentAssetName,
  now = new Date(),
  fetchSlotsFn = fetchSlotsFromPublicReleases,
  prefetchFn = ensureVerifiedAsset
}) {
  const slots = await fetchSlotsFn();
  const nextSlot = pickVpsVideo(slots, now);
  if (!nextSlot || nextSlot.assetName === currentAssetName) {
    return { shouldSwitch: false, nextSlot: nextSlot || null, verifiedPath: '' };
  }
  // Prefetch & verify while the old FFmpeg stream is STILL running (protect currentAssetName from deletion)
  const verifiedPath = await prefetchFn(nextSlot, CACHE_DIR, verifyMp4WithFfprobe, [currentAssetName]);
  return { shouldSwitch: true, nextSlot, verifiedPath };
}

/**
 * Prefetch the upcoming boundary's video 10 minutes before the boundary without stopping the current stream.
 */
async function evaluatePreBoundaryPrefetch({
  currentSlot,
  now = new Date(),
  secondsRemaining,
  alreadyPrefetchedAsset = '',
  fetchSlotsFn = fetchSlotsFromPublicReleases,
  prefetchFn = ensureVerifiedAsset
}) {
  if (!Number.isFinite(secondsRemaining) || secondsRemaining > PREFETCH_LEAD_SEC || secondsRemaining <= 0) {
    return { prefetched: false, nextSlot: null, verifiedPath: '' };
  }
  const futureTime = new Date(now.getTime() + (secondsRemaining + 5) * 1000);
  const slots = await fetchSlotsFn();
  const nextSlot = pickVpsVideo(slots, futureTime);
  if (!nextSlot || nextSlot.assetName === currentSlot.assetName || nextSlot.assetName === alreadyPrefetchedAsset) {
    return { prefetched: false, nextSlot: null, verifiedPath: '' };
  }
  const verifiedPath = await prefetchFn(nextSlot, CACHE_DIR, verifyMp4WithFfprobe, [currentSlot.assetName]);
  return { prefetched: true, nextSlot, verifiedPath };
}

function getEarlyExitDelayMs(startedAtMs, plannedDurSec, exitCode, switchedOrBoundary, nowMs = Date.now()) {
  if (switchedOrBoundary) return 0;
  const elapsedSec = (nowMs - startedAtMs) / 1000;
  if (elapsedSec < Math.max(0, plannedDurSec - 5) || exitCode !== 0) {
    return EARLY_EXIT_RETRY_MS;
  }
  return 0;
}

function streamWithBackgroundCheck(mp4Path, currentSlot, durationSec, deps = {}) {
  const ytKey = (process.env.YOUTUBE_STREAM_KEY || '').trim();
  const fbKey = (process.env.FACEBOOK_STREAM_KEY || '').trim();
  if (!ytKey) throw new Error('YOUTUBE_STREAM_KEY is required');
  const useOverlay = String(process.env.ENABLE_LIVE_OVERLAY || 'true').toLowerCase() !== 'false';
  const args = useOverlay
    ? buildFfmpegLiveOverlayArgs(mp4Path, ytKey, fbKey, { tickerPath: 'runtime/ticker_live.txt' })
    : buildFfmpegCopyArgs(mp4Path, ytKey, fbKey);
  const pollMs = deps.pollMs ?? POLL_INTERVAL_MS;
  const fetchSlotsFn = deps.fetchSlotsFn ?? fetchSlotsFromPublicReleases;
  const prefetchFn = deps.prefetchFn ?? ensureVerifiedAsset;
  const startedAtMs = Date.now();

  return new Promise((resolve) => {
    let switchedNext = null;
    let prefetchedNext = null;
    let boundaryReached = false;
    let checking = false;
    const child = spawn('ffmpeg', args, {
      cwd: WORK_DIR,
      env: { ...process.env, TZ: 'Asia/Kolkata' },
      stdio: 'inherit'
    });

    const endTimer = setTimeout(() => {
      boundaryReached = true;
      if (prefetchedNext) {
        switchedNext = prefetchedNext;
      }
      child.kill('SIGTERM');
    }, durationSec * 1000);

    // Every 5 minutes: (a) switch immediately if repeat mode finds a ready current slot,
    // and (b) 10 minutes before boundary, prefetch next slot in background without stopping stream.
    const pollTimer = setInterval(async () => {
      if (checking || switchedNext) return;
      checking = true;
      try {
        const now = new Date();
        const res = await evaluateAndPrefetchNext({
          currentAssetName: currentSlot.assetName,
          now,
          fetchSlotsFn,
          prefetchFn
        });
        if (res.shouldSwitch && res.nextSlot && res.verifiedPath) {
          console.log(`[Oracle Streamer] Verified ${res.nextSlot.assetName} in background; switching from ${currentSlot.assetName}...`);
          switchedNext = { slot: res.nextSlot, mp4Path: res.verifiedPath };
          child.kill('SIGTERM');
          return;
        }
        const elapsedSec = (Date.now() - startedAtMs) / 1000;
        const remainingSec = durationSec - elapsedSec;
        const pre = await evaluatePreBoundaryPrefetch({
          currentSlot,
          now,
          secondsRemaining: remainingSec,
          alreadyPrefetchedAsset: prefetchedNext?.slot?.assetName || '',
          fetchSlotsFn,
          prefetchFn
        });
        if (pre.prefetched && pre.nextSlot && pre.verifiedPath) {
          console.log(`[Oracle Streamer] Pre-fetched next slot ${pre.nextSlot.assetName} 10m before boundary.`);
          prefetchedNext = { slot: pre.nextSlot, mp4Path: pre.verifiedPath };
        }
      } catch (err) {
        console.warn('[Oracle Streamer] 5m background check/prefetch failed (keeping current stream):', err.message);
      } finally {
        checking = false;
      }
    }, pollMs);

    child.on('exit', (code) => {
      clearTimeout(endTimer);
      clearInterval(pollTimer);
      const retryDelayMs = getEarlyExitDelayMs(startedAtMs, durationSec, code ?? 0, Boolean(switchedNext || boundaryReached));
      resolve({ code: code ?? 0, switchedNext, retryDelayMs });
    });
  });
}

async function runDaemon() {
  cleanupStrayParts(CACHE_DIR); // clean stray .part files on boot, keep verified .mp4s
  await refreshLiveTicker(TICKER_LIVE_PATH).catch(() => {});
  const tickerTimer = setInterval(() => {
    refreshLiveTicker(TICKER_LIVE_PATH).catch((e) => console.warn('[Live Ticker] Refresh error:', e.message));
  }, TICKER_REFRESH_MS);
  process.on('SIGTERM', () => clearInterval(tickerTimer));
  let pendingNext = null;

  while (true) {
    try {
      let chosen;
      let mp4Path;
      let slots = [];

      if (pendingNext) {
        chosen = pendingNext.slot;
        mp4Path = pendingNext.mp4Path;
        pendingNext = null;
      } else {
        try {
          slots = await fetchSlotsFromPublicReleases();
        } catch (e) {
          console.warn('[Oracle Streamer] Release API error, using local verified cache:', e.message);
        }
        if (!slots.length) {
          slots = listVerifiedLocalSlots(CACHE_DIR);
        }
        chosen = pickVpsVideo(slots, new Date(), { allowSafeFallback: true, requireApproval: true });
        if (!chosen) {
          console.log('[Oracle Streamer] No eligible past/current video or bumper.mp4 yet; waiting 60s...');
          await new Promise((r) => setTimeout(r, 60000));
          continue;
        }
        try {
          mp4Path = await ensureVerifiedAsset(chosen, CACHE_DIR);
        } catch (dlErr) {
          console.error('[Oracle Streamer] Download/verify failed, falling back to local verified video:', dlErr.message);
          const localSlots = listVerifiedLocalSlots(CACHE_DIR);
          const localChosen = pickVpsVideo(localSlots);
          if (!localChosen) {
            await new Promise((r) => setTimeout(r, 30000));
            continue;
          }
          chosen = localChosen;
          mp4Path = path.join(CACHE_DIR, localChosen.assetName);
        }
      }

      // Now that the new file is active, clean any older non-active MP4s
      cleanupOldCacheFiles([chosen.assetName], CACHE_DIR);

      const dur = secondsUntilNextIstBoundary(new Date(), chosen, slots);
      console.log(`[Oracle Streamer] Streaming -c copy: ${chosen.assetName} (mode=${chosen.mode}) for ${dur}s...`);
      const res = await streamWithBackgroundCheck(mp4Path, chosen, dur);
      if (res && res.switchedNext) {
        pendingNext = res.switchedNext;
      } else if (res && res.retryDelayMs > 0) {
        console.warn(`[Oracle Streamer] FFmpeg exited early (code=${res.code}); waiting ${Math.round(res.retryDelayMs / 1000)}s before retry...`);
        await new Promise((r) => setTimeout(r, res.retryDelayMs));
      }
    } catch (err) {
      console.error('[Oracle Streamer] Loop error:', err.message);
      await new Promise((r) => setTimeout(r, 15000));
    }
  }
}

if (require.main === module) {
  runDaemon().catch((err) => {
    console.error('ORACLE STREAMER FATAL:', err);
    process.exit(1);
  });
}

module.exports = {
  parseLiveAssetFilename,
  pickVpsVideo,
  secondsUntilNextIstBoundary,
  ensureVerifiedAsset,
  cleanupOldCacheFiles,
  buildFfmpegCopyArgs,
  buildFfmpegLiveOverlayArgs,
  writeLiveTickerAtomic,
  refreshLiveTicker,
  listVerifiedLocalSlots,
  getSafeFallbackVideo,
  evaluateAndPrefetchNext,
  evaluatePreBoundaryPrefetch,
  getEarlyExitDelayMs
};
