const fs = require('fs');
const path = require('path');
const { computeScriptHash, getItemStoryId } = require('./batch-manifest');

const WORK_DIR = __dirname;
const VALID_SESSIONS = new Set(['daily', 'round1', 'round2', 'round3', 'morning', 'afternoon', 'evening']);

function resolveBatchDate(explicitDate = '') {
  if (explicitDate && /^\d{4}-\d{2}-\d{2}$/.test(explicitDate.trim())) {
    return explicitDate.trim();
  }
  for (const fname of ['stories.json', 'review_data.json']) {
    const p = path.join(WORK_DIR, fname);
    if (fs.existsSync(p)) {
      try {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (d && d.istDate && /^\d{4}-\d{2}-\d{2}$/.test(String(d.istDate))) {
          return String(d.istDate);
        }
      } catch {}
    }
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
}

function getTestBranchPrefix() {
  const ref = String(process.env.GITHUB_REF_NAME || '').trim();
  if (!ref || ref === 'main') return '';
  return 'test_' + ref.replace(/[^A-Za-z0-9._-]+/g, '_') + '_';
}

function getBulletinDocId(session, istDate = '') {
  const d = resolveBatchDate(istDate);
  return `${getTestBranchPrefix()}${d}_${session}`;
}

function getArgValue(prefix, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

function getSessionFromIST() {
  const istHour = Number(
    new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false })
  );
  if (istHour >= 4 && istHour < 10) return 'morning';
  if (istHour >= 10 && istHour < 16) return 'afternoon';
  return 'evening';
}

function initFirebase() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) {
    console.warn('FIREBASE_SERVICE_ACCOUNT not set; skipping Firestore sync.');
    return null;
  }

  let serviceAccount;
  if (raw.startsWith('{')) {
    serviceAccount = JSON.parse(raw);
  } else if (fs.existsSync(raw)) {
    serviceAccount = JSON.parse(fs.readFileSync(raw, 'utf8'));
  } else {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is neither valid JSON nor an existing file path.');
  }

  const admin = require('firebase-admin');
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount)
    });
  }
  return { db: admin.firestore(), admin };
}

function buildCompactStories(stories = []) {
  return stories.map((s) => ({
    id: s.id,
    story_id: getItemStoryId(s) || String(s.id || ''),
    slotKey: s.slotKey || s.slot_key || '',
    script_hash: computeScriptHash(s),
    headline: s.headline,
    category: s.category || '',
    story_type: s.story_type || 'general_issue',
    who: s.who || '',
    where: s.where || '',
    what: s.what || ''
  }));
}

async function pushDraft(fb, session, statusOverride = '') {
  const { db, admin } = fb;
  const reviewPath = path.join(WORK_DIR, 'review_data.json');
  const storiesPath = path.join(WORK_DIR, 'stories.json');
  const reviewData = fs.existsSync(reviewPath) ? JSON.parse(fs.readFileSync(reviewPath, 'utf8')) : {};
  const storiesData = fs.existsSync(storiesPath) ? JSON.parse(fs.readFileSync(storiesPath, 'utf8')) : {};
  const stories = Array.isArray(reviewData.stories) ? reviewData.stories : [];
  const docStatus = statusOverride || 'pending_approval';
  const batchId = String(storiesData.batch_id || reviewData.batch_id || '');

  // Store lightweight review metadata in Free Spark Firestore (no Blaze Storage needed)
  const compactStories = buildCompactStories(stories);

  const istDate = resolveBatchDate(getArgValue('--date=', String(storiesData.istDate || reviewData.istDate || '')));
  const docId = getBulletinDocId(session, istDate);
  const docRef = db.collection('news_yatra_bulletins').doc(docId);
  const existingSnap = await docRef.get();
  const existing = existingSnap.exists ? (existingSnap.data() || {}) : {};
  const resetSlotState = docStatus !== 'audio_pending' || existing.istDate !== istDate;

  const payload = {
    session,
    istDate,
    batch_id: batchId,
    status: docStatus,
    reviewUrl: `https://kumaranuj758-lang.github.io/news-yatra-live/batches/${istDate}/review.html?batch_id=${encodeURIComponent(batchId)}&session=${encodeURIComponent(session)}`,
    ytTitle: reviewData.ytTitle || '',
    ytDescription: reviewData.ytDescription || '',
    ytTags: reviewData.ytTags || '',
    storyCount: stories.length,
    stories: compactStories,
    updatedAt: admin.firestore.FieldValue.serverTimestamp()
  };
  if (resetSlotState) {
    payload.slotApprovals = {};
    payload.shortApprovals = {};
    payload.uploadZipUrl = '';
    payload.colabNotifiedBatchId = '';
  }

  await docRef.set(payload, { merge: true });
  console.log(`Pushed ${session} draft metadata to Firestore (${stories.length} stories, istDate=${istDate}, status=${docStatus}, resetSlots=${resetSlotState}).`);
}

async function checkStatus(fb, session, explicitDate = '') {
  const { db } = fb;
  const docId = getBulletinDocId(session, explicitDate);
  let doc = await db.collection('news_yatra_bulletins').doc(docId).get();
  if (!doc.exists && !explicitDate) {
    // Fallback to legacy un-dated doc if present
    doc = await db.collection('news_yatra_bulletins').doc(session).get();
  }
  if (!doc.exists) {
    console.log('none');
    return;
  }
  const data = doc.data() || {};
  const targetDate = resolveBatchDate(explicitDate || data.istDate || '');
  if (data.istDate && data.istDate !== targetDate) {
    console.log('stale');
    return;
  }
  console.log(data.status || 'unknown');
}

async function listPendingDates(fb, session) {
  const { db } = fb;
  const snap = await db.collection('news_yatra_bulletins')
    .where('session', '==', session)
    .get();
  const pending = [];
  for (const d of snap.docs) {
    const data = d.data() || {};
    if (data.status === 'audio_pending' || data.status === 'needs_fix_rerun') {
      const dt = String(data.istDate || '').trim() || (String(d.id).match(/^(\d{4}-\d{2}-\d{2})_/)?.[1] || '');
      if (dt) pending.push({ docId: d.id, istDate: dt, status: data.status, batch_id: data.batch_id || '' });
    }
  }
  pending.sort((a, b) => a.istDate.localeCompare(b.istDate));
  console.log(JSON.stringify(pending));
}

async function pullFlagged(fb, session, explicitDate = '') {
  const { db } = fb;
  const docId = getBulletinDocId(session, explicitDate);
  let doc = await db.collection('news_yatra_bulletins').doc(docId).get();
  if (!doc.exists) doc = await db.collection('news_yatra_bulletins').doc(session).get();
  if (!doc.exists) return;
  const data = doc.data() || {};
  const list = Array.isArray(data.needsFixStories) ? data.needsFixStories : [];
  fs.writeFileSync(path.join(WORK_DIR, 'flagged_stories.json'), JSON.stringify({ session, istDate: data.istDate || explicitDate, stories: list }, null, 2), 'utf8');
  console.log(`Pulled ${list.length} flagged stories to flagged_stories.json.`);
}

async function pullApproved(fb, session, explicitDate = '') {
  const { db } = fb;
  const docId = getBulletinDocId(session, explicitDate);
  let doc = await db.collection('news_yatra_bulletins').doc(docId).get();
  if (!doc.exists) {
    doc = await db.collection('news_yatra_bulletins').doc(session).get();
  }
  if (!doc.exists) {
    console.log(`No Firestore document found for ${docId}; using local/artifact files.`);
    return;
  }
  const data = doc.data() || {};
  console.log(`Firestore ${docId} status:`, data.status || 'unknown');
  const merged = data.selectedFinal && Array.isArray(data.selectedFinal.stories) ? { ...data.selectedFinal } : { stories: [] };
  merged.batch_id = data.batch_id || merged.batch_id || '';
  merged.session = data.session || session;
  if (data.slotApprovals && typeof data.slotApprovals === 'object') {
    merged.slotApprovals = data.slotApprovals;
    const byId = new Map((merged.stories || []).map((s) => [getItemStoryId(s) || s.id, s]));
    for (const [sk, sa] of Object.entries(data.slotApprovals)) {
      if (sa && Array.isArray(sa.stories)) {
        for (const st of sa.stories) {
          byId.set(getItemStoryId(st) || st.id, { ...st, slotKey: sk });
        }
      }
    }
    merged.stories = Array.from(byId.values());
  }
  if (data.storyApprovals && typeof data.storyApprovals === 'object') {
    merged.storyApprovals = data.storyApprovals;
  }
  if (data.shortApprovals && typeof data.shortApprovals === 'object') {
    merged.shortApprovals = data.shortApprovals;
  }
  if (data.reviewFeedback && typeof data.reviewFeedback === 'object') {
    merged.reviewFeedback = data.reviewFeedback;
    const fbBySid = new Map(Object.values(data.reviewFeedback).map((v) => [String(v?.story_id || v?.id || ''), v]));
    merged.stories = (merged.stories || []).map((st) => {
      const sid = String(getItemStoryId(st) || st.id || '');
      const fb = fbBySid.get(sid);
      return {
        ...st,
        ...(fb?.feedback ? { feedback: fb.feedback, feedbackNote: fb.feedbackNote || st.feedbackNote || '', needs_fix: fb.status === 'needs_fix' } : {}),
        ...(fb?.sourceUrl ? { sourceUrl: fb.sourceUrl, canonicalUrl: fb.canonicalUrl || fb.sourceUrl } : {})
      };
    });
  }
  const activeBatchId = String(merged.batch_id || '').trim();
  if (activeBatchId) {
    try {
      const pSnap = await db.collection('news_yatra_photos').where('batch_id', '==', activeBatchId).get();
      if (!pSnap.empty) {
        const photoDir = path.join(WORK_DIR, 'images', 'manual', activeBatchId);
        fs.mkdirSync(photoDir, { recursive: true });
        merged.storyPhotos = merged.storyPhotos || {};
        const bySid = new Map((merged.stories || []).map((s) => [getItemStoryId(s) || String(s.id || ''), s]));
        for (const pDoc of pSnap.docs) {
          const pd = pDoc.data() || {};
          const sid = String(pd.story_id || '').trim();
          if (!sid) continue;
          const resolvedMedia = [];
          if (Array.isArray(pd.mediaItems) && pd.mediaItems.length) {
            for (let mi = 0; mi < pd.mediaItems.length; mi++) {
              const item = pd.mediaItems[mi];
              const src = String(item?.src || '').trim();
              if (!src) continue;
              const m = src.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
              if (m) {
                const ext = m[1].toLowerCase() === 'webp' ? 'webp' : 'jpg';
                const outImg = path.join(photoDir, `${sid}_${mi}.${ext}`);
                fs.writeFileSync(outImg, Buffer.from(m[2], 'base64'));
                const relImg = path.relative(WORK_DIR, outImg).replace(/\\/g, '/');
                resolvedMedia.push({ type: 'image', src: relImg, source: item.source || 'upload' });
              } else {
                resolvedMedia.push({ type: item.type || 'image', src, source: item.source || 'url' });
              }
            }
          } else {
            const dataUrl = String(pd.dataUrl || '').trim();
            const m = dataUrl.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
            if (m) {
              const outImg = path.join(photoDir, `${sid}.jpg`);
              fs.writeFileSync(outImg, Buffer.from(m[1], 'base64'));
              const relImg = path.relative(WORK_DIR, outImg).replace(/\\/g, '/');
              resolvedMedia.push({ type: 'image', src: relImg, source: 'upload' });
            }
          }
          if (!resolvedMedia.length) continue;
          const imgList = resolvedMedia.filter((x) => x.type === 'image').map((x) => x.src);
          merged.storyPhotos[sid] = imgList;
          if (bySid.has(sid)) {
            bySid.get(sid).mediaItems = resolvedMedia;
            bySid.get(sid).imageUrl = imgList[0] || '';
            bySid.get(sid).images = imgList;
          }
        }
        merged.stories = Array.from(bySid.values());
        console.log(`Pulled ${Object.keys(merged.storyPhotos).length} manual photo(s) from Firestore for batch_id=${activeBatchId}.`);
      }
    } catch (pErr) {
      console.warn('Manual photo pull skipped:', pErr.message);
    }
  }
  if ((merged.stories && merged.stories.length) || merged.slotApprovals || merged.shortApprovals || merged.storyApprovals || merged.storyPhotos) {
    fs.writeFileSync(path.join(WORK_DIR, 'selected_final.json'), JSON.stringify(merged, null, 2), 'utf8');
    fs.writeFileSync(path.join(WORK_DIR, 'approvals.json'), JSON.stringify({
      batch_id: merged.batch_id,
      session: merged.session,
      slotApprovals: merged.slotApprovals || {},
      storyApprovals: merged.storyApprovals || {},
      shortApprovals: merged.shortApprovals || {}
    }, null, 2), 'utf8');
    console.log(`Wrote selected_final.json & approvals.json from Firestore (batch_id=${merged.batch_id}, ${(merged.stories || []).length} stories, slotApprovals=${Object.keys(merged.slotApprovals || {}).length}, shortApprovals=${Object.keys(merged.shortApprovals || {}).length}).`);
  }
}

async function checkColabNotified(fb, session, batchId, explicitDate = '') {
  const { db } = fb;
  const docId = getBulletinDocId(session, explicitDate);
  const doc = await db.collection('news_yatra_bulletins').doc(docId).get();
  const data = doc.exists ? (doc.data() || {}) : {};
  const already = Boolean(batchId && data.colabNotifiedBatchId === batchId);
  console.log(already ? 'true' : 'false');
}

async function markColabNotified(fb, session, batchId, explicitDate = '') {
  const { db } = fb;
  if (!batchId) return;
  const docId = getBulletinDocId(session, explicitDate);
  await db.collection('news_yatra_bulletins').doc(docId).set({ colabNotifiedBatchId: batchId }, { merge: true });
  console.log(`Marked colabNotifiedBatchId=${batchId} for ${docId}.`);
}

async function findApprovedUntriggered(fb, session, explicitDate = '') {
  const { db } = fb;
  const pref = getTestBranchPrefix();
  const checkAll = !session || session === 'all';
  const snap = checkAll
    ? await db.collection('news_yatra_bulletins').get()
    : await db.collection('news_yatra_bulletins').where('session', '==', session).get();
  const candidates = [];
  for (const d of snap.docs) {
    if (pref && !d.id.startsWith(pref)) continue;
    if (!pref && d.id.startsWith('test_')) continue;
    const data = d.data() || {};
    const docSession = String(data.session || '').trim();
    if (checkAll && !VALID_SESSIONS.has(docSession)) continue;
    if (explicitDate && data.istDate !== explicitDate) continue;
    const bid = String(data.batch_id || '').trim();
    if (!bid) continue;
    const trigSlots = (data.renderTriggeredSlots && typeof data.renderTriggeredSlots === 'object') ? data.renderTriggeredSlots : {};
    const slotApprovals = (data.slotApprovals && typeof data.slotApprovals === 'object') ? data.slotApprovals : {};
    const slotEntries = Object.entries(slotApprovals).filter(([, sa]) => sa && sa.status === 'approved');
    if (slotEntries.length > 0) {
      for (const [sk] of slotEntries) {
        if (trigSlots[sk] === bid) continue;
        candidates.push({
          found: true,
          docId: d.id,
          batch_id: bid,
          session: docSession || session,
          istDate: String(data.istDate || ''),
          slotKey: sk
        });
      }
    } else if ((data.status === 'approved' || data.status === 'ready_for_render') && data.renderTriggeredBatchId !== bid) {
      candidates.push({
        found: true,
        docId: d.id,
        batch_id: bid,
        session: docSession || session,
        istDate: String(data.istDate || ''),
        slotKey: 'all_approved'
      });
    }
  }
  candidates.sort((a, b) => a.istDate.localeCompare(b.istDate));
  if (!candidates.length) {
    console.log(JSON.stringify({ found: false, batches: [] }));
  } else {
    console.log(JSON.stringify({ ...candidates[candidates.length - 1], batches: candidates }));
  }
}

async function markRenderTriggered(fb, session, batchId, explicitDate = '', slotKey = '') {
  const { db, admin } = fb;
  if (!batchId) throw new Error('--batch-id is required for --mark-render-triggered');
  const docId = getBulletinDocId(session, explicitDate);
  const payload = {
    renderTriggeredAt: admin.firestore.FieldValue.serverTimestamp()
  };
  if (slotKey && slotKey !== 'all_approved') {
    payload.renderTriggeredSlots = { [slotKey]: batchId };
  } else {
    payload.status = 'render_triggered';
    payload.renderTriggeredBatchId = batchId;
  }
  await db.collection('news_yatra_bulletins').doc(docId).set(payload, { merge: true });
  console.log(`Marked render_triggered for ${docId} (batch_id=${batchId}, slotKey=${slotKey || 'all'}).`);
}

async function setSlotStatus(fb, session, slotKey, slotStatus, explicitDate = '') {
  const { db, admin } = fb;
  if (!slotKey || !slotStatus) throw new Error('--slot-key and --slot-status required');
  const docId = getBulletinDocId(session, explicitDate);
  await db.collection('news_yatra_bulletins').doc(docId).set(
    {
      slotApprovals: {
        [slotKey]: {
          status: slotStatus,
          updatedAt: admin.firestore.FieldValue.serverTimestamp()
        }
      }
    },
    { merge: true }
  );
  console.log(`Updated Firestore ${docId}.slotApprovals.${slotKey}.status=${slotStatus}`);
}

async function pushApproved(fb, session, finalDataArg, explicitDate = '') {
  const { db, admin } = fb;
  const finalPath = path.join(WORK_DIR, 'selected_final.json');
  const finalData = finalDataArg || (fs.existsSync(finalPath) ? JSON.parse(fs.readFileSync(finalPath, 'utf8')) : null);
  if (!finalData || !Array.isArray(finalData.stories)) {
    throw new Error('selected_final.json missing or invalid');
  }
  const docId = getBulletinDocId(session, explicitDate);
  await db.collection('news_yatra_bulletins').doc(docId).set(
    {
      session,
      istDate: resolveBatchDate(explicitDate),
      status: 'approved',
      selectedFinal: finalData,
      approvedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(`Pushed ${docId} approved selections to Firestore (${finalData.stories.length} stories, status=approved).`);
}

async function pushFlagged(fb, session, flaggedPayload, explicitDate = '') {
  const { db, admin } = fb;
  const stories = Array.isArray(flaggedPayload?.stories) ? flaggedPayload.stories : [];
  const docId = getBulletinDocId(session, explicitDate);
  await db.collection('news_yatra_bulletins').doc(docId).set(
    {
      session,
      status: 'needs_fix_rerun',
      needsFixStories: stories,
      needsFixCount: stories.length,
      needsFixUpdatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(`Pushed ${stories.length} flagged stories for ${session} to Firestore (status=needs_fix_rerun).`);
}

async function pushRendered(fb, session, uploadZipUrl = '', explicitDate = '') {
  const { db, admin } = fb;
  const docId = getBulletinDocId(session, explicitDate);
  const payload = {
    status: 'rendered',
    liveAsset: `live_${session}.mp4`,
    uploadAsset: `upload_${session}.mp4`,
    releaseTag: `batch-${resolveBatchDate(explicitDate)}`,
    renderedAt: admin.firestore.FieldValue.serverTimestamp()
  };
  if (uploadZipUrl) payload.uploadZipUrl = uploadZipUrl;
  await db.collection('news_yatra_bulletins').doc(docId).set(payload, { merge: true });
  console.log(`Updated Firestore ${docId} status=rendered${uploadZipUrl ? ` (uploadZipUrl=${uploadZipUrl})` : ''}.`);
}

async function pushLiveQueue(fb, queueJsonPath) {
  const { db, admin } = fb;
  const ref = String(process.env.GITHUB_REF_NAME || '').trim();
  if (ref && ref !== 'main' && process.env.ALLOW_TEST_LIVE_QUEUE !== 'true') {
    console.log(`Skipping live_queue write on test branch (${ref}) so production VPS stream stays isolated.`);
    return;
  }
  const slots = JSON.parse(fs.readFileSync(queueJsonPath, 'utf8'));
  if (!Array.isArray(slots) || !slots.length) {
    console.log('No slots to push to live_queue.');
    return;
  }
  for (const slot of slots) {
    await db.collection('live_queue').doc(slot.id).set(
      {
        ...slot,
        status: 'ready',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    console.log(`Queued live_queue/${slot.id} (release=${slot.releaseTag}, asset=${slot.assetName})`);
  }
}

function getIstNowParts(now = new Date()) {
  const istDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now);
  const istHour = Number(new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    hour12: false
  }).format(now)) % 24;
  return { istDate, istHour };
}

function getSlotDateStr(slot) {
  if (slot && slot.istDate && /^\d{4}-\d{2}-\d{2}$/.test(String(slot.istDate))) {
    return String(slot.istDate);
  }
  const m = String(slot?.id || '').match(/^(\d{4}-\d{2}-\d{2})_/);
  return m ? m[1] : '';
}

function selectSlotForIST(docs, now = new Date()) {
  const { istDate, istHour } = getIstNowParts(now);
  if (istHour >= 0 && istHour < 5) {
    return { empty: true, reason: 'overnight_recap', istHour, istDate };
  }
  const ready = (docs || []).filter((d) => !d.status || d.status === 'ready');
  // Match ONLY today's IST date and current IST hour window (never future date or future hour)
  const matching = ready
    .filter((d) => {
      const dDate = getSlotDateStr(d);
      if (dDate !== istDate) return false;
      const sHr = Number(d.startHr ?? 6);
      const eHr = Number(d.endHr ?? (d.slotKey === 'slot00_morning_special' ? sHr + 1 : sHr + 3));
      return istHour >= sHr && istHour < eHr;
    })
    .sort((a, b) => Number(a.startHr ?? 0) - Number(b.startHr ?? 0));

  if (!matching.length) {
    return { empty: true, reason: 'no_matching_slot', istDate, istHour };
  }
  const chosen = matching[0];
  const sHr = Number(chosen.startHr ?? 6);
  const eHr = Number(chosen.endHr ?? (chosen.slotKey === 'slot00_morning_special' ? sHr + 1 : sHr + 3));
  const istParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).formatToParts(now);
  const istMin = Number(istParts.find((p) => p.type === 'minute')?.value || 0);
  const istSec = Number(istParts.find((p) => p.type === 'second')?.value || 0);
  const remainingHrs = eHr > istHour ? (eHr - istHour) : ((eHr + 24) - istHour);
  const durationSec = Math.max(60, remainingHrs * 3600 - istMin * 60 - istSec);
  return {
    empty: false,
    id: chosen.id,
    releaseTag: chosen.releaseTag,
    assetName: chosen.assetName,
    windowLabel: chosen.windowLabel || '',
    istDate,
    startHr: sHr,
    endHr: eHr,
    durationSec
  };
}

async function claimNextSlot(fb) {
  const { db, admin } = fb;
  const { istDate, istHour } = getIstNowParts();
  if (istHour >= 0 && istHour < 5) {
    console.log(JSON.stringify({ empty: true, reason: 'overnight_recap', istHour, istDate }));
    return;
  }
  const STALE_MS = 3.5 * 3600 * 1000;
  const liveSnap = await db.collection('live_queue').where('status', '==', 'live').get();
  const activeLive = [];
  for (const d of liveSnap.docs) {
    const data = d.data() || {};
    const startedMs = data.startedAt && typeof data.startedAt.toMillis === 'function' ? data.startedAt.toMillis() : 0;
    if (startedMs > 0 && Date.now() - startedMs > STALE_MS) {
      await db.collection('live_queue').doc(d.id).set(
        {
          status: 'done',
          expiredReason: 'stale_lock',
          finishedAt: admin.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
      console.error(`Auto-expired stale live_queue/${d.id} (>3.5h).`);
    } else {
      activeLive.push(d.id);
    }
  }
  if (activeLive.length > 0) {
    console.log(JSON.stringify({ empty: true, reason: 'already_live', activeId: activeLive[0] }));
    return;
  }
  const snap = await db.collection('live_queue').where('status', '==', 'ready').get();
  if (snap.empty) {
    console.log(JSON.stringify({ empty: true, reason: 'no_ready_slots', istDate, istHour }));
    return;
  }
  const docs = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
  const selection = selectSlotForIST(docs);
  if (selection.empty) {
    console.log(JSON.stringify(selection));
    return;
  }
  await db.collection('live_queue').doc(selection.id).set(
    {
      status: 'live',
      startedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(JSON.stringify(selection));
}

async function completeSlot(fb, slotId, assetDeleted = false) {
  const { db, admin } = fb;
  if (!slotId) return;
  await db.collection('live_queue').doc(slotId).set(
    {
      status: 'done',
      assetDeleted: Boolean(assetDeleted),
      finishedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(`Marked live_queue/${slotId} status=done (assetDeleted=${Boolean(assetDeleted)}).`);
}

async function revertSlot(fb, slotId) {
  const { db, admin } = fb;
  if (!slotId) return;
  const ref = db.collection('live_queue').doc(slotId);
  const snap = await ref.get();
  if (!snap.exists) return;
  const data = snap.data() || {};
  if (data.status === 'live') {
    await ref.set(
      {
        status: 'ready',
        revertedAt: admin.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    console.log(`Reverted live_queue/${slotId} status=live -> ready.`);
  } else {
    console.log(`Slot live_queue/${slotId} status=${data.status}; not reverting.`);
  }
}

async function main() {
  const sessionRaw = getArgValue('--session=', '').toLowerCase();
  const session = VALID_SESSIONS.has(sessionRaw) ? sessionRaw : 'daily';

  const fb = initFirebase();
  if (!fb) return;

  const explicitDate = getArgValue('--date=', '');
  const statusOverride = getArgValue('--status=', '');
  if (process.argv.includes('--push-draft')) {
    await pushDraft(fb, session, statusOverride);
  } else if (process.argv.includes('--check-status')) {
    await checkStatus(fb, session, explicitDate);
  } else if (process.argv.includes('--list-pending-dates')) {
    await listPendingDates(fb, session);
  } else if (process.argv.includes('--push-approved')) {
    await pushApproved(fb, session, null, explicitDate);
  } else if (process.argv.includes('--push-flagged')) {
    const flaggedPath = path.join(WORK_DIR, 'flagged_stories.json');
    const payload = fs.existsSync(flaggedPath) ? JSON.parse(fs.readFileSync(flaggedPath, 'utf8')) : { stories: [] };
    await pushFlagged(fb, session, payload, explicitDate);
  } else if (process.argv.includes('--pull-flagged')) {
    await pullFlagged(fb, session, explicitDate);
  } else if (process.argv.includes('--pull-approved')) {
    await pullApproved(fb, session, explicitDate);
  } else if (process.argv.includes('--push-rendered')) {
    const uploadZipUrl = getArgValue('--upload-zip-url=', '');
    await pushRendered(fb, session, uploadZipUrl, explicitDate);
  } else if (process.argv.includes('--push-live-queue')) {
    const qPath = getArgValue('--queue-json=', path.join(WORK_DIR, 'live_queue.json'));
    await pushLiveQueue(fb, qPath);
  } else if (process.argv.includes('--claim-next-slot')) {
    await claimNextSlot(fb);
  } else if (process.argv.includes('--complete-slot')) {
    const slotId = getArgValue('--slot-id=', '');
    const assetDeleted = process.argv.includes('--asset-deleted');
    await completeSlot(fb, slotId, assetDeleted);
  } else if (process.argv.includes('--revert-slot')) {
    const slotId = getArgValue('--slot-id=', '');
    await revertSlot(fb, slotId);
  } else if (process.argv.includes('--set-slot-status')) {
    const slotKey = getArgValue('--slot-key=', '');
    const slotStatus = getArgValue('--slot-status=', '');
    await setSlotStatus(fb, session, slotKey, slotStatus, explicitDate);
  } else if (process.argv.includes('--check-colab-notified')) {
    await checkColabNotified(fb, session, getArgValue('--batch-id=', ''), explicitDate);
  } else if (process.argv.includes('--mark-colab-notified')) {
    await markColabNotified(fb, session, getArgValue('--batch-id=', ''), explicitDate);
  } else if (process.argv.includes('--find-approved-untriggered')) {
    await findApprovedUntriggered(fb, session, explicitDate);
  } else if (process.argv.includes('--mark-render-triggered')) {
    await markRenderTriggered(fb, session, getArgValue('--batch-id=', ''), explicitDate, getArgValue('--slot-key=', ''));
  } else {
    throw new Error('Specify --push-draft, --push-approved, --pull-approved, --push-rendered, --push-live-queue, --claim-next-slot, or --complete-slot');
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error('FIREBASE SYNC ERROR:', err.message || err);
    process.exit(1);
  });
}

module.exports = {
  getSessionFromIST,
  getIstNowParts,
  getSlotDateStr,
  resolveBatchDate,
  getBulletinDocId,
  buildCompactStories,
  selectSlotForIST,
  initFirebase,
  pushDraft,
  pushApproved,
  pushFlagged,
  pullApproved,
  pushRendered
};
