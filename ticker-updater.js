const fs = require('fs');
const path = require('path');

const WORK_DIR = __dirname;
const TICKER_PATH = path.join(WORK_DIR, 'ticker.txt');
const TICKER_TMP_PATH = path.join(WORK_DIR, 'ticker.txt.tmp');
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const REFRESH_INTERVAL_MS = 10 * 60 * 1000; // 10 minutes
const ROTATE_INTERVAL_MS = 10 * 1000; // 10 seconds per headline

function formatIST(date = new Date()) {
  return date.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  }) + ' IST';
}

function decodeHtml(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeForFfmpegDrawtext(str = '') {
  return str
    .replace(/[:'%\\\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);
}

function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? decodeHtml(m[1]) : '';
}

async function fetchFreshJharkhandHeadlines() {
  const sourcesPath = path.join(WORK_DIR, 'sources.json');
  if (!fs.existsSync(sourcesPath)) return [];
  const sources = JSON.parse(fs.readFileSync(sourcesPath, 'utf8'));
  const feeds = [];
  for (const [catKey, list] of Object.entries(sources)) {
    if (catKey === 'sensitiveKeywords' || !Array.isArray(list)) continue;
    for (const src of list) {
      if (src && src.url) feeds.push(src);
    }
  }

  const cutoffMs = Date.now() - FIVE_HOURS_MS;
  const collected = [];

  await Promise.all(
    feeds.map(async (src) => {
      try {
        const res = await fetch(src.url, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          signal: AbortSignal.timeout(7000)
        });
        if (!res.ok) return;
        const xml = await res.text();
        const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].slice(0, 12);
        for (const m of items) {
          const itemXml = m[1];
          const rawTitle = extractTag(itemXml, 'title');
          const pubRaw = extractTag(itemXml, 'pubDate') || extractTag(itemXml, 'dc:date') || extractTag(itemXml, 'updated');
          const pubTs = Date.parse(pubRaw || '');
          if (!Number.isFinite(pubTs) || pubTs < cutoffMs) continue; // strictly last 5 hours only

          const parts = rawTitle.split(' - ');
          if (parts.length > 1) parts.pop();
          const clean = sanitizeForFfmpegDrawtext(parts.join(' - ').trim() || rawTitle);
          if (clean && clean.length >= 12) {
            collected.push({ headline: clean, pubTs });
          }
        }
      } catch {}
    })
  );

  collected.sort((a, b) => b.pubTs - a.pubTs);
  const seen = new Set();
  const top10 = [];
  for (const item of collected) {
    const key = item.headline.toLowerCase().slice(0, 50);
    if (seen.has(key)) continue;
    seen.add(key);
    top10.push(item.headline);
    if (top10.length >= 10) break;
  }
  return top10;
}

function writeTickerAtomic(text) {
  const safe = sanitizeForFfmpegDrawtext(text) || 'News Yatra झारखंड — ताज़ा बड़ी खबरें';
  fs.writeFileSync(TICKER_TMP_PATH, `${safe}\n`, 'utf8');
  fs.renameSync(TICKER_TMP_PATH, TICKER_PATH);
}

function loadFallbackHeadlines() {
  const storiesPath = path.join(WORK_DIR, 'stories.json');
  if (fs.existsSync(storiesPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
      const list = (data.stories || [])
        .map((s) => sanitizeForFfmpegDrawtext(s.headline || ''))
        .filter((h) => h.length >= 10)
        .slice(0, 10);
      if (list.length) return list;
    } catch {}
  }
  return ['News Yatra झारखंड — ताज़ा बड़ी खबरें'];
}

async function updateTicker() {
  const fresh = await fetchFreshJharkhandHeadlines();
  if (fresh.length > 0) {
    writeTickerAtomic(fresh[0]);
    console.log(`[${formatIST()}] Updated ticker.txt with ${fresh.length} fresh (<5h) Jharkhand headlines.`);
    return fresh;
  }
  if (!fs.existsSync(TICKER_PATH) || fs.statSync(TICKER_PATH).size === 0) {
    const fallback = loadFallbackHeadlines();
    writeTickerAtomic(fallback[0]);
    console.log(`[${formatIST()}] No <5h items; initialized ticker.txt with fallback (${fallback.length}).`);
    return fallback;
  }
  console.log(`[${formatIST()}] No <5h items in refresh; keeping existing ticker.txt untouched.`);
  return [];
}

async function watchTicker() {
  let headlines = await updateTicker();
  if (!headlines.length && fs.existsSync(TICKER_PATH)) {
    const cur = fs.readFileSync(TICKER_PATH, 'utf8').trim();
    if (cur) headlines = [cur];
  }
  let idx = 0;

  const rotateTimer = setInterval(() => {
    if (!headlines.length) return;
    idx = (idx + 1) % headlines.length;
    try {
      writeTickerAtomic(headlines[idx]);
    } catch (e) {
      console.error(`[${formatIST()}] Ticker rotate write error:`, e.message);
    }
  }, ROTATE_INTERVAL_MS);

  const refreshTimer = setInterval(async () => {
    try {
      const fresh = await fetchFreshJharkhandHeadlines();
      if (fresh.length > 0) {
        headlines = fresh;
        idx = 0;
        writeTickerAtomic(headlines[0]);
        console.log(`[${formatIST()}] Refreshed 10m ticker pool: ${fresh.length} fresh (<5h) Jharkhand headlines.`);
      } else {
        console.log(`[${formatIST()}] 10m refresh: 0 fresh (<5h) headlines; keeping previous pool (${headlines.length}).`);
      }
    } catch (e) {
      console.error(`[${formatIST()}] Ticker 10m refresh error:`, e.message);
    }
  }, REFRESH_INTERVAL_MS);

  process.on('SIGTERM', () => {
    clearInterval(rotateTimer);
    clearInterval(refreshTimer);
    process.exit(0);
  });
  process.on('SIGINT', () => {
    clearInterval(rotateTimer);
    clearInterval(refreshTimer);
    process.exit(0);
  });
}

if (require.main === module) {
  if (process.argv.includes('--watch')) {
    watchTicker().catch((e) => {
      console.error(e);
      process.exit(1);
    });
  } else {
    updateTicker().catch((e) => {
      console.error(e);
      process.exit(1);
    });
  }
}

module.exports = { formatIST, updateTicker, fetchFreshJharkhandHeadlines, writeTickerAtomic };
