const fs = require('fs');
const path = require('path');

const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;

function getArgValue(prefix, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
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

async function attachYouTubeThumbnail(accessToken, videoId, thumbnailPath, fetchFn = fetch) {
  if (!thumbnailPath || !fs.existsSync(thumbnailPath)) {
    const warning = `Thumbnail file missing: ${thumbnailPath || '(none)'}; skipping thumbnails.set.`;
    console.warn(`⚠️ ${warning}`);
    return { thumbnailAttached: false, warning };
  }
  const size = fs.statSync(thumbnailPath).size;
  if (size > MAX_THUMBNAIL_BYTES) {
    const warning = `Thumbnail exceeds 2MB limit (${size} bytes > ${MAX_THUMBNAIL_BYTES}); skipping thumbnails.set.`;
    console.warn(`⚠️ ${warning}`);
    return { thumbnailAttached: false, warning };
  }

  const jpgBuf = fs.readFileSync(thumbnailPath);
  const res = await fetchFn(
    `https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${encodeURIComponent(videoId)}`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'image/jpeg',
        'Content-Length': String(jpgBuf.length)
      },
      body: jpgBuf
    }
  );
  if (res.status === 403) {
    const detail = await res.text();
    const warning = `YouTube thumbnails.set returned HTTP 403 (channel phone verification required): ${detail}`;
    console.warn(`⚠️ ${warning}`);
    return { thumbnailAttached: false, status: 403, warning };
  }
  if (!res.ok) {
    const detail = await res.text();
    const warning = `YouTube thumbnails.set failed (HTTP ${res.status}): ${detail}`;
    console.warn(`⚠️ ${warning}`);
    return { thumbnailAttached: false, status: res.status, warning };
  }
  console.log(`✅ Attached YouTube thumbnail for videoId=${videoId} (${size} bytes).`);
  return { thumbnailAttached: true, status: res.status };
}

async function uploadYouTubeVideoWithThumbnail({
  accessToken,
  videoPath,
  thumbnailPath = '',
  title = 'News Yatra Bulletin',
  description = '',
  tags = '',
  privacyStatus = 'private',
  publishAt = '',
  fetchFn = fetch
}) {
  if (!accessToken) throw new Error('YouTube accessToken is required');
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }
  const stat = fs.statSync(videoPath);
  const statusObj = {
    privacyStatus,
    selfDeclaredMadeForKids: false
  };
  if (publishAt) statusObj.publishAt = publishAt;

  const metadata = {
    snippet: {
      title: String(title || 'News Yatra Bulletin').slice(0, 100),
      description: String(description || ''),
      tags: String(tags || 'News Yatra,Hindi News,Bihar News,Jharkhand News')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean)
        .slice(0, 15),
      categoryId: '25',
      defaultLanguage: 'hi'
    },
    status: statusObj
  };

  const initRes = await fetchFn(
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
    throw new Error(`YouTube videos.insert init failed (${initRes.status}): ${await initRes.text()}`);
  }
  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) throw new Error('YouTube videos.insert missing Location header');

  const fileBuf = fs.readFileSync(videoPath);
  const upRes = await fetchFn(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Length': String(stat.size),
      'Content-Type': 'video/mp4'
    },
    body: fileBuf
  });
  if (!upRes.ok) {
    throw new Error(`YouTube videos.insert PUT failed (${upRes.status}): ${await upRes.text()}`);
  }
  const upJson = await upRes.json();
  const videoId = upJson.id || '';
  if (!videoId) throw new Error('YouTube videos.insert returned empty videoId');

  const thumbRes = thumbnailPath
    ? await attachYouTubeThumbnail(accessToken, videoId, thumbnailPath, fetchFn)
    : { thumbnailAttached: false, warning: 'No thumbnailPath provided' };

  return {
    videoId,
    url: `https://youtu.be/${videoId}`,
    ...thumbRes
  };
}

async function main() {
  const queueJsonPath = getArgValue('--queue-json=', path.join(process.cwd(), 'live_queue.json'));
  const runDir = getArgValue('--run-dir=', process.cwd());
  const thumbDir = getArgValue('--thumb-dir=', path.join(process.cwd(), 'thumbnails'));
  const dryRun = process.argv.includes('--dry-run');

  if (!fs.existsSync(queueJsonPath)) {
    console.log(`No ${queueJsonPath} found; skipping YouTube slot upload.`);
    return;
  }
  const queueItems = JSON.parse(fs.readFileSync(queueJsonPath, 'utf8'));
  if (!Array.isArray(queueItems) || !queueItems.length) {
    console.log('live_queue.json has 0 items; skipping YouTube slot upload.');
    return;
  }

  const token = dryRun ? 'dry-run-token' : await getYouTubeAccessToken();
  if (!token) {
    console.log('YOUTUBE_TOKEN_JSON not set; skipping YouTube slot upload.');
    return;
  }

  for (const it of queueItems) {
    const mp4Path = path.join(runDir, it.uploadAssetName || '');
    const thumbPath = path.join(thumbDir, `thumb_${it.slotKey || 'slot01'}.jpg`);
    if (!fs.existsSync(mp4Path)) {
      console.warn(`Upload MP4 missing for ${it.id}: ${mp4Path}; skipping.`);
      continue;
    }
    if (dryRun) {
      console.log(`[Dry Run] Would upload ${mp4Path} with thumbnail ${thumbPath} (title="${it.ytTitle}")`);
      continue;
    }
    try {
      const res = await uploadYouTubeVideoWithThumbnail({
        accessToken: token,
        videoPath: mp4Path,
        thumbnailPath: thumbPath,
        title: it.ytTitle || it.windowLabel || 'News Yatra',
        description: it.ytDescription || '',
        tags: it.ytTags || ''
      });
      console.log(`✅ Uploaded slot ${it.id} -> ${res.url} (thumbnailAttached=${res.thumbnailAttached})`);
    } catch (err) {
      console.warn(`⚠️ YouTube upload failed for ${it.id}: ${err.message}`);
    }
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  MAX_THUMBNAIL_BYTES,
  attachYouTubeThumbnail,
  uploadYouTubeVideoWithThumbnail
};
