const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveRunContext } = require('./ist-helper');
const { getItemStoryId, computeFileHash, buildManifest } = require('./batch-manifest');
const { notifyTelegram } = require('./telegram-helper');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
}

const { initFirebase, getBulletinDocId } = require('./firebase-sync');

async function getKaggleState(session, istDate = '') {
  try {
    const fb = initFirebase();
    if (!fb || !session) return null;
    const docId = getBulletinDocId(session, istDate);
    const doc = await fb.db.collection('news_yatra_bulletins').doc(docId).get();
    return doc.exists ? (doc.data()?.kaggleState || null) : null;
  } catch {
    return null;
  }
}

async function saveKaggleState(session, stateObj, istDate = '') {
  try {
    const fb = initFirebase();
    if (!fb || !session) return;
    const docId = getBulletinDocId(session, istDate);
    await fb.db.collection('news_yatra_bulletins').doc(docId).set(
      { kaggleState: stateObj, updatedAt: fb.admin.firestore.FieldValue.serverTimestamp() },
      { merge: true }
    );
  } catch (e) {
    console.warn('Could not save kaggleState to Firestore:', e.message);
  }
}

async function runKaggleXtts(workDir, storiesPath, audioDir, session, isRetry = false) {
  const kUser = (process.env.KAGGLE_USERNAME || '').trim();
  const kKey = (process.env.KAGGLE_KEY || '').trim();
  if (!kUser || !kKey) return false;

  const kernelSlug = `${kUser}/news-yatra-f5-tts`;
  const rawStoriesInit = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
  const batchIstDate = String(rawStoriesInit.istDate || '').trim();
  const prevState = await getKaggleState(session, batchIstDate);
  let expectedBatchId = String(rawStoriesInit.batch_id || '').trim();
  if (!expectedBatchId) {
    throw new Error('runKaggleXtts: batch_id is missing in stories.json (strict ID mode)');
  }
  const prevRetryCount = prevState?.batch_id === expectedBatchId ? Number(prevState?.retryCount || 0) : 0;
  let needPush = !isRetry;
  let completed = false;

  if (isRetry) {
    try {
      const existingStatus = execFileSync('kaggle', ['kernels', 'status', kernelSlug], { encoding: 'utf8' }).trim();
      console.log(`Existing Kaggle kernel (${kernelSlug}) status:`, existingStatus);
      if (/complete/i.test(existingStatus)) {
        completed = true;
        needPush = false;
      } else if (/running/i.test(existingStatus)) {
        console.warn(`⏳ Existing Kaggle kernel (${kernelSlug}) is still RUNNING; keeping lock and queue position.`);
        return 'kaggle_running';
      } else if (/queued/i.test(existingStatus)) {
        console.warn(`⏳ Existing Kaggle kernel (${kernelSlug}) is still QUEUED; keeping queue position without re-pushing.`);
        return 'timed_out';
      } else if (/error|cancel/i.test(existingStatus)) {
        if (prevRetryCount >= 1) {
          console.warn(`⚠️ Kaggle kernel already retried ${prevRetryCount} time(s) for batch ${expectedBatchId}; not re-pushing.`);
          return 'failed';
        }
        console.warn(`Existing Kaggle kernel failed (${existingStatus}); re-pushing once for batch ${expectedBatchId}...`);
        needPush = true;
      }
    } catch (e) {
      console.warn('Could not check existing Kaggle kernel status:', e.message);
    }
  }

  const kaggleSrc = path.join(workDir, 'kaggle-xtts');
  const tmpKaggle = path.join(workDir, '.tmp-kaggle-xtts');

  if (needPush) {
    fs.rmSync(tmpKaggle, { recursive: true, force: true });
    fs.mkdirSync(tmpKaggle, { recursive: true });

    const rawStories = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
    const forceRegenFiles = [];
    if (process.argv.includes('--only-rejected')) {
      const flaggedPath = path.join(workDir, 'flagged_stories.json');
      if (fs.existsSync(flaggedPath)) {
        const fJson = JSON.parse(fs.readFileSync(flaggedPath, 'utf8'));
        for (const it of fJson.stories || []) {
          const rsid = getItemStoryId(it);
          if (rsid) forceRegenFiles.push(`${rsid}.mp3`);
        }
      }
    }
    const compactPayload = {
      batch_id: expectedBatchId,
      istDate: rawStories.istDate || '',
      session: rawStories.session || session,
      manifest: rawStories.manifest || null,
      forceRegenFiles,
      stories: (rawStories.stories || []).map((s) => ({
        id: s.id,
        story_id: getItemStoryId(s),
        headline: s.headline || '',
        anchorScript: s.anchorScript || '',
        emotion: s.emotion || 'normal'
      })),
      shorts: (rawStories.shorts || []).map((sh) => ({
        id: sh.id,
        story_id: getItemStoryId(sh),
        headline: sh.headline || '',
        anchorScript: sh.script || sh.anchorScript || '',
        emotion: sh.emotion || 'normal',
        outName: `${sh.id}.mp3`
      }))
    };
    const storiesB64 = Buffer.from(JSON.stringify(compactPayload), 'utf8').toString('base64');
    const coreB64 = fs.readFileSync(path.join(workDir, 'indicf5_core.py')).toString('base64');
    const f5Src = fs.readFileSync(path.join(kaggleSrc, 'generate_f5.py'), 'utf8');
    let f5Injected = f5Src.includes('EMBEDDED_STORIES_B64 = ""')
      ? f5Src.replace('EMBEDDED_STORIES_B64 = ""', `EMBEDDED_STORIES_B64 = "${storiesB64}"`)
      : `EMBEDDED_STORIES_B64 = "${storiesB64}"\n${f5Src}`;
    if (f5Injected.includes('EMBEDDED_INDICF5_CORE_B64 = ""')) {
      f5Injected = f5Injected.replace('EMBEDDED_INDICF5_CORE_B64 = ""', `EMBEDDED_INDICF5_CORE_B64 = "${coreB64}"`);
    }
    if (f5Injected.includes('EMBEDDED_BATCH_ID = ""')) {
      f5Injected = f5Injected.replace('EMBEDDED_BATCH_ID = ""', `EMBEDDED_BATCH_ID = "${expectedBatchId}"`);
    }
    fs.writeFileSync(path.join(tmpKaggle, 'generate_f5.py'), f5Injected, 'utf8');

    const metaRaw = fs.readFileSync(path.join(kaggleSrc, 'kernel-metadata.json'), 'utf8')
      .replace(/<KAGGLE_USERNAME>/g, kUser);
    fs.writeFileSync(path.join(tmpKaggle, 'kernel-metadata.json'), metaRaw, 'utf8');

    console.log(`Triggering Kaggle GPU IndicF5 kernel (${kernelSlug}, batch_id=${expectedBatchId})...`);
    execFileSync('kaggle', ['kernels', 'push', '-p', tmpKaggle], { stdio: 'inherit' });
    await saveKaggleState(session, {
      kernel_ref: kernelSlug,
      batch_id: expectedBatchId,
      pushed_at: new Date().toISOString(),
      retryCount: isRetry ? prevRetryCount + 1 : 0,
      pending: true
    }, batchIstDate);

    const pollMinArg = process.argv.find((a) => a.startsWith('--poll-minutes='));
    const pollMinutes = Math.max(1, Number(pollMinArg ? pollMinArg.split('=')[1] : 90) || 90);
    const pollIntArg = process.argv.find((a) => a.startsWith('--poll-interval='));
    const pollIntervalMs = Math.max(10, Number(pollIntArg ? pollIntArg.split('=')[1] : 120) || 120) * 1000;
    const allowFallback = process.argv.includes('--allow-fallback');
    const pollStartMs = Date.now();
    let lastHeartbeatAt = pollStartMs;
    const deadline = pollStartMs + pollMinutes * 60 * 1000;
    console.log(`Polling Kaggle kernel (${kernelSlug}) for up to ${pollMinutes} minutes (every ${Math.round(pollIntervalMs / 1000)}s)...`);
    let lastStatusOut = '';
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const statusOut = execFileSync('kaggle', ['kernels', 'status', kernelSlug], { encoding: 'utf8' }).trim();
      lastStatusOut = statusOut;
      if (/complete/i.test(statusOut)) {
        console.log('Kaggle status: COMPLETE');
        completed = true;
        break;
      }
      if (/error|cancel|failed/i.test(statusOut)) {
        await saveKaggleState(session, { kernel_ref: kernelSlug, pushed_at: new Date().toISOString(), pending: false, lastError: statusOut }, batchIstDate);
        await notifyTelegram(`❌ News Yatra [${session}] Kaggle IndicF5 FAILED: ${statusOut}`);
        if (allowFallback) {
          console.warn(`⚠️ Kaggle IndicF5 failed (${statusOut}); falling back to Colab/Hugging Face.`);
          fs.rmSync(tmpKaggle, { recursive: true, force: true });
          return 'timed_out';
        }
        throw new Error(`Kaggle IndicF5 kernel failed: ${statusOut}`);
      }
      console.log(`Kaggle status: Running/Queued (${statusOut})`);
      if (Date.now() - lastHeartbeatAt >= 10 * 60 * 1000) {
        lastHeartbeatAt = Date.now();
        const elapsedMin = Math.round((lastHeartbeatAt - pollStartMs) / 60000);
        const stateLabel = /running/i.test(statusOut) ? 'RUNNING' : 'QUEUED';
        await notifyTelegram(`Audio status [${session}]: Kaggle is ${stateLabel} (elapsed: ${elapsedMin} min)...`);
      }
    }

    if (!completed) {
      const isRunning = /running/i.test(lastStatusOut);
      console.warn(`⚠️ Kaggle IndicF5 still ${isRunning ? 'RUNNING' : 'QUEUED'} after ${pollMinutes} minutes; keeping kernel in queue (audio_pending).`);
      fs.rmSync(tmpKaggle, { recursive: true, force: true });
      return isRunning ? 'kaggle_running' : 'timed_out';
    }
  }

  if (!completed) {
    return 'timed_out';
  }

  execFileSync('kaggle', ['kernels', 'output', kernelSlug, '-p', audioDir], { stdio: 'inherit' });
  const nestedAudio = path.join(audioDir, 'audio');
  if (fs.existsSync(nestedAudio)) {
    for (const f of fs.readdirSync(nestedAudio)) {
      if (/^(story|short)_\d+\.mp3$/i.test(f) || f === '_batch_meta.json') {
        fs.renameSync(path.join(nestedAudio, f), path.join(audioDir, f));
      }
    }
  }
  const metaFile = path.join(audioDir, '_batch_meta.json');
  let actualBatchId = '';
  if (fs.existsSync(metaFile)) {
    try {
      actualBatchId = String(JSON.parse(fs.readFileSync(metaFile, 'utf8')).batch_id || '');
    } catch {}
  }
  if (actualBatchId !== expectedBatchId) {
    const mismatchMsg = `❌ News Yatra [${session}] Kaggle batch mismatch! Expected batch_id=${expectedBatchId}, got=${actualBatchId || 'missing'}. Rejecting stale MP3s.`;
    console.error(mismatchMsg);
    await notifyTelegram(mismatchMsg);
    throw new Error(mismatchMsg);
  }
  const dlCount = fs.readdirSync(audioDir).filter((f) => /^(story|short)_\d+\.mp3$/i.test(f)).length;
  console.log(`Audio downloaded successfully (${dlCount} story/short_*.mp3 files, batch_id=${actualBatchId}).`);
  await notifyTelegram(`Audio DONE [${session}]: ${dlCount} audio files downloaded & normalized (IndicF5). Ready for review.`);
  await saveKaggleState(session, { kernel_ref: kernelSlug, batch_id: expectedBatchId, completed_at: new Date().toISOString(), pending: false }, batchIstDate);
  fs.rmSync(tmpKaggle, { recursive: true, force: true });
  return true;
}

async function synthesizeLocalAiVoice(text, rawOutFile) {
  const xttsPy = (process.env.LOCAL_XTTS_PYTHON || '').trim();
  const xttsDir = (process.env.LOCAL_XTTS_DIR || '').trim();
  const speakerWav = (process.env.LOCAL_SPEAKER_WAV || '').trim();

  if (xttsPy && xttsDir && speakerWav && fs.existsSync(xttsPy) && fs.existsSync(speakerWav)) {
    const tmpTxt = rawOutFile + '.txt';
    const wavOut = rawOutFile.replace(/\.mp3$/i, '.wav');
    try {
      fs.writeFileSync(tmpTxt, text, 'utf8');
      execFileSync(
        xttsPy,
        [
          path.join(__dirname, 'local_xtts_bridge.py'),
          '--cloner-dir', xttsDir,
          '--text-file', tmpTxt,
          '--out', wavOut,
          '--ref', speakerWav
        ],
        { stdio: 'inherit', timeout: 180000 }
      );
      if (fs.existsSync(wavOut) && fs.statSync(wavOut).size >= 2048) {
        if (wavOut !== rawOutFile) fs.renameSync(wavOut, rawOutFile);
        return true;
      }
      throw new Error('XTTS bridge produced empty audio');
    } finally {
      if (fs.existsSync(tmpTxt)) fs.unlinkSync(tmpTxt);
      if (fs.existsSync(wavOut) && wavOut !== rawOutFile) {
        try { fs.unlinkSync(wavOut); } catch {}
      }
    }
  }

  const ttsUrl = (process.env.LOCAL_TTS_URL || '').trim();
  const model = (process.env.LOCAL_VOICE_MODEL || 'default').trim();
  if (ttsUrl) {
    const res = await fetch(ttsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, language: 'hi', model, speaker_wav: speakerWav || undefined }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) throw new Error(`LOCAL_TTS_URL HTTP ${res.status} from ${ttsUrl}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 2048) throw new Error(`LOCAL_TTS_URL returned empty audio (${buf.length}B)`);
    fs.writeFileSync(rawOutFile, buf);
    return true;
  }

  throw new Error(
    'Neither Kaggle XTTS (KAGGLE_USERNAME/KAGGLE_KEY) nor local XTTS (LOCAL_XTTS_PYTHON/LOCAL_SPEAKER_WAV) is configured (Edge/Madhur fallbacks are disabled).'
  );
}

function cleanHindiSpeech(text) {
  return text
    .split('।')
    .map((s) => s.trim())
    .filter(
      (s) =>
        s &&
        !/वैश्विक समाचार|गूगल न्यूज़|Google News|समेकित समाचार|अद्यतन कवरेज|विभिन्न स्रोतों से|RSS/i.test(s)
    )
    .join('। ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s*[-|–—]\s*(Amar Ujala|Jagran|Dainik Jagran|Prabhat Khabar|ETV Bharat|Dainik Bhaskar|Hindustan|Live Hindustan|News18|Zee News|Aaj Tak|ABP News|NDTV|PIB|Navbharat Live|Navbharat Times|News Track|OneIndia|inextlive|Hindi)[^।.]*/gi, '')
    .replace(/["']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const MASTERING_FILTER = [
  'atempo=1.05',
  'highpass=f=80',
  'loudnorm=I=-16:TP=-1.5:LRA=11',
  'alimiter=limit=0.95',
  'apad=pad_dur=0.25'
].join(',');

async function main() {
  const workDir = __dirname;
  const storiesPath = path.join(workDir, 'stories.json');
  const data = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
  const batchId = String(data.batch_id || '').trim();
  if (!batchId) throw new Error('generate-audio.js: batch_id is missing in stories.json');
  const ctx = resolveRunContext(workDir, [...process.argv, `--batch-id=${batchId}`], 'render');
  fs.mkdirSync(ctx.audioDir, { recursive: true });
  const stories = Array.isArray(data.stories) ? data.stories : [];
  if (!stories.length) throw new Error('No stories found in stories.json');

  const storyArg = process.argv.find((a) => a.startsWith('--story='));
  const onlyStoryIdx = storyArg ? Number(storyArg.split('=')[1]) - 1 : -1;
  const onlyRejected = process.argv.includes('--only-rejected');
  const rejectedIds = new Set();
  if (onlyRejected) {
    const flaggedPath = path.join(workDir, 'flagged_stories.json');
    if (fs.existsSync(flaggedPath)) {
      const fJson = JSON.parse(fs.readFileSync(flaggedPath, 'utf8'));
      for (const item of fJson.stories || []) {
        const rsid = getItemStoryId(item);
        if (rsid) rejectedIds.add(rsid);
      }
    }
    if (rejectedIds.size > 0) {
      for (const rid of rejectedIds) {
        const p = path.join(ctx.audioDir, `${rid}.mp3`);
        if (fs.existsSync(p)) fs.unlinkSync(p);
      }
      console.log(`--only-rejected: cleared audio for story IDs [${Array.from(rejectedIds).join(', ')}] for regeneration.`);
    }
  }
  const forceRegen = process.argv.includes('--force');

  const isRetry = process.argv.includes('--retry');
  const durationsOnly = process.argv.includes('--durations-only');
  let usedKaggle = false;
  if (!durationsOnly) {
    const kaggleResult = await runKaggleXtts(workDir, storiesPath, ctx.audioDir, ctx.session, isRetry);
    if (kaggleResult === 'kaggle_running') {
      console.warn('⏳ Kaggle F5-TTS is still RUNNING; leaving it untouched without triggering Colab.');
      fs.writeFileSync(path.join(workDir, '.kaggle_status'), 'kaggle_running', 'utf8');
      return;
    }
    if (kaggleResult === 'timed_out' || kaggleResult === 'failed') {
      console.warn(`⚠️ Skipping audio metadata update (Kaggle status=${kaggleResult}).`);
      fs.writeFileSync(path.join(workDir, '.kaggle_status'), kaggleResult, 'utf8');
      return;
    }
    usedKaggle = kaggleResult === true;
  } else {
    console.log('Running in --durations-only mode (using pre-downloaded Colab/HF audio)...');
    usedKaggle = true;
  }

  const manifest = data.manifest && data.manifest.batch_id === batchId ? data.manifest : buildManifest(data);

  for (let i = 0; i < stories.length; i++) {
    if (onlyStoryIdx >= 0 && i !== onlyStoryIdx) continue;
    const story = stories[i];
    const sid = getItemStoryId(story);
    if (!sid) throw new Error(`Story at index ${i} is missing permanent story_id`);
    const numPad = String(i + 1).padStart(2, '0');
    const outFile = path.join(ctx.audioDir, `${sid}.mp3`);
    const relAudio = path.relative(workDir, outFile).replace(/\\/g, '/');
    const rawFile = path.join(ctx.audioDir, `_raw_${sid}.wav`);

    const cleanHead = cleanHindiSpeech(story.headline || '');
    const anchorOnly = story.anchorScript ? cleanHindiSpeech(story.anchorScript) : '';
    const extraBullets = anchorOnly
      ? []
      : (story.bullets || [])
          .map((b) => cleanHindiSpeech(b))
          .filter(
            (b) =>
              b &&
              !b.startsWith('स्थान:') &&
              !b.startsWith('श्रेणी:') &&
              !b.includes('संबंधित विभाग से ताज़ा जानकारी') &&
              !cleanHead.includes(b.slice(0, 25)) &&
              !b.includes(cleanHead.slice(0, 25))
          )
          .slice(0, 2);

    let usedLabel = usedKaggle ? 'kaggle:xtts_v2' : 'local:xtts_v2';
    if (!forceRegen && fs.existsSync(outFile) && fs.statSync(outFile).size > 5120) {
      if (!usedKaggle) usedLabel = 'cached';
    } else {
      if (usedKaggle) {
        console.warn(`⚠️ Story ${numPad}: Kaggle F5-TTS did not produce ${outFile}; skipping audio metadata.`);
        continue;
      }
      const primaryText = anchorOnly || (extraBullets.length ? `${cleanHead}। ${extraBullets.join('। ')}` : cleanHead);
      await synthesizeLocalAiVoice(primaryText, rawFile);

      execFileSync(
        'ffmpeg',
        ['-y', '-i', rawFile, '-af', MASTERING_FILTER, '-ar', '44100', '-ac', '2', '-b:a', '192k', outFile],
        { stdio: 'ignore' }
      );
      if (fs.existsSync(rawFile)) fs.unlinkSync(rawFile);
    }

    const durStr = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', outFile],
      { encoding: 'utf8' }
    ).trim();

    const exactMs = Math.round(parseFloat(durStr) * 1000);
    story.audioFile = relAudio;
    story.audioMs = exactMs;
    story.duration = Number((exactMs / 1000).toFixed(3));
    if (manifest.items && manifest.items[sid]) {
      manifest.items[sid].audio_hash = computeFileHash(outFile);
      manifest.items[sid].status = 'audio_ready';
    }
    console.log(`Story ${numPad} (${sid}) [${usedLabel}]: ${relAudio} (${exactMs}ms -> slot ${story.duration}s)`);
  }

  const shortsList = Array.isArray(data.shorts) ? data.shorts : [];
  for (let i = 0; i < shortsList.length; i++) {
    const sh = shortsList[i];
    const shId = getItemStoryId(sh);
    if (!shId) throw new Error(`Short at index ${i} is missing permanent story_id`);
    const shortName = `${shId}.mp3`;
    const shortFile = path.join(ctx.audioDir, shortName);
    if (!fs.existsSync(shortFile) || fs.statSync(shortFile).size <= 5120) continue;
    const relAudio = path.relative(workDir, shortFile).replace(/\\/g, '/');
    const durStr = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', shortFile],
      { encoding: 'utf8' }
    ).trim();
    const exactMs = Math.round(parseFloat(durStr) * 1000);
    sh.audioFile = relAudio;
    sh.audioMs = exactMs;
    sh.duration = Number((exactMs / 1000).toFixed(3));
    if (manifest.items && manifest.items[shId]) {
      manifest.items[shId].audio_hash = computeFileHash(shortFile);
      manifest.items[shId].status = 'audio_ready';
    }
    console.log(`Short ${shId}: ${relAudio} (${exactMs}ms -> ${sh.duration}s)`);
  }

  manifest.updatedAt = new Date().toISOString();
  data.manifest = manifest;
  fs.writeFileSync(storiesPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(workDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'stories.json'), JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const reviewPath = path.join(workDir, 'review_data.json');
  if (fs.existsSync(reviewPath)) {
    try {
      const rev = JSON.parse(fs.readFileSync(reviewPath, 'utf8'));
      const byId = new Map(stories.map((s) => [s.id, s]));
      for (const rs of rev.stories || []) {
        const match = byId.get(rs.id);
        if (match && match.audioFile) {
          rs.audioFile = match.audioFile;
          rs.audioDuration = match.duration || 0;
        }
      }
      fs.writeFileSync(reviewPath, JSON.stringify(rev, null, 2) + '\n', 'utf8');
      console.log('Updated review_data.json with audioFile and audioDuration.');

      const reviewHtmlPath = path.join(workDir, 'review.html');
      if (fs.existsSync(reviewHtmlPath)) {
        const html = fs.readFileSync(reviewHtmlPath, 'utf8');
        const cleared = html.replace(
          /(<script id="inline-review-data">)[\s\S]*?(<\/script>)/,
          '$1\nwindow.__REVIEW_DATA__ = null;\n$2'
        );
        if (cleared !== html) {
          fs.writeFileSync(reviewHtmlPath, cleared, 'utf8');
          console.log('Cleared stale window.__REVIEW_DATA__ in review.html.');
        }
      }
    } catch (e) {
      console.warn('Could not update review_data.json with audio metadata:', e.message);
    }
  }
  console.log(`Updated stories.json with XTTS durations in ${ctx.runDir}.`);
}

main().catch((err) => {
  console.error('TTS ERROR:', err.message || err);
  process.exit(1);
});
