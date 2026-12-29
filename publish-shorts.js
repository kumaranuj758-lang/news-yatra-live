const fs = require('fs');
const path = require('path');

const WORK_DIR = __dirname;
const DRY_RUN = process.argv.includes('--dry-run') || (Boolean(process.env.GITHUB_REF_NAME) && process.env.GITHUB_REF_NAME !== 'main');
const MAX_YT_PER_DAY = 5;
const MAX_FB_PER_DAY = 12;
const MAX_IG_PER_DAY = 12;

function getArgValue(prefix, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

function initFirebase() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) {
    console.warn('FIREBASE_SERVICE_ACCOUNT not set; skipping Firestore shorts_publish_log.');
    return null;
  }
  const serviceAccount = raw.startsWith('{') ? JSON.parse(raw) : JSON.parse(fs.readFileSync(raw, 'utf8'));
  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  }
  return { db: admin.firestore(), admin };
}

async function getYouTubeAccessToken() {
  const raw = (process.env.YOUTUBE_TOKEN_JSON || '').trim();
  if (!raw) return '';
  const tok = raw.startsWith('{') ? JSON.parse(raw) : JSON.parse(fs.readFileSync(raw, 'utf8'));
  if (tok.refresh_token && tok.client_id && tok.client_secret) {
    const body = new URLSearchParams({
      client_id: tok.client_id,
      client_secret: tok.client_secret,
      refresh_token: tok.refresh_token,
      grant_type: 'refresh_token'
    });
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body
    });
    if (res.ok) {
      const refreshed = await res.json();
      if (refreshed.access_token) return refreshed.access_token;
    } else {
      console.warn('YouTube token refresh failed:', res.status, await res.text());
    }
  }
  return tok.access_token || tok.token || '';
}

async function uploadYouTubeShort(accessToken, videoPath, sh) {
  const stat = fs.statSync(videoPath);
  const metadata = {
    snippet: {
      title: String(sh.ytTitle || sh.headline || 'News Yatra #Shorts').slice(0, 100),
      description: String(sh.ytDescription || sh.headline || ''),
      tags: String(sh.ytTags || 'Shorts,News Yatra,Hindi News').split(',').map((t) => t.trim()).filter(Boolean).slice(0, 15),
      categoryId: '25',
      defaultLanguage: 'hi'
    },
    status: {
      privacyStatus: 'private',
      publishAt: sh.scheduledAt,
      selfDeclaredMadeForKids: false
    }
  };

  const initRes = await fetch(
    'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Length': String(stat.size),
        'X-Upload-Content-Type': 'video/mp4'
      },
      body: JSON.stringify(metadata)
    }
  );
  if (!initRes.ok) {
    throw new Error(`YouTube init failed (${initRes.status}): ${await initRes.text()}`);
  }
  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) throw new Error('YouTube resumable upload missing Location header');

  const fileBuf = fs.readFileSync(videoPath);
  const upRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Length': String(stat.size),
      'Content-Type': 'video/mp4'
    },
    body: fileBuf
  });
  if (!upRes.ok) {
    throw new Error(`YouTube upload PUT failed (${upRes.status}): ${await upRes.text()}`);
  }
  const data = await upRes.json();
  return data.id || '';
}

async function uploadFacebookReel(pageId, pageToken, videoPath, sh) {
  const stat = fs.statSync(videoPath);
  const startRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/video_reels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ upload_phase: 'start', access_token: pageToken })
  });
  if (!startRes.ok) {
    throw new Error(`FB Reels start failed (${startRes.status}): ${await startRes.text()}`);
  }
  const startData = await startRes.json();
  const videoId = startData.video_id;
  if (!videoId) throw new Error('FB Reels start did not return video_id');

  const fileBuf = fs.readFileSync(videoPath);
  const upRes = await fetch(`https://rupload.facebook.com/video-upload/v21.0/${videoId}`, {
    method: 'POST',
    headers: {
      Authorization: `OAuth ${pageToken}`,
      offset: '0',
      file_size: String(stat.size),
      'Content-Type': 'application/octet-stream'
    },
    body: fileBuf
  });
  if (!upRes.ok) {
    throw new Error(`FB Reels binary upload failed (${upRes.status}): ${await upRes.text()}`);
  }

  const schedUnix = Math.floor(Date.parse(sh.scheduledAt) / 1000);
  const canSchedule = Number.isFinite(schedUnix) && schedUnix > Math.floor(Date.now() / 1000) + 600;
  const finishBody = {
    upload_phase: 'finish',
    video_id: videoId,
    description: `${sh.headline}\n\n${sh.ytDescription || ''}`.slice(0, 2000),
    access_token: pageToken
  };
  if (canSchedule) {
    finishBody.video_state = 'SCHEDULED';
    finishBody.published = false;
    finishBody.scheduled_publish_time = schedUnix;
  } else {
    finishBody.video_state = 'PUBLISHED';
    finishBody.published = true;
  }

  const finRes = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/video_reels`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(finishBody)
  });
  if (!finRes.ok) {
    throw new Error(`FB Reels finish failed (${finRes.status}): ${await finRes.text()}`);
  }
  return videoId;
}

async function uploadInstagramReel(igUserId, accessToken, videoUrl, sh) {
  const caption = `${sh.headline}\n\n${sh.ytDescription || ''}`.slice(0, 2200);
  const createRes = await fetch(`https://graph.facebook.com/v27.0/${encodeURIComponent(igUserId)}/media`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      media_type: 'REELS',
      video_url: videoUrl,
      caption,
      access_token: accessToken
    })
  });
  if (!createRes.ok) {
    throw new Error(`IG media container failed (${createRes.status}): ${await createRes.text()}`);
  }
  const createData = await createRes.json();
  const creationId = createData.id;
  if (!creationId) throw new Error('IG media container did not return id');

  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 5000));
    const statusRes = await fetch(
      `https://graph.facebook.com/v27.0/${encodeURIComponent(creationId)}?fields=status_code,status&access_token=${encodeURIComponent(accessToken)}`
    );
    if (!statusRes.ok) {
      throw new Error(`IG container status check failed (${statusRes.status}): ${await statusRes.text()}`);
    }
    const statusData = await statusRes.json();
    const code = String(statusData.status_code || '').toUpperCase();
    if (code === 'FINISHED') break;
    if (code === 'ERROR' || code === 'EXPIRED') {
      throw new Error(`IG container processing failed (${code}): ${JSON.stringify(statusData)}`);
    }
  }

  const pubRes = await fetch(`https://graph.facebook.com/v27.0/${encodeURIComponent(igUserId)}/media_publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      creation_id: creationId,
      access_token: accessToken
    })
  });
  if (!pubRes.ok) {
    throw new Error(`IG media_publish failed (${pubRes.status}): ${await pubRes.text()}`);
  }
  const pubData = await pubRes.json();
  return pubData.id || creationId;
}

function isShortApproved(sh, shortApprovals = {}) {
  if (!sh || !sh.id) return false;
  const entry = shortApprovals && shortApprovals[sh.id];
  if (entry && typeof entry.status === 'string' && entry.status.trim()) {
    return entry.status.trim() === 'approved';
  }
  return sh.approved === true;
}

async function main() {
  const storiesPath = path.resolve(WORK_DIR, getArgValue('--stories=', 'stories.json'));
  const data = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
  const istDate = getArgValue('--date=', data.istDate || new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date()));
  const shortsDir = path.resolve(WORK_DIR, getArgValue('--shorts-dir=', path.join('output', `${istDate}_daily`, 'shorts')));
  const releaseTag = getArgValue('--release-tag=', `batch-${istDate}`);
  const ghRepo = (process.env.GITHUB_REPOSITORY || 'kumaranuj758-lang/news-yatra-live').trim();
  const finalPath = path.resolve(WORK_DIR, getArgValue('--final=', 'selected_final.json'));
  const finalData = fs.existsSync(finalPath) ? JSON.parse(fs.readFileSync(finalPath, 'utf8')) : {};
  const shortApprovals = finalData.shortApprovals || data.shortApprovals || {};
  const shorts = (Array.isArray(data.shorts) ? data.shorts : [])
    .filter((s) => isShortApproved(s, shortApprovals))
    .slice(0, MAX_FB_PER_DAY);

  if (!shorts.length) {
    console.log('No approved shorts to publish.');
    return;
  }

  const fb = initFirebase();
  const ytToken = DRY_RUN ? '' : await getYouTubeAccessToken();
  const fbPageId = (process.env.FB_PAGE_ID || '').trim();
  const fbPageToken = (process.env.FB_PAGE_ACCESS_TOKEN || '').trim();
  const igUserId = (process.env.IG_USER_ID || '').trim();
  if (!DRY_RUN && !igUserId) {
    console.warn('⚠️ IG_USER_ID not set; skipping Instagram Reels publishing.');
  }

  let ytUploaded = 0;
  let fbUploaded = 0;
  let igUploaded = 0;

  for (const sh of shorts) {
    const docId = `${istDate}_${sh.id}`;
    const mp4Path = path.join(shortsDir, `${sh.id}.mp4`);
    let existing = {};
    if (fb) {
      const snap = await fb.db.collection('shorts_publish_log').doc(docId).get();
      if (snap.exists) existing = snap.data() || {};
    }

    const wantsYt = Boolean(sh.publishToYouTube) && ytUploaded < MAX_YT_PER_DAY;
    const mp4Exists = fs.existsSync(mp4Path);

    if (DRY_RUN) {
      const wantsIg = igUploaded < MAX_IG_PER_DAY;
      console.log(`[DRY-RUN] ${sh.id} | mp4=${mp4Exists ? mp4Path : 'MISSING'} | sched=${sh.scheduledAt} | YT=${wantsYt} | FB=true | IG=${wantsIg} | title="${sh.ytTitle}"`);
      if (wantsYt) ytUploaded++;
      fbUploaded++;
      if (wantsIg) igUploaded++;
      continue;
    }

    if (!mp4Exists) {
      console.warn(`Skipping ${sh.id}: ${mp4Path} not found.`);
      continue;
    }

    const logPatch = { id: sh.id, istDate, scheduledAt: sh.scheduledAt, headline: sh.headline };

    // 1) YouTube Shorts (max 5/day, private + publishAt)
    if (wantsYt && !existing.youtubeVideoId) {
      if (ytToken) {
        try {
          const ytId = await uploadYouTubeShort(ytToken, mp4Path, sh);
          ytUploaded++;
          logPatch.youtubeVideoId = ytId;
          logPatch.youtubeStatus = 'scheduled';
          console.log(`[YT SCHEDULED] ${sh.id} -> https://youtube.com/shorts/${ytId} (publishAt=${sh.scheduledAt})`);
        } catch (err) {
          logPatch.youtubeStatus = 'error';
          logPatch.youtubeError = err.message;
          console.error(`[YT ERROR] ${sh.id}:`, err.message);
        }
      } else {
        console.log(`[YT SKIPPED] ${sh.id}: YOUTUBE_TOKEN_JSON not configured.`);
      }
    } else if (existing.youtubeVideoId) {
      ytUploaded++;
      console.log(`[YT ALREADY LOGGED] ${sh.id} -> ${existing.youtubeVideoId}`);
    }

    // 2) Facebook Reels (up to 12/day, scheduled)
    if (fbUploaded < MAX_FB_PER_DAY && !existing.fbReelId) {
      if (fbPageId && fbPageToken) {
        try {
          const fbId = await uploadFacebookReel(fbPageId, fbPageToken, mp4Path, sh);
          fbUploaded++;
          logPatch.fbReelId = fbId;
          logPatch.fbStatus = 'scheduled';
          console.log(`[FB REEL SCHEDULED] ${sh.id} -> video_id=${fbId} (scheduledAt=${sh.scheduledAt})`);
        } catch (err) {
          logPatch.fbStatus = 'error';
          logPatch.fbError = err.message;
          console.error(`[FB ERROR] ${sh.id}:`, err.message);
        }
      } else {
        console.log(`[FB SKIPPED] ${sh.id}: FB_PAGE_ID / FB_PAGE_ACCESS_TOKEN not configured.`);
      }
    } else if (existing.fbReelId) {
      fbUploaded++;
      console.log(`[FB ALREADY LOGGED] ${sh.id} -> ${existing.fbReelId}`);
    }

    // 3) Instagram Reels (up to 12/day via GitHub Release HTTPS URL)
    if (igUploaded < MAX_IG_PER_DAY && !existing.igMediaId) {
      if (igUserId && fbPageToken) {
        const videoUrl = `https://github.com/${ghRepo}/releases/download/${releaseTag}/${sh.id}.mp4`;
        try {
          const igId = await uploadInstagramReel(igUserId, fbPageToken, videoUrl, sh);
          igUploaded++;
          logPatch.igMediaId = igId;
          logPatch.igStatus = 'published';
          console.log(`[IG REEL PUBLISHED] ${sh.id} -> media_id=${igId}`);
        } catch (err) {
          logPatch.igStatus = 'error';
          logPatch.igError = err.message;
          console.error(`[IG ERROR] ${sh.id}:`, err.message);
        }
      } else if (!igUserId) {
        console.log(`[IG SKIPPED] ${sh.id}: IG_USER_ID not configured.`);
      } else {
        console.log(`[IG SKIPPED] ${sh.id}: FB_PAGE_ACCESS_TOKEN not configured.`);
      }
    } else if (existing.igMediaId) {
      igUploaded++;
      console.log(`[IG ALREADY LOGGED] ${sh.id} -> ${existing.igMediaId}`);
    }

    if (fb) {
      logPatch.updatedAt = fb.admin.firestore.FieldValue.serverTimestamp();
      await fb.db.collection('shorts_publish_log').doc(docId).set(logPatch, { merge: true });
    }
  }

  console.log(`Done. YouTube scheduled=${ytUploaded}/${MAX_YT_PER_DAY}, Facebook scheduled=${fbUploaded}/${MAX_FB_PER_DAY}, Instagram scheduled=${igUploaded}/${MAX_IG_PER_DAY}.`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('PUBLISH SHORTS ERROR:', err);
    process.exit(1);
  });
}

module.exports = { isShortApproved };
