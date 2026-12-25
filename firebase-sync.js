const fs = require('fs');
const path = require('path');

const WORK_DIR = __dirname;
const VALID_SESSIONS = new Set(['morning', 'afternoon', 'evening']);

function getArgValue(prefix, fallback = '') {
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

function initFirebase() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) {
    console.warn('FIREBASE_SERVICE_ACCOUNT not set; skipping Firebase sync.');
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
  const bucketName = (process.env.FIREBASE_STORAGE_BUCKET || `${serviceAccount.project_id}.appspot.com`).trim();
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      storageBucket: bucketName
    });
  }
  return { db: admin.firestore(), bucket: admin.storage().bucket(), admin };
}

async function pushDraft(fb, session) {
  const { db, bucket, admin } = fb;
  const reviewPath = path.join(WORK_DIR, 'review_data.json');
  const storiesPath = path.join(WORK_DIR, 'stories.json');
  const candDir = path.join(WORK_DIR, 'images', 'review_candidates');

  let uploadedImages = 0;
  if (fs.existsSync(candDir)) {
    for (const name of fs.readdirSync(candDir)) {
      const full = path.join(candDir, name);
      if (!fs.statSync(full).isFile()) continue;
      await bucket.upload(full, { destination: `drafts/${session}/images/${name}` });
      uploadedImages++;
    }
  }

  if (fs.existsSync(reviewPath)) {
    await bucket.upload(reviewPath, { destination: `drafts/${session}/review_data.json` });
  }
  if (fs.existsSync(storiesPath)) {
    await bucket.upload(storiesPath, { destination: `drafts/${session}/stories.json` });
  }

  const reviewData = fs.existsSync(reviewPath) ? JSON.parse(fs.readFileSync(reviewPath, 'utf8')) : {};
  await db.collection('news_yatra_bulletins').doc(session).set(
    {
      session,
      status: 'pending_approval',
      storyCount: Array.isArray(reviewData.stories) ? reviewData.stories.length : 0,
      uploadedImages,
      updatedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
  console.log(`Pushed ${session} draft to Firebase (${uploadedImages} candidate images, status=pending_approval).`);
}

async function pullApproved(fb, session) {
  const { db, bucket } = fb;
  const doc = await db.collection('news_yatra_bulletins').doc(session).get();
  if (doc.exists) {
    console.log(`Firestore ${session} status:`, doc.data().status || 'unknown');
  }

  const finalFile = bucket.file(`approved/${session}/selected_final.json`);
  const [hasFinal] = await finalFile.exists();
  if (hasFinal) {
    await finalFile.download({ destination: path.join(WORK_DIR, 'selected_final.json') });
    console.log('Downloaded selected_final.json from Firebase Storage.');
  }

  const audioDir = path.join(WORK_DIR, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });
  const [audioFiles] = await bucket.getFiles({ prefix: `audio/${session}/` });
  let count = 0;
  for (const f of audioFiles) {
    const base = path.basename(f.name);
    if (!/^story-\d+\.mp3$/i.test(base)) continue;
    await f.download({ destination: path.join(audioDir, base) });
    count++;
  }
  console.log(`Downloaded ${count} pre-generated audio files from Firebase Storage (audio/${session}/).`);
}

async function pushRendered(fb, session) {
  const { db, bucket, admin } = fb;
  const files = [`live_${session}.mp4`, `upload_${session}.mp4`];
  for (const name of files) {
    const full = path.join(WORK_DIR, name);
    if (fs.existsSync(full)) {
      await bucket.upload(full, { destination: `rendered/${session}/${name}` });
      console.log(`Uploaded rendered/${session}/${name} to Firebase Storage.`);
    }
  }
  await db.collection('news_yatra_bulletins').doc(session).set(
    {
      status: 'rendered',
      renderedAt: admin.firestore.FieldValue.serverTimestamp()
    },
    { merge: true }
  );
}

async function pullLive(fb, session) {
  const { bucket } = fb;
  const name = `live_${session}.mp4`;
  const remote = bucket.file(`rendered/${session}/${name}`);
  const [exists] = await remote.exists();
  if (!exists) {
    console.warn(`rendered/${session}/${name} not found in Firebase Storage.`);
    return;
  }
  await remote.download({ destination: path.join(WORK_DIR, name) });
  console.log(`Downloaded ${name} from Firebase Storage.`);
}

async function main() {
  const sessionRaw = getArgValue('--session=', 'morning').toLowerCase();
  const session = VALID_SESSIONS.has(sessionRaw) ? sessionRaw : 'morning';

  const fb = initFirebase();
  if (!fb) return;

  if (process.argv.includes('--push-draft')) {
    await pushDraft(fb, session);
  } else if (process.argv.includes('--pull-approved')) {
    await pullApproved(fb, session);
  } else if (process.argv.includes('--push-rendered')) {
    await pushRendered(fb, session);
  } else if (process.argv.includes('--pull-live')) {
    await pullLive(fb, session);
  } else {
    throw new Error('Specify --push-draft, --pull-approved, --push-rendered, or --pull-live');
  }
}

main().catch((err) => {
  console.error('FIREBASE SYNC ERROR:', err.message || err);
  process.exit(1);
});
