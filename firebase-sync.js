const fs = require('fs');
const path = require('path');

const WORK_DIR = __dirname;
const VALID_SESSIONS = new Set(['morning', 'afternoon', 'evening']);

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

async function pushDraft(fb, session, statusOverride = '') {
  const { db, admin } = fb;
  const reviewPath = path.join(WORK_DIR, 'review_data.json');
  const reviewData = fs.existsSync(reviewPath) ? JSON.parse(fs.readFileSync(reviewPath, 'utf8')) : {};
  const stories = Array.isArray(reviewData.stories) ? reviewData.stories : [];
  const docStatus = statusOverride || 'pending_approval';

  // Store lightweight review metadata in Free Spark Firestore (no Blaze Storage needed)
  const compactStories = stories.map((s) => ({
    id: s.id,
    headline: s.headline,
    category: s.category || '',
    story_type: s.story_type || 'general_issue',
    who: s.who || '',
    where: s.where || '',
    what: s.what || ''
  }));

  await db.collection('news_yatra_bulletins').doc(session).set(
    {
      session,
      status: docStatus,
      reviewUrl: 'https://kumaranuj758-lang.github.io/news-yatra-live/review.html?pin=2468',
      ytTitle: reviewData.ytTitle || '',
      ytDescription: reviewData.ytDescription || '',
      ytTags: reviewData.ytTags || '',
      storyCount: stories.length,
      stories: compactStories,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(`Pushed ${session} draft metadata to Firestore (${stories.length} stories, status=${docStatus}).`);
}

async function checkStatus(fb, session) {
  const { db } = fb;
  const doc = await db.collection('news_yatra_bulletins').doc(session).get();
  const status = doc.exists ? ((doc.data() || {}).status || 'unknown') : 'none';
  console.log(status);
}

async function pullApproved(fb, session) {
  const { db } = fb;
  const doc = await db.collection('news_yatra_bulletins').doc(session).get();
  if (!doc.exists) {
    console.log(`No Firestore document found for ${session}; using local/artifact files.`);
    return;
  }
  const data = doc.data() || {};
  console.log(`Firestore ${session} status:`, data.status || 'unknown');
  if (data.selectedFinal && Array.isArray(data.selectedFinal.stories)) {
    fs.writeFileSync(path.join(WORK_DIR, 'selected_final.json'), JSON.stringify(data.selectedFinal, null, 2), 'utf8');
    console.log('Wrote selected_final.json from Firestore.');
  }
}

async function pushApproved(fb, session, finalDataArg) {
  const { db, admin } = fb;
  const finalPath = path.join(WORK_DIR, 'selected_final.json');
  const finalData = finalDataArg || (fs.existsSync(finalPath) ? JSON.parse(fs.readFileSync(finalPath, 'utf8')) : null);
  if (!finalData || !Array.isArray(finalData.stories)) {
    throw new Error('selected_final.json missing or invalid');
  }
  await db.collection('news_yatra_bulletins').doc(session).set(
    {
      session,
      status: 'approved',
      selectedFinal: finalData,
      approvedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(`Pushed ${session} approved selections to Firestore (${finalData.stories.length} stories, status=approved).`);
}

async function pushFlagged(fb, session, flaggedPayload) {
  const { db, admin } = fb;
  const stories = Array.isArray(flaggedPayload?.stories) ? flaggedPayload.stories : [];
  await db.collection('news_yatra_bulletins').doc(session).set(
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

async function pushRendered(fb, session) {
  const { db, admin } = fb;
  await db.collection('news_yatra_bulletins').doc(session).set(
    {
      status: 'rendered',
      liveAsset: `live_${session}.mp4`,
      uploadAsset: `upload_${session}.mp4`,
      releaseTag: 'live-latest',
      renderedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(`Updated Firestore ${session} status=rendered (releaseTag=live-latest).`);
}

async function main() {
  const sessionRaw = getArgValue('--session=', '').toLowerCase();
  const session = VALID_SESSIONS.has(sessionRaw) ? sessionRaw : getSessionFromIST();

  const fb = initFirebase();
  if (!fb) return;

  const statusOverride = getArgValue('--status=', '');
  if (process.argv.includes('--push-draft')) {
    await pushDraft(fb, session, statusOverride);
  } else if (process.argv.includes('--check-status')) {
    await checkStatus(fb, session);
  } else if (process.argv.includes('--push-approved')) {
    await pushApproved(fb, session);
  } else if (process.argv.includes('--push-flagged')) {
    const flaggedPath = path.join(WORK_DIR, 'flagged_stories.json');
    const payload = fs.existsSync(flaggedPath) ? JSON.parse(fs.readFileSync(flaggedPath, 'utf8')) : { stories: [] };
    await pushFlagged(fb, session, payload);
  } else if (process.argv.includes('--pull-approved')) {
    await pullApproved(fb, session);
  } else if (process.argv.includes('--push-rendered')) {
    await pushRendered(fb, session);
  } else {
    throw new Error('Specify --push-draft, --push-approved, --pull-approved, or --push-rendered');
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
  initFirebase,
  pushDraft,
  pushApproved,
  pushFlagged,
  pullApproved,
  pushRendered
};
