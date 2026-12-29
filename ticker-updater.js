const fs = require('fs');
const path = require('path');

const WORK_DIR = __dirname;
const TICKER_PATH = path.join(WORK_DIR, 'ticker.txt');
const TICKER_TMP_PATH = path.join(WORK_DIR, 'ticker.txt.tmp');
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

function sanitizeForFfmpegDrawtext(str = '') {
  return str
    .replace(/[:'%\\\r\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 110);
}

function writeTickerAtomic(text) {
  const safe = sanitizeForFfmpegDrawtext(text) || 'News Yatra — ताज़ा बड़ी खबरें';
  fs.writeFileSync(TICKER_TMP_PATH, `${safe}\n`, 'utf8');
  fs.renameSync(TICKER_TMP_PATH, TICKER_PATH);
}

function extractApprovedHeadlinesFromDoc(docData = {}) {
  const slotApprovals = docData.slotApprovals || {};
  const approvedSlotKeys = new Set(
    Object.entries(slotApprovals)
      .filter(([, v]) => v && v.status === 'approved')
      .map(([k]) => k)
  );
  const stories = Array.isArray(docData.stories) ? docData.stories : [];
  const list = [];
  const seen = new Set();

  for (const s of stories) {
    if (!s || !s.headline) continue;
    const slotKey = String(s.slotKey || s.slot_key || '').trim();
    const slotStatus = slotKey && slotApprovals[slotKey] ? String(slotApprovals[slotKey].status || '') : '';
    let isApproved = false;
    if (slotKey && slotStatus) {
      isApproved = slotStatus === 'approved';
    } else if (slotKey) {
      isApproved = approvedSlotKeys.has(slotKey);
    } else {
      isApproved = s.approved === true;
    }
    if (!isApproved) continue;
    const clean = sanitizeForFfmpegDrawtext(s.headline);
    if (clean.length < 10) continue;
    const key = clean.toLowerCase().slice(0, 50);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(clean);
    if (list.length >= 15) break;
  }
  return list;
}

async function fetchApprovedHeadlinesFromFirestore() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return [];
  try {
    let serviceAccount;
    if (raw.startsWith('{')) {
      serviceAccount = JSON.parse(raw);
    } else if (fs.existsSync(raw)) {
      serviceAccount = JSON.parse(fs.readFileSync(raw, 'utf8'));
    } else {
      return [];
    }
    const admin = require('firebase-admin');
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    }
    const db = admin.firestore();
    const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
    const candidates = [`${istDate}_daily`, 'daily'];
    for (const docId of candidates) {
      const snap = await db.collection('news_yatra_bulletins').doc(docId).get();
      if (snap.exists) {
        const lines = extractApprovedHeadlinesFromDoc(snap.data() || {});
        if (lines.length > 0) return lines;
      }
    }
    // Fallback: check most recent bulletin doc if today's is not approved yet
    const recentSnap = await db.collection('news_yatra_bulletins').orderBy('istDate', 'desc').limit(3).get();
    for (const d of recentSnap.docs) {
      const lines = extractApprovedHeadlinesFromDoc(d.data() || {});
      if (lines.length > 0) return lines;
    }
  } catch (e) {
    console.error(`[${formatIST()}] Firestore ticker fetch error:`, e.message);
  }
  return [];
}

function loadApprovedLocalHeadlines() {
  const finalPath = path.join(WORK_DIR, 'selected_final.json');
  const storiesPath = path.join(WORK_DIR, 'stories.json');
  if (!fs.existsSync(storiesPath) || !fs.existsSync(finalPath)) return [];
  try {
    const sData = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
    const fData = JSON.parse(fs.readFileSync(finalPath, 'utf8'));
    return extractApprovedHeadlinesFromDoc({
      stories: sData.stories || [],
      slotApprovals: fData.slotApprovals || {}
    });
  } catch {
    return [];
  }
}

async function updateTicker() {
  let approved = await fetchApprovedHeadlinesFromFirestore();
  if (!approved.length) {
    approved = loadApprovedLocalHeadlines();
  }
  if (approved.length > 0) {
    writeTickerAtomic(approved[0]);
    console.log(`[${formatIST()}] Updated ticker.txt with ${approved.length} approved headlines.`);
    return approved;
  }
  if (!fs.existsSync(TICKER_PATH) || fs.statSync(TICKER_PATH).size === 0) {
    const fallback = ['News Yatra — ताज़ा बड़ी खबरें'];
    writeTickerAtomic(fallback[0]);
    console.log(`[${formatIST()}] No approved headlines found; initialized safe default ticker.`);
    return fallback;
  }
  console.log(`[${formatIST()}] No approved headlines update; keeping existing ticker.txt.`);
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
      const fresh = await updateTicker();
      if (fresh.length > 0) {
        headlines = fresh;
        idx = 0;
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

module.exports = {
  formatIST,
  updateTicker,
  extractApprovedHeadlinesFromDoc,
  fetchApprovedHeadlinesFromFirestore,
  writeTickerAtomic
};
