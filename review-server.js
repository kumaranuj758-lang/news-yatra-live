const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { getSessionFromIST, initFirebase, pushApproved, pushFlagged } = require('./firebase-sync');

const PORT = 3456;
const WORK_DIR = __dirname;
const NODE_EXE = process.execPath;
const REMINDER_INTERVAL_MS = 600000; // 10 minutes
const REVIEW_URL = (process.env.REVIEW_URL || '').trim() || `http://127.0.0.1:${PORT}/review.html`;

// Load .env if present
const envPath = path.join(WORK_DIR, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
}

const NTFY_TOPIC = (process.env.NTFY_TOPIC || '').trim();
const TELEGRAM_BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TELEGRAM_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const REVIEW_PIN = (process.env.REVIEW_PIN || '').trim();
const ADMIN_FIREBASE_UID = (process.env.ADMIN_FIREBASE_UID || '').trim();

const reviewJsonPath = path.join(WORK_DIR, 'review_data.json');
const finalJsonPath = path.join(WORK_DIR, 'selected_final.json');
const queueDir = path.join(WORK_DIR, 'queue');
const pendingSwitchPath = path.join(queueDir, 'pending_switch.json');
const activeMetaPath = path.join(queueDir, 'active_bulletin_meta.json');
const liveLockPath = path.join(queueDir, 'live_lock.json');
const outputVideoPath = path.join(WORK_DIR, 'news-yatra-live-test.mp4');
const LOCK_STALE_MS = 90000;

function readLiveLock() {
  if (!fs.existsSync(liveLockPath)) return null;
  try {
    const lock = JSON.parse(fs.readFileSync(liveLockPath, 'utf8'));
    if (Date.now() - Number(lock.lastHeartbeatMs || 0) > LOCK_STALE_MS) {
      return null;
    }
    return lock;
  } catch {
    return null;
  }
}

function writeLiveLock(lock) {
  fs.mkdirSync(queueDir, { recursive: true });
  fs.writeFileSync(liveLockPath, JSON.stringify(lock, null, 2), 'utf8');
}

function cleanupOldQueueFiles() {
  if (!fs.existsSync(queueDir)) return;
  const maxAgeMs = 48 * 3600 * 1000;
  const protectedFiles = new Set();
  for (const metaFile of [pendingSwitchPath, activeMetaPath]) {
    if (fs.existsSync(metaFile)) {
      try {
        const m = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        if (m.liveFile) protectedFiles.add(path.resolve(m.liveFile));
        if (m.uploadFile) protectedFiles.add(path.resolve(m.uploadFile));
        if (m.activeLiveFile) protectedFiles.add(path.resolve(m.activeLiveFile));
      } catch {}
    }
  }
  for (const name of fs.readdirSync(queueDir)) {
    if (!name.endsWith('.mp4')) continue;
    const full = path.resolve(queueDir, name);
    if (protectedFiles.has(full)) continue;
    try {
      const ageMs = Date.now() - fs.statSync(full).mtimeMs;
      if (ageMs > maxAgeMs) {
        fs.unlinkSync(full);
        console.log(`[${formatIST()}] 48h auto-cleanup deleted: ${name}`);
      }
    } catch {}
  }
}

cleanupOldQueueFiles();
setInterval(cleanupOldQueueFiles, 6 * 3600 * 1000);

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

function getISTStamp(date = new Date()) {
  const p = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
  }).formatToParts(date).reduce((acc, x) => { acc[x.type] = x.value; return acc; }, {});
  return `${p.year}${p.month}${p.day}_${p.hour}${p.minute}${p.second}`;
}

let reviewPending = false;
let videoReady = fs.existsSync(outputVideoPath);
let lastUpdated = null;
let reminderTimer = null;

function readReviewMeta() {
  if (!fs.existsSync(reviewJsonPath)) return { storyCount: 0, mtimeMs: 0, iso: null };
  try {
    const stat = fs.statSync(reviewJsonPath);
    const data = JSON.parse(fs.readFileSync(reviewJsonPath, 'utf8'));
    return {
      storyCount: Array.isArray(data.stories) ? data.stories.length : 0,
      mtimeMs: stat.mtimeMs,
      iso: formatIST(stat.mtime)
    };
  } catch {
    return { storyCount: 0, mtimeMs: 0, iso: null };
  }
}

async function sendPushNotification(message) {
  console.log(`[NOTIFY] ${message.replace(/\n/g, ' | ')}`);
  if (NTFY_TOPIC) {
    try {
      await fetch(`https://ntfy.sh/${encodeURIComponent(NTFY_TOPIC)}`, {
        method: 'POST',
        headers: { 'Title': 'News Yatra Alert' },
        body: message
      });
    } catch (err) {
      console.error('[ntfy.sh error]', err.message);
    }
  }
  if (TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: TELEGRAM_CHAT_ID, text: message })
      });
      if (!res.ok) {
        const errBody = await res.text();
        console.error(`[Telegram error] HTTP ${res.status}: ${errBody}`);
      }
    } catch (err) {
      console.error('[Telegram error]', err.message);
    }
  }
}

function startReminderLoop() {
  if (reminderTimer) return;
  reminderTimer = setInterval(() => {
    if (!reviewPending) {
      stopReminderLoop();
      return;
    }
    sendPushNotification(
      `⏰ News Yatra अलर्ट: फ़ोटो रिव्यू अभी पेंडिंग है! कृपया जल्दी देखकर मंज़ूरी दें ताकि अगला अपलोड समय मिस न हो।\n${REVIEW_URL}`
    );
  }, REMINDER_INTERVAL_MS);
  console.log(`Started 10-minute reminder loop (${REMINDER_INTERVAL_MS} ms).`);
}

function stopReminderLoop() {
  if (reminderTimer) {
    clearInterval(reminderTimer);
    reminderTimer = null;
    console.log('Stopped 10-minute reminder loop.');
  }
}

function syncInitialPendingState() {
  const rev = readReviewMeta();
  lastUpdated = rev.iso;
  if (rev.mtimeMs > 0) {
    const finalMtime = fs.existsSync(finalJsonPath) ? fs.statSync(finalJsonPath).mtimeMs : 0;
    if (rev.mtimeMs > finalMtime) {
      reviewPending = true;
      startReminderLoop();
    }
  }
}

syncInitialPendingState();

// Watch review_data.json for newly generated bulletins
fs.watchFile(reviewJsonPath, { interval: 10000 }, (curr, prev) => {
  if (curr.mtimeMs && curr.mtimeMs !== prev.mtimeMs) {
    reviewPending = true;
    videoReady = false;
    lastUpdated = curr.mtime.toISOString();
    console.log('Detected new review_data.json -> reviewPending = true');
    startReminderLoop();
  }
});

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg'
};

function handleApprove(req, res) {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    try {
      const finalData = JSON.parse(body);
      fs.writeFileSync(finalJsonPath, JSON.stringify(finalData, null, 2), 'utf8');

      const storiesPath = path.join(WORK_DIR, 'stories.json');
      const storiesData = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
      const byId = new Map((finalData.stories || []).map((s) => [s.id, s.images]));
      for (const st of storiesData.stories || []) {
        const imgs = byId.get(st.id);
        if (Array.isArray(imgs) && imgs.length) st.images = imgs;
      }
      fs.writeFileSync(storiesPath, JSON.stringify(storiesData, null, 2), 'utf8');

      // Sync approved selections to Firestore so render-and-schedule.yml pulls them
      const activeSession = (finalData.session || storiesData.session || getSessionFromIST()).toLowerCase();
      try {
        const fb = initFirebase();
        if (fb) {
          pushApproved(fb, activeSession, finalData).catch((e) => {
            console.error('[Firestore pushApproved error]', e.message);
          });
        }
      } catch (fbErr) {
        console.error('[Firestore init error]', fbErr.message);
      }

      reviewPending = false;
      videoReady = false;
      stopReminderLoop();

      fs.mkdirSync(queueDir, { recursive: true });
      const stamp = getISTStamp();
      const liveFile = path.join(queueDir, `bulletin_${stamp}_live.mp4`);
      const uploadFile = path.join(queueDir, `bulletin_${stamp}_upload.mp4`);
      const schedTime = finalData.scheduledTime || 'now';
      let schedMs = Number(finalData.scheduledTimestampMs || Date.now());
      if (typeof schedTime === 'string' && schedTime.startsWith('manual:')) {
        const hhmm = schedTime.split(':')[1] + ':' + schedTime.split(':')[2];
        const p = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Kolkata',
          year: 'numeric', month: '2-digit', day: '2-digit'
        }).formatToParts(new Date()).reduce((acc, x) => { acc[x.type] = x.value; return acc; }, {});
        let target = new Date(`${p.year}-${p.month}-${p.day}T${hhmm}:00+05:30`);
        if (target.getTime() <= Date.now()) target = new Date(target.getTime() + 86400000);
        schedMs = target.getTime();
      }
      const schedIst = finalData.scheduledIst || formatIST(new Date(schedMs));

      const voiceEngine = (finalData.voiceEngine || process.env.VOICE_ENGINE || 'default').toLowerCase();
      const liveArgs = [path.join(WORK_DIR, 'build-video.js'), '--template=live', `--out=${liveFile}`, `--voice-engine=${voiceEngine}`];
      if (voiceEngine === 'local') liveArgs.push('--regen-audio');
      const liveChild = spawn(NODE_EXE, liveArgs, {
        cwd: WORK_DIR,
        stdio: 'inherit'
      });
      liveChild.on('close', (liveCode) => {
        console.log(`[${formatIST()}] build-video.js (live) exited with code ${liveCode}`);
        if (liveCode !== 0 || !fs.existsSync(liveFile)) {
          sendPushNotification(`⚠️ News Yatra: Live build-video.js exited with code ${liveCode}`);
          return;
        }
        fs.copyFileSync(liveFile, outputVideoPath);

        const uploadChild = spawn(NODE_EXE, [path.join(WORK_DIR, 'build-video.js'), '--template=upload', `--out=${uploadFile}`], {
          cwd: WORK_DIR,
          stdio: 'inherit'
        });
        uploadChild.on('close', (upCode) => {
          console.log(`[${formatIST()}] build-video.js (upload) exited with code ${upCode}`);
          fs.writeFileSync(
            pendingSwitchPath,
            JSON.stringify(
              {
                liveFile,
                uploadFile: upCode === 0 && fs.existsSync(uploadFile) ? uploadFile : '',
                scheduledTime: schedTime,
                scheduledIst: schedIst,
                scheduledTimestampMs: schedMs,
                createdAtIst: formatIST(),
                status: 'ready'
              },
              null,
              2
            ),
            'utf8'
          );
          videoReady = true;
          sendPushNotification(`✅ News Yatra (${schedIst}): Live + Upload दोनों वीडियो तैयार हैं!`);
        });
      });

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, pending: reviewPending, message: 'selected_final.json saved! build-video.js is rendering news-yatra-live-test.mp4...' }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  });
}

function parseCookies(cookieHeader = '') {
  const out = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

function isAuthorized(req, urlObj) {
  if (ADMIN_FIREBASE_UID) {
    const hUid = String(req.headers['x-admin-uid'] || '').trim();
    if (hUid && hUid !== ADMIN_FIREBASE_UID) return false;
  }
  if (!REVIEW_PIN) {
    const addr = String(req.socket?.remoteAddress || '');
    return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  }
  const qPin = urlObj.searchParams.get('pin');
  const hPin = req.headers['x-review-pin'];
  const cPin = parseCookies(req.headers.cookie || '').ny_pin;
  return qPin === REVIEW_PIN || hPin === REVIEW_PIN || cPin === REVIEW_PIN;
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-review-pin, Range');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const hostHeader = req.headers.host || `127.0.0.1:${PORT}`;
  const urlObj = new URL(req.url || '/', `http://${hostHeader}`);
  const reqPath = decodeURIComponent(urlObj.pathname);

  const qPin = urlObj.searchParams.get('pin');
  if (qPin && qPin === REVIEW_PIN) {
    res.setHeader('Set-Cookie', `ny_pin=${encodeURIComponent(REVIEW_PIN)}; Path=/; HttpOnly; SameSite=Lax`);
  }

  if (!isAuthorized(req, urlObj)) {
    if (reqPath.startsWith('/api/')) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'Unauthorized: valid PIN required' }));
      return;
    }
    res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!DOCTYPE html><html lang="hi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>News Yatra Login</title><style>body{font-family:sans-serif;background:#061838;color:#fff;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}form{background:#0b224d;padding:28px;border-radius:12px;border:2px solid #facc15;text-align:center;width:300px}input{width:100%;padding:10px;margin:12px 0;border-radius:8px;border:none;font-size:18px;text-align:center}button{width:100%;padding:10px;background:#dc2626;color:#fff;border:none;border-radius:8px;font-size:16px;font-weight:700;cursor:pointer}</style></head><body><form method="GET" action="/review.html"><h2 style="color:#facc15;margin:0 0 8px">NEWS YATRA</h2><p style="font-size:13px;color:#cbd5e1">रिव्यू पैनल खोलने के लिए PIN डालें</p><input type="password" name="pin" placeholder="PIN" required autofocus /><button type="submit">खोलें</button></form></body></html>`);
    return;
  }

  if (req.method === 'GET' && reqPath === '/api/status') {
    const meta = readReviewMeta();
    const lock = readLiveLock();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      pending: reviewPending,
      storyCount: meta.storyCount,
      lastUpdated: lastUpdated || meta.iso,
      videoReady,
      liveLock: lock
    }));
    return;
  }

  if ((req.method === 'GET' || req.method === 'POST') && reqPath === '/api/sync-draft') {
    try {
      const reqSession = urlObj.searchParams.get('session') || '';
      const result = syncDraftFromGitHub(reqSession);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/story-feedback') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const session = (payload.session || getSessionFromIST()).toLowerCase();
        const fbPath = path.join(WORK_DIR, 'review_feedback.json');
        const cur = fs.existsSync(fbPath) ? JSON.parse(fs.readFileSync(fbPath, 'utf8')) : { session, items: {} };
        cur.items = cur.items || {};
        cur.items[String(payload.id)] = {
          id: payload.id,
          headline: payload.headline || '',
          status: payload.status || 'pending',
          feedbackNote: payload.feedbackNote || '',
          edited: Boolean(payload.edited),
          images: payload.images || [],
          updatedAt: new Date().toISOString()
        };
        fs.writeFileSync(fbPath, JSON.stringify(cur, null, 2), 'utf8');
        if (payload.status === 'needs_fix') {
          const flagged = Object.values(cur.items).filter((x) => x.status === 'needs_fix');
          fs.writeFileSync(path.join(WORK_DIR, 'flagged_stories.json'), JSON.stringify({ session, stories: flagged, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
          const fb = initFirebase();
          if (fb) await pushFlagged(fb, session, { stories: flagged });
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/edit-story') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const { id, storyIndex, headline, script, imageQuery } = JSON.parse(body || '{}');
        if (fs.existsSync(reviewJsonPath)) {
          const rev = JSON.parse(fs.readFileSync(reviewJsonPath, 'utf8'));
          const st = (rev.stories || []).find((x, i) => x.id === id || i === storyIndex);
          if (st) {
            if (headline) st.headline = headline;
            if (script) st.script = script;
            if (imageQuery !== undefined) st.imageQuery = imageQuery;
            st.edited = true;
            fs.writeFileSync(reviewJsonPath, JSON.stringify(rev, null, 2), 'utf8');
          }
        }
        const storiesPath = path.join(WORK_DIR, 'stories.json');
        if (fs.existsSync(storiesPath)) {
          const sd = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
          const st = (sd.stories || []).find((x, i) => x.id === id || i === storyIndex);
          if (st) {
            if (headline) st.headline = headline;
            if (script) st.anchorScript = script;
            if (imageQuery !== undefined) st.imageQuery = imageQuery;
            fs.writeFileSync(storiesPath, JSON.stringify(sd, null, 2), 'utf8');
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/rerun-flagged') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', async () => {
      try {
        const payload = JSON.parse(body || '{}');
        const flaggedStories = Array.isArray(payload.stories) ? payload.stories : [];
        const session = (payload.session || getSessionFromIST()).toLowerCase();
        fs.writeFileSync(path.join(WORK_DIR, 'flagged_stories.json'), JSON.stringify({ session, stories: flaggedStories, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
        let syncedFirestore = false;
        const fb = initFirebase();
        if (fb) {
          await pushFlagged(fb, session, { stories: flaggedStories });
          syncedFirestore = true;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, session, count: flaggedStories.length, syncedFirestore }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/live-lock') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const { deviceId, deviceName, force } = JSON.parse(body || '{}');
        if (!deviceId) throw new Error('deviceId required');
        const cur = readLiveLock();
        if (cur && cur.activeDeviceId !== deviceId && !force) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, mode: 'monitor', lock: cur, message: `Device ${cur.deviceName || cur.activeDeviceId} is currently live` }));
          return;
        }
        const now = Date.now();
        const nextLock = {
          activeDeviceId: deviceId,
          deviceName: deviceName || deviceId,
          acquiredAtIst: cur && cur.activeDeviceId === deviceId ? cur.acquiredAtIst : formatIST(),
          lastHeartbeatMs: now,
          lastHeartbeatIst: formatIST()
        };
        writeLiveLock(nextLock);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, mode: 'broadcaster', lock: nextLock }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/live-heartbeat') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const { deviceId } = JSON.parse(body || '{}');
        const cur = readLiveLock();
        if (!cur || cur.activeDeviceId !== deviceId) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, mode: 'monitor', lock: cur }));
          return;
        }
        cur.lastHeartbeatMs = Date.now();
        cur.lastHeartbeatIst = formatIST();
        writeLiveLock(cur);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, mode: 'broadcaster', lock: cur }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/live-release') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const { deviceId, force } = JSON.parse(body || '{}');
        const cur = readLiveLock();
        if (cur && (cur.activeDeviceId === deviceId || force)) {
          if (fs.existsSync(liveLockPath)) fs.unlinkSync(liveLockPath);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, mode: 'monitor' }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'GET' && reqPath === '/api/uploads') {
    const items = [];
    if (fs.existsSync(queueDir)) {
      for (const name of fs.readdirSync(queueDir)) {
        if (!name.endsWith('_upload.mp4')) continue;
        const full = path.join(queueDir, name);
        const st = fs.statSync(full);
        items.push({
          name,
          sizeBytes: st.size,
          sizeMB: Number((st.size / (1024 * 1024)).toFixed(2)),
          modifiedIst: formatIST(st.mtime),
          downloadUrl: `/api/uploads/${encodeURIComponent(name)}`
        });
      }
      items.sort((a, b) => b.name.localeCompare(a.name));
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: true, uploads: items }));
    return;
  }

  if (req.method === 'GET' && reqPath.startsWith('/api/uploads/')) {
    const fileName = path.basename(reqPath.slice('/api/uploads/'.length));
    const full = path.join(queueDir, fileName);
    if (!fileName.endsWith('_upload.mp4') || !fs.existsSync(full)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Upload file not found' }));
      return;
    }
    const stat = fs.statSync(full);
    const range = req.headers.range;
    if (range) {
      const parts = range.replace(/bytes=/, '').split('-');
      const start = parseInt(parts[0], 10);
      const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': 'video/mp4',
        'Content-Disposition': `attachment; filename="${fileName}"`
      });
      fs.createReadStream(full, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
      'Content-Disposition': `attachment; filename="${fileName}"`
    });
    fs.createReadStream(full).pipe(res);
    return;
  }

  if (req.method === 'POST' && (reqPath === '/api/approve' || reqPath === '/approve-and-build')) {
    handleApprove(req, res);
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/mark-uploaded') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const parsed = body ? JSON.parse(body) : {};
        let target = parsed.uploadFile
          ? (path.isAbsolute(parsed.uploadFile) ? parsed.uploadFile : path.join(queueDir, path.basename(parsed.uploadFile)))
          : '';
        if (!target && fs.existsSync(queueDir)) {
          const uploads = fs.readdirSync(queueDir)
            .filter((f) => f.endsWith('_upload.mp4'))
            .map((f) => path.join(queueDir, f))
            .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
          if (uploads.length) target = uploads[0];
        }
        let deleted = '';
        if (target && target.startsWith(path.resolve(queueDir)) && fs.existsSync(target)) {
          fs.unlinkSync(target);
          deleted = path.basename(target);
          console.log(`[${formatIST()}] Auto-deleted uploaded file: ${deleted}`);
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, deleted }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/upload-image') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      try {
        const { storyIndex, sceneIndex, dataUrl, base64 } = JSON.parse(body);
        const sNum = Number(storyIndex);
        const scNum = Number(sceneIndex);
        const b64 = base64 || (dataUrl && dataUrl.includes(',') ? dataUrl.split(',')[1] : '');
        if (!b64) throw new Error('No base64 image data provided');
        const buf = Buffer.from(b64, 'base64');
        if (buf.length <= 1024) throw new Error('Uploaded image is empty/corrupt');

        const outName = `manual_${sNum}_${scNum}.jpg`;
        const outPath = path.join(WORK_DIR, 'images', outName);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, buf);
        const localPath = `images/${outName}`;

        if (fs.existsSync(reviewJsonPath)) {
          const rev = JSON.parse(fs.readFileSync(reviewJsonPath, 'utf8'));
          const st = (rev.stories || [])[sNum];
          const sc = st && (st.scenes || [])[scNum];
          if (sc) {
            sc.options = sc.options || [];
            sc.options.push({ file: localPath, source: 'manual_upload', query: 'manual', score: 10, india_context: true });
            sc.selected_index = sc.options.length - 1;
            fs.writeFileSync(reviewJsonPath, JSON.stringify(rev, null, 2), 'utf8');
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, localPath }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  if (req.method === 'POST' && reqPath === '/api/fetch-url') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', async () => {
      try {
        const { url, storyIndex, sceneIndex } = JSON.parse(body);
        const sNum = Number(storyIndex);
        const scNum = Number(sceneIndex);
        if (!url || !url.startsWith('http')) throw new Error('Invalid image URL');

        const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        if (buf.length <= 15 * 1024) throw new Error(`Image too small (${buf.length} bytes <= 15 KB)`);

        const outName = `manual_${sNum}_${scNum}.jpg`;
        const outPath = path.join(WORK_DIR, 'images', outName);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, buf);
        const localPath = `images/${outName}`;

        if (fs.existsSync(reviewJsonPath)) {
          const rev = JSON.parse(fs.readFileSync(reviewJsonPath, 'utf8'));
          const st = (rev.stories || [])[sNum];
          const sc = st && (st.scenes || [])[scNum];
          if (sc) {
            sc.options = sc.options || [];
            sc.options.push({ file: localPath, source: 'manual_url', query: url, score: 10, india_context: true });
            sc.selected_index = sc.options.length - 1;
            fs.writeFileSync(reviewJsonPath, JSON.stringify(rev, null, 2), 'utf8');
          }
        }

        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, localPath }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }

  const relPath = reqPath === '/' ? 'review.html' : reqPath.replace(/^\/+/, '');
  const fullPath = path.resolve(WORK_DIR, relPath);
  if (!fullPath.startsWith(WORK_DIR) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = path.extname(fullPath).toLowerCase();
  const contentType = MIME[ext] || 'application/octet-stream';
  const stat = fs.statSync(fullPath);
  const range = req.headers.range;

  if (range) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    const end = parts[1] ? parseInt(parts[1], 10) : stat.size - 1;
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${stat.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType
    });
    fs.createReadStream(fullPath, { start, end }).pipe(res);
    return;
  }

  const headers = {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes'
  };
  if (ext === '.json' || ext === '.html') {
    headers['Cache-Control'] = 'no-store, no-cache, must-revalidate';
  }
  res.writeHead(200, headers);
  fs.createReadStream(fullPath).pipe(res);
});

function resolveGhExe() {
  const candidates = [
    'gh',
    'C:\\Program Files\\GitHub CLI\\gh.exe',
    'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe') : ''
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'gh') {
      try {
        execFileSync('gh', ['--version'], { stdio: 'ignore', timeout: 5000 });
        return 'gh';
      } catch {}
    } else if (fs.existsSync(c)) {
      return c;
    }
  }
  throw new Error('GitHub CLI (gh) not found in PATH or Program Files');
}

function syncDraftFromGitHub(requestedSession = '') {
  const ghExe = resolveGhExe();
  const preferredSession = ['morning', 'afternoon', 'evening'].includes(requestedSession.toLowerCase())
    ? requestedSession.toLowerCase()
    : getSessionFromIST();
  const runId = execFileSync(
    ghExe,
    ['run', 'list', '--workflow=fetch-and-draft.yml', '--status=success', '--limit=1', '--json', 'databaseId', '-q', '.[0].databaseId'],
    { cwd: WORK_DIR, encoding: 'utf8', timeout: 20000 }
  ).trim();
  if (!runId) {
    throw new Error('No successful fetch-and-draft.yml run found on GitHub');
  }

  const artifactsRaw = execFileSync(
    ghExe,
    ['api', `repos/kumaranuj758-lang/news-yatra-live/actions/runs/${runId}/artifacts`, '--jq', '.artifacts[].name'],
    { cwd: WORK_DIR, encoding: 'utf8', timeout: 20000 }
  ).trim();
  const artifactNames = artifactsRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const preferredName = `news-yatra-drafts-${preferredSession}`;
  const artifactName = artifactNames.includes(preferredName)
    ? preferredName
    : artifactNames.find((n) => n.startsWith('news-yatra-drafts-'));
  if (!artifactName) {
    throw new Error(`No news-yatra-drafts-* artifact found in run ${runId} (found: ${artifactNames.join(', ') || 'none'})`);
  }
  const session = artifactName.replace('news-yatra-drafts-', '');

  const tmpSync = path.join(WORK_DIR, '.tmp-draft-sync');
  fs.rmSync(tmpSync, { recursive: true, force: true });
  fs.mkdirSync(tmpSync, { recursive: true });
  try {
    execFileSync(
      ghExe,
      ['run', 'download', runId, '-n', artifactName, '-D', tmpSync],
      { cwd: WORK_DIR, encoding: 'utf8', timeout: 120000 }
    );
    const nestedDir = path.join(tmpSync, artifactName);
    const srcRoot = fs.existsSync(path.join(nestedDir, 'review_data.json')) ? nestedDir : tmpSync;
    for (const fileName of ['stories.json', 'review_data.json']) {
      const src = path.join(srcRoot, fileName);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(WORK_DIR, fileName));
      }
    }
    const candSrc = path.join(srcRoot, 'images', 'review_candidates');
    const candDst = path.join(WORK_DIR, 'images', 'review_candidates');
    if (fs.existsSync(candSrc)) {
      fs.rmSync(candDst, { recursive: true, force: true });
      fs.cpSync(candSrc, candDst, { recursive: true });
    }
    const outSrc = path.join(srcRoot, 'output');
    const outDst = path.join(WORK_DIR, 'output');
    if (fs.existsSync(outSrc)) {
      fs.cpSync(outSrc, outDst, { recursive: true, force: true });
    }
    const revData = fs.existsSync(reviewJsonPath)
      ? JSON.parse(fs.readFileSync(reviewJsonPath, 'utf8'))
      : { stories: [] };
    const storyCount = Array.isArray(revData.stories) ? revData.stories.length : 0;
    reviewPending = storyCount > 0;
    videoReady = false;
    lastUpdated = new Date().toISOString();
    const result = { ok: true, session, artifactName, runId, storyCount };
    notifyDraftReadyTelegram(result);
    return result;
  } finally {
    fs.rmSync(tmpSync, { recursive: true, force: true });
  }
}

function buildClickableReviewUrl() {
  const base = (process.env.REVIEW_BASE_URL || '').trim().replace(/\/+$/, '');
  if (!base) return REVIEW_URL;
  if (base.includes('.html')) return base;
  return `${base}/review.html`;
}

function notifyDraftReadyTelegram(synced) {
  if (!synced || !synced.storyCount) return;
  const link = buildClickableReviewUrl();
  const msg = `⏰ News Yatra (${synced.session}): ${synced.storyCount} stories का ड्राफ्ट तैयार है! Photos + Audio (story_*.mp3) दोनों रेडी हैं।\n\n🔗 Review Link: ${link}\n\n💡 लिंक पर क्लिक करके सीधे Co-Review पैनल खोलें (PC पर चला रहे हैं तो node review-server.js चालू रखें)।`;
  sendPushNotification(msg).catch(() => {});
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`News Yatra Approval UI running at ${REVIEW_URL} (pending=${reviewPending}, videoReady=${videoReady})`);
  try {
    const synced = syncDraftFromGitHub();
    console.log(`[GitHub Draft Sync] Loaded ${synced.storyCount} stories for ${synced.session} (run ${synced.runId})`);
  } catch (err) {
    console.warn(`[GitHub Draft Sync] Skipped on startup: ${err.message}`);
  }
});
