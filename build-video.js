const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { resolveRunContext, formatIST } = require('./ist-helper');
const { verifyBatchIntegrity, getItemStoryId } = require('./batch-manifest');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
}

function getAudioDurationSec(filePath) {
  try {
    const out = execFileSync(
      'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', filePath],
      { encoding: 'utf8' }
    ).trim();
    const sec = parseFloat(out);
    return Number.isFinite(sec) && sec > 0 ? sec : 0;
  } catch {
    return 0;
  }
}

async function downloadStoryImages(images, imgsDir, prefix, workDir) {
  fs.mkdirSync(imgsDir, { recursive: true });
  const MIN_BYTES = 15 * 1024; // > 15 KB strict requirement
  const localUrls = [];
  for (let idx = 0; idx < (images || []).length; idx++) {
    const url = images[idx];
    if (!url) continue;
    if (url.startsWith('file:///')) {
      const localPath = decodeURIComponent(url.replace('file:///', ''));
      if (fs.existsSync(localPath) && fs.statSync(localPath).size > MIN_BYTES) {
        localUrls.push(url);
      }
      continue;
    }
    if (!url.startsWith('http')) {
      const absLocal = path.resolve(workDir, url);
      if (fs.existsSync(absLocal) && fs.statSync(absLocal).size > MIN_BYTES) {
        localUrls.push('file:///' + absLocal.replace(/\\/g, '/'));
      } else {
        console.warn(`[Image Check] Missing or <=15KB local image skipped: ${absLocal}`);
      }
      continue;
    }
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(7000)
      });
      if (!res.ok) {
        console.warn(`[Image Check] HTTP ${res.status} downloading ${url}`);
        continue;
      }
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      if (ct && !ct.startsWith('image/') && !ct.includes('octet-stream')) {
        console.warn(`[Image Check] Non-image content-type (${ct}) skipped: ${url}`);
        continue;
      }
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length <= MIN_BYTES) {
        console.warn(`[Image Check] Downloaded image <=15KB (${buf.length}B) skipped: ${url}`);
        continue;
      }
      const rawFile = path.join(imgsDir, `${prefix}-${idx}.raw`);
      const outFile = path.join(imgsDir, `${prefix}-${idx}.jpg`);
      fs.writeFileSync(rawFile, buf);
      try {
        execFileSync('ffmpeg', ['-y', '-i', rawFile, '-frames:v', '1', '-q:v', '2', outFile], { stdio: 'ignore' });
        try { fs.unlinkSync(rawFile); } catch {}
        if (fs.existsSync(outFile) && fs.statSync(outFile).size > 1024) {
          localUrls.push('file:///' + outFile.replace(/\\/g, '/'));
        }
      } catch {
        try { fs.unlinkSync(rawFile); } catch {}
        try { fs.unlinkSync(outFile); } catch {}
        console.warn(`[Image Check] Invalid/unreadable image skipped: ${url}`);
      }
    } catch (err) {
      console.warn(`[Image Check] Failed downloading ${url}: ${err.message}`);
    }
  }
  if (localUrls.length === 0) {
    const defaultNews = path.join(workDir, 'images', 'default-news.jpg');
    if (!fs.existsSync(defaultNews) || fs.statSync(defaultNews).size <= MIN_BYTES) {
      fs.mkdirSync(path.dirname(defaultNews), { recursive: true });
      execFileSync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', 'color=c=#0e2a5c:s=1920x1080:d=1', '-frames:v', '1', '-q:v', '2', defaultNews],
        { stdio: 'ignore' }
      );
    }
    console.warn(`[Image Check] Using hard local fallback for ${prefix}: ${defaultNews}`);
    localUrls.push('file:///' + defaultNews.replace(/\\/g, '/'));
  }
  return localUrls;
}

function buildVideoCropScaleFilter(box, crop = null) {
  const bw = Math.max(2, Number(box.w || 1230) & ~1);
  const bh = Math.max(2, Number(box.h || 676) & ~1);
  const zoom = Math.max(1, Math.min(4, Number(crop?.zoom || 1)));
  const panX = Math.max(-1, Math.min(1, Number(crop?.x || 0)));
  const panY = Math.max(-1, Math.min(1, Number(crop?.y || 0)));
  if (zoom <= 1.01 && Math.abs(panX) < 0.01 && Math.abs(panY) < 0.01) {
    return `scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh}`;
  }
  const sw = Math.max(bw, Math.round(bw * zoom) & ~1);
  const sh = Math.max(bh, Math.round(bh * zoom) & ~1);
  const normX = ((panX + 1) / 2).toFixed(3);
  const normY = ((panY + 1) / 2).toFixed(3);
  return `scale=${sw}:${sh}:force_original_aspect_ratio=increase,crop=${bw}:${bh}:(iw-${bw})*${normX}:(ih-${bh})*${normY}`;
}

async function downloadStoryMedia(story, imgsDir, prefix, workDir) {
  const mediaItems = Array.isArray(story?.mediaItems) && story.mediaItems.length
    ? story.mediaItems
    : (Array.isArray(story?.images) && story.images.length
      ? story.images.map((u) => ({ type: /\.(mp4|webm)(\?|$)/i.test(u) ? 'video' : 'image', src: u }))
      : (story?.imageUrl ? [{ type: 'image', src: story.imageUrl }] : []));

  const imageInputs = mediaItems.filter((m) => m && m.type !== 'video' && m.src).map((m) => m.src);
  const localImages = await downloadStoryImages(imageInputs, imgsDir, prefix, workDir);
  const localVideos = [];
  for (let vi = 0; vi < mediaItems.length; vi++) {
    const m = mediaItems[vi];
    if (!m || m.type !== 'video' || !m.src) continue;
    const src = String(m.src).trim();
    if (!src.startsWith('http')) {
      const absLocal = path.resolve(workDir, src.replace(/^file:\/\/\//, ''));
      if (fs.existsSync(absLocal) && fs.statSync(absLocal).size > 1024) {
        localVideos.push({ path: absLocal, crop: m.crop || null });
      }
      continue;
    }
    try {
      const res = await fetch(src, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length <= 1024) continue;
      const ext = /\.webm(\?|$)/i.test(src) ? 'webm' : 'mp4';
      const outVid = path.join(imgsDir, `${prefix}-vid-${vi}.${ext}`);
      fs.writeFileSync(outVid, buf);
      localVideos.push({ path: outVid, crop: m.crop || null });
    } catch (err) {
      console.warn(`[Video Check] Failed downloading ${src}: ${err.message}`);
    }
  }
  return { localImages, localVideos };
}

async function renderClip(browser, htmlPath, sessionTitle, clipConfig, tempDir, clipName) {
  const isShorts = clipConfig.templateMode === 'shorts';
  const vpWidth = isShorts ? 1080 : 1920;
  const vpHeight = isShorts ? 1920 : 1080;
  const context = await browser.newContext({
    viewport: { width: vpWidth, height: vpHeight },
    recordVideo: {
      dir: tempDir,
      size: { width: vpWidth, height: vpHeight }
    }
  });
  const recStartMs = Date.now();

  const page = await context.newPage();
  if (clipConfig.templateMode !== 'upload' && !isShorts) {
    await page.addInitScript((data) => {
      window.__BULLETIN_DATA__ = data;
      window.sessionTitle = data.title;
    }, clipConfig);
  }

  const fileUrl = 'file:///' + htmlPath.replace(/\\/g, '/');
  await page.goto(fileUrl, { waitUntil: 'networkidle' });

  // सभी इमेज पहले से कैश में लोड करें और लोड वेरिफाई करें
  if (Array.isArray(clipConfig.stories) && clipConfig.stories.length > 0) {
    const failedUrls = await page.evaluate(async (storyList) => {
      const urls = [...new Set(storyList.flatMap((s) => s.images || []).filter(Boolean))];
      const results = await Promise.all(
        urls.map(
          (u) =>
            new Promise((resolve) => {
              const img = new Image();
              const timer = setTimeout(() => resolve({ u, ok: false }), 6000);
              img.onload = () => {
                clearTimeout(timer);
                resolve({ u, ok: img.naturalWidth > 0 });
              };
              img.onerror = () => {
                clearTimeout(timer);
                resolve({ u, ok: false });
              };
              img.src = u;
            })
        )
      );
      return results.filter((r) => !r.ok).map((r) => r.u);
    }, clipConfig.stories);
    if (failedUrls.length > 0) {
      console.warn(`[Image Check] Stripping ${failedUrls.length} failed image(s) in ${clipName}: ${failedUrls.join(', ')}`);
      const failedSet = new Set(failedUrls);
      clipConfig.stories.forEach((st) => {
        if (Array.isArray(st.images)) st.images = st.images.filter((u) => !failedSet.has(u));
      });
    }
  }

  const clipStartTime = Date.now();
  if ((clipConfig.templateMode === 'upload' || isShorts) && Array.isArray(clipConfig.scenePayloads) && clipConfig.scenePayloads.length > 0) {
    const scenes = clipConfig.scenePayloads;
    const perSceneMs = Math.max(1500, Math.floor((clipConfig.clipDurationSec * 1000) / scenes.length));
    await page.evaluate((payload) => {
      if (typeof window.setStoryData === 'function') window.setStoryData(payload);
    }, scenes[0]);
    const ptsCount = isShorts && Array.isArray(scenes[0].points) ? scenes[0].points.length : 0;
    if (isShorts && ptsCount >= 2) {
      const stepMs = Math.max(900, Math.floor((clipConfig.clipDurationSec * 1000) / ptsCount));
      for (let p = 0; p < ptsCount; p++) {
        if (p > 0) await page.waitForTimeout(stepMs);
        const pct = Math.round(((p + 1) / ptsCount) * 100);
        const sceneIdx = Math.min(scenes.length - 1, Math.floor((p / ptsCount) * scenes.length));
        await page.evaluate(({ pIdx, pctVal, img }) => {
          if (typeof window.revealPoint === 'function') window.revealPoint(pIdx);
          if (typeof window.setStoryData === 'function') window.setStoryData({ progress: pctVal, image: img, activePointIndex: pIdx });
        }, { pIdx: p, pctVal: pct, img: scenes[sceneIdx].image });
      }
    } else {
      for (let k = 1; k < scenes.length; k++) {
        await page.waitForTimeout(perSceneMs);
        await page.evaluate((payload) => {
          if (typeof window.setStoryData === 'function') window.setStoryData(payload);
        }, scenes[k]);
      }
    }
    const elapsedMs = Date.now() - clipStartTime;
    const remainMs = Math.max(300, Math.ceil((clipConfig.clipDurationSec + 0.5) * 1000) - elapsedMs);
    await page.waitForTimeout(remainMs);
  } else {
    await page.evaluate(() => {
      if (typeof window.startBulletin === 'function') {
        window.startBulletin();
      }
    });
    await page.waitForTimeout(Math.ceil((clipConfig.clipDurationSec + 0.5) * 1000));
  }
  const rawPath = await page.video().path();
  await context.close();

  const outWebm = path.join(tempDir, `${clipName}.webm`);
  fs.renameSync(rawPath, outWebm);
  let trimStartSec = Math.max(0, Number(((clipStartTime - recStartMs) / 1000).toFixed(3)));
  const webmDur = getAudioDurationSec(outWebm);
  if (webmDur > 0) {
    trimStartSec = Math.max(0, Number(Math.min(trimStartSec, Math.max(0, webmDur - clipConfig.clipDurationSec - 0.15)).toFixed(3)));
  } else {
    trimStartSec = Math.min(trimStartSec, 0.5);
  }
  return { outWebm, trimStartSec };
}

function generateShutterSlamWav(outWavPath, durSec = 0.65) {
  const sampleRate = 44100;
  const numChannels = 2;
  const totalSamples = Math.max(1, Math.round(durSec * sampleRate));
  const pcm = Buffer.alloc(totalSamples * numChannels * 2);

  // Deterministic pseudo-random generator for crisp metallic rattle
  let seed = 0x51A77E12;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xFFFFFFFF) * 2 - 1;
  };

  let prevNoise = 0;
  const impactT = 0.20;
  const openT = 0.36;

  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const rawN = rand();
    const lpN = prevNoise * 0.65 + rawN * 0.35;
    prevNoise = lpN;
    const bpN = rawN - lpN;

    let s = 0;

    // 1) Fast closing metallic rail slide (0.00s -> 0.20s)
    if (t < impactT) {
      const env = Math.pow(t / impactT, 1.3) * 0.22;
      s += bpN * env + Math.sin(2 * Math.PI * 190 * t) * env * 0.35;
    }

    // 2) Heavy metallic shutter SLAM / THUD ("धप / थप्प") at t = 0.20s
    if (t >= impactT) {
      const dt = t - impactT;
      // Deep punchy sub-bass thump (135 Hz -> 40 Hz sweep)
      const thudFreq = 40 + 95 * Math.exp(-dt * 24);
      const thudEnv = Math.exp(-dt * 19);
      const thud = Math.sin(2 * Math.PI * thudFreq * dt) * thudEnv * 0.85;

      // Heavy iron/steel plate impact & metallic ring
      const clangEnv = Math.exp(-dt * 28);
      const clang = (
        Math.sin(2 * Math.PI * 235 * dt) * 0.30 +
        Math.sin(2 * Math.PI * 392 * dt) * 0.22 +
        Math.sin(2 * Math.PI * 645 * dt) * 0.14
      ) * clangEnv;

      // Crisp metallic rattle transient
      const rattle = bpN * Math.exp(-dt * 34) * 0.55;
      s += thud + clang + rattle;
    }

    // 3) Quick metallic snap-open slide (0.36s -> 0.65s)
    if (t >= openT) {
      const dt = t - openT;
      const openEnv = Math.exp(-dt * 12) * 0.18;
      s += bpN * openEnv + Math.sin(2 * Math.PI * 260 * dt) * Math.exp(-dt * 26) * 0.14;
    }

    const limited = Math.tanh(s * 1.35) * 0.92;
    const sample16 = Math.max(-32767, Math.min(32767, Math.round(limited * 32767)));
    pcm.writeInt16LE(sample16, i * 4);
    pcm.writeInt16LE(sample16, i * 4 + 2);
  }

  const dataSize = pcm.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * numChannels * 2, 28);
  header.writeUInt16LE(numChannels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);
  fs.writeFileSync(outWavPath, Buffer.concat([header, pcm]));
  return outWavPath;
}

function buildShutterTransitionFfmpegArgs(bgPngPath, leftDoorPng, rightDoorPng, slamWavPath, introMusicPath, box, outMp4, durSec = 0.65) {
  const bw = Math.max(4, Number(box.w || 1230) & ~1);
  const bh = Math.max(4, Number(box.h || 676) & ~1);
  const bx = Math.max(0, Math.round(Number(box.x || 642)));
  const by = Math.max(0, Math.round(Number(box.y || 170)));
  const halfW = Math.floor(bw / 2);
  const closeEnd = 0.22;
  const openStart = 0.36;
  const openDur = Math.max(0.12, Number((durSec - openStart).toFixed(3)));
  const hasMusic = Boolean(introMusicPath && fs.existsSync(introMusicPath));

  const leftX = `if(lt(t,${closeEnd}),-${halfW}+${halfW}*(t/${closeEnd}),if(lt(t,${openStart}),0,-${halfW}*((t-${openStart})/${openDur})))`;
  const rightX = `if(lt(t,${closeEnd}),${bw}-${halfW}*(t/${closeEnd}),if(lt(t,${openStart}),${halfW},${halfW}+${halfW}*((t-${openStart})/${openDur})))`;

  const args = [
    '-y',
    '-loop', '1', '-t', String(durSec), '-i', bgPngPath,
    '-loop', '1', '-t', String(durSec), '-i', leftDoorPng,
    '-loop', '1', '-t', String(durSec), '-i', rightDoorPng,
    '-t', String(durSec), '-i', slamWavPath
  ];

  let filter =
    `[0:v]crop=${bw}:${bh}:${bx}:${by},fps=30,format=rgba[inner_bg];` +
    `[1:v]scale=${halfW}:${bh},fps=30,format=rgba[l_door];` +
    `[2:v]scale=${bw - halfW}:${bh},fps=30,format=rgba[r_door];` +
    `[inner_bg][l_door]overlay=x='${leftX}':y=0:shortest=1[stage1];` +
    `[stage1][r_door]overlay=x='${rightX}':y=0:shortest=1[inner_shut];` +
    `[0:v][inner_shut]overlay=${bx}:${by}:shortest=1,format=yuv420p[vout];`;

  if (hasMusic) {
    args.push('-stream_loop', '-1', '-t', String(durSec), '-i', introMusicPath);
    filter +=
      `[3:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${durSec},volume=1.15,asplit=2[sfx_mix][sfx_sc];` +
      `[4:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${durSec},volume=0.14[bg_m];` +
      `[bg_m][sfx_sc]sidechaincompress=threshold=0.03:ratio=6:attack=15:release=250[bg_d];` +
      `[sfx_mix][bg_d]amix=inputs=2:duration=shortest:normalize=0,alimiter=limit=0.95[aout]`;
  } else {
    filter += `[3:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${durSec},volume=1.15,alimiter=limit=0.95[aout]`;
  }

  args.push(
    '-filter_complex', filter,
    '-map', '[vout]', '-map', '[aout]',
    '-t', String(durSec),
    '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-r', '30',
    '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2',
    outMp4
  );
  return args;
}

function buildInnerBumperFfmpegArgs(bgPngPath, bumperPath, introMusicPath, box, outMp4, durSec = 2.10) {
  const bw = Math.max(2, Number(box.w || 1230) & ~1);
  const bh = Math.max(2, Number(box.h || 676) & ~1);
  const bx = Math.max(0, Math.round(Number(box.x || 642)));
  const by = Math.max(0, Math.round(Number(box.y || 170)));
  const hasMusic = Boolean(introMusicPath && fs.existsSync(introMusicPath));
  const args = [
    '-y',
    '-loop', '1', '-t', String(durSec), '-i', bgPngPath,
    '-ss', '0.05', '-t', String(durSec), '-i', bumperPath
  ];
  let filter = `[1:v]scale=${bw}:${bh}:force_original_aspect_ratio=decrease,pad=${bw}:${bh}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30,format=yuv420p[bmp];` +
    `[0:v][bmp]overlay=${bx}:${by}:shortest=1,format=yuv420p[vout];`;
  if (hasMusic) {
    args.push('-stream_loop', '-1', '-t', String(durSec), '-i', introMusicPath);
    filter += `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${durSec},asplit=2[bmp_mix][bmp_sc];` +
      `[2:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${durSec},volume=0.14,afade=t=in:st=0:d=0.15,afade=t=out:st=${Math.max(0, durSec - 0.25)}:d=0.25[bg_m];` +
      `[bg_m][bmp_sc]sidechaincompress=threshold=0.03:ratio=6:attack=25:release=300[bg_d];` +
      `[bmp_mix][bg_d]amix=inputs=2:duration=shortest:normalize=0,alimiter=limit=0.95[aout]`;
  } else {
    filter += `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${durSec},alimiter=limit=0.95[aout]`;
  }
  args.push(
    '-filter_complex', filter,
    '-map', '[vout]', '-map', '[aout]',
    '-t', String(durSec),
    '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-r', '30',
    '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2',
    outMp4
  );
  return args;
}

async function renderShutterTransitionClip(browser, htmlPath, sessionTitle, payload, introMusicPath, tempDir, outMp4, durSec = 0.65) {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const bgPng = path.join(tempDir, 'shutter-shell-bg.png');
  const leftDoorPng = path.join(tempDir, 'shutter-door-left.png');
  const rightDoorPng = path.join(tempDir, 'shutter-door-right.png');
  const slamWav = path.join(tempDir, 'shutter-slam.wav');
  try {
    const fileUrl = `file:///${htmlPath.replace(/\\/g, '/')}`;
    await page.goto(fileUrl, { waitUntil: 'load' });
    await page.evaluate(
      ({ title, data }) => {
        if (typeof window.applySessionTitle === 'function') window.applySessionTitle(title);
        if (typeof window.setStoryData === 'function') window.setStoryData(data);
        else if (typeof window.loadBulletinData === 'function') window.loadBulletinData(data);
      },
      { title: sessionTitle, data: payload }
    );
    await page.waitForTimeout(450);
    const box = await page.evaluate(() => {
      const el = document.querySelector('.visual-frame') || document.querySelector('.media-card') || document.querySelector('.main-stage');
      if (!el) return { x: 642, y: 170, w: 1230, h: 676 };
      const r = el.getBoundingClientRect();
      return {
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(r.width) & ~1,
        h: Math.round(r.height) & ~1
      };
    });
    await page.screenshot({ path: bgPng });

    const halfW = Math.floor(box.w / 2);
    const rightW = box.w - halfW;
    const renderDoorDataUrl = async (w, h, side) => {
      return page.evaluate(({ dw, dh, dside }) => {
        const c = document.createElement('canvas');
        c.width = dw;
        c.height = dh;
        const ctx = c.getContext('2d');
        const bgGrad = ctx.createLinearGradient(0, 0, dw, 0);
        bgGrad.addColorStop(0, '#0b1324');
        bgGrad.addColorStop(0.5, '#1e293b');
        bgGrad.addColorStop(1, '#334155');
        ctx.fillStyle = bgGrad;
        ctx.fillRect(0, 0, dw, dh);

        // Corrugated horizontal metallic shutter slats
        const slatH = 22;
        for (let y = 0; y < dh; y += slatH) {
          const sg = ctx.createLinearGradient(0, y, 0, y + slatH);
          sg.addColorStop(0, 'rgba(255,255,255,0.20)');
          sg.addColorStop(0.25, 'rgba(148,163,184,0.10)');
          sg.addColorStop(0.75, 'rgba(15,23,42,0.45)');
          sg.addColorStop(1, 'rgba(0,0,0,0.65)');
          ctx.fillStyle = sg;
          ctx.fillRect(0, y, dw, slatH);
        }

        // Heavy steel seam bar + gold edge accent where shutters slam together
        const seamX = dside === 'left' ? dw - 14 : 0;
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(seamX, 0, 14, dh);
        ctx.fillStyle = '#f59e0b';
        ctx.fillRect(dside === 'left' ? dw - 4 : 0, 0, 4, dh);

        // Bold split channel branding ("न्यूज़" | "यात्रा") that unites at center on slam
        const label = dside === 'left' ? 'न्यूज़' : 'यात्रा';
        ctx.save();
        ctx.font = '900 108px "Noto Sans Devanagari", "DejaVu Sans", sans-serif';
        ctx.textBaseline = 'middle';
        ctx.textAlign = dside === 'left' ? 'right' : 'left';
        const tx = dside === 'left' ? dw - 28 : 28;
        const ty = Math.round(dh / 2);
        ctx.shadowColor = 'rgba(0, 0, 0, 0.85)';
        ctx.shadowBlur = 18;
        ctx.shadowOffsetY = 6;
        ctx.lineWidth = 10;
        ctx.strokeStyle = '#090d16';
        ctx.strokeText(label, tx, ty);
        ctx.fillStyle = dside === 'left' ? '#ffffff' : '#facc15';
        ctx.fillText(label, tx, ty);
        ctx.restore();
        return c.toDataURL('image/png');
      }, { dw: w, dh: h, dside: side });
    };

    const leftUrl = await renderDoorDataUrl(halfW, box.h, 'left');
    const rightUrl = await renderDoorDataUrl(rightW, box.h, 'right');
    fs.writeFileSync(leftDoorPng, Buffer.from(leftUrl.split(',')[1], 'base64'));
    fs.writeFileSync(rightDoorPng, Buffer.from(rightUrl.split(',')[1], 'base64'));
    generateShutterSlamWav(slamWav, durSec);

    console.log(`Rendering inner-frame metallic shutter transition (${durSec}s) at x=${box.x}, y=${box.y}, w=${box.w}, h=${box.h}...`);
    const ffArgs = buildShutterTransitionFfmpegArgs(bgPng, leftDoorPng, rightDoorPng, slamWav, introMusicPath, box, outMp4, durSec);
    execFileSync('ffmpeg', ffArgs, { stdio: 'inherit' });
    return box;
  } finally {
    await page.close();
  }
}

async function main() {
  const workDir = __dirname;
  const ctx = resolveRunContext(workDir, process.argv, 'render');
  const sessionKey = ctx.session;
  const sessionTitle = ctx.sessionTitle;

  const templateArg = process.argv.find((a) => a.startsWith('--template='));
  const templateMode = templateArg ? templateArg.split('=')[1].toLowerCase() : 'live';
  const engineArg = process.argv.find((a) => a.startsWith('--voice-engine='));
  const voiceEngine = (engineArg ? engineArg.split('=')[1] : (process.env.VOICE_ENGINE || 'local')).toLowerCase();
  if (process.argv.includes('--regen-audio')) {
    console.log(`[${formatIST()}] Regenerating audio with VOICE_ENGINE=${voiceEngine}...`);
    execFileSync(process.execPath, [path.join(workDir, 'generate-audio.js'), `--session=${sessionKey}`, `--date=${ctx.istDate}`, '--force'], {
      cwd: workDir,
      stdio: 'inherit'
    });
  }
  const runStoriesPath = path.join(ctx.runDir, 'stories.json');
  const rootStoriesPath = path.join(workDir, 'stories.json');
  const storiesPath = fs.existsSync(runStoriesPath) ? runStoriesPath : rootStoriesPath;
  const htmlFile = templateMode === 'upload'
    ? 'index-upload.html'
    : (templateMode === 'shorts' ? 'index-shorts.html' : 'index.html');
  const htmlPath = path.join(workDir, htmlFile);
  const introMusicPath = path.join(workDir, 'intro-music.mp3');
  const whooshPath = path.join(workDir, 'whoosh.mp3');
  const outArg = process.argv.find((a) => a.startsWith('--out='));
  const defaultOut = templateMode === 'upload'
    ? ctx.uploadMp4
    : (templateMode === 'shorts' ? path.join(ctx.runDir, `shorts_${ctx.istDate}_${sessionKey}.mp4`) : ctx.liveMp4);
  const outputMp4 = outArg ? path.resolve(workDir, outArg.split('=')[1]) : defaultOut;
  fs.mkdirSync(ctx.clipsDir, { recursive: true });
  fs.mkdirSync(path.dirname(outputMp4), { recursive: true });
  const tempDir = path.join(workDir, '.tmp-clips');

  fs.rmSync(tempDir, { recursive: true, force: true });
  fs.mkdirSync(tempDir, { recursive: true });

  const data = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
  const batchId = String(data.batch_id || '').trim();
  if (!batchId) {
    throw new Error('build-video.js: batch_id is missing in stories.json (strict ID mode)');
  }
  const batchArgPresent = process.argv.some((a) => a.startsWith('--batch-id='));
  if (!batchArgPresent) {
    const idCtx = resolveRunContext(workDir, [...process.argv, `--batch-id=${batchId}`], 'render');
    ctx.batchId = idCtx.batchId;
    ctx.runFolder = idCtx.runFolder;
    ctx.runDir = idCtx.runDir;
    ctx.audioDir = idCtx.audioDir;
    ctx.clipsDir = idCtx.clipsDir;
  }
  const shortIdArg = process.argv.find((a) => a.startsWith('--short-id='));
  const shortIdFilter = shortIdArg ? shortIdArg.split('=')[1].trim() : '';
  const allStories = templateMode === 'shorts'
    ? (Array.isArray(data.shorts) ? data.shorts : [])
    : (Array.isArray(data.stories) ? data.stories : []);
  if (!allStories.length) throw new Error(`No ${templateMode === 'shorts' ? 'shorts' : 'stories'} found in stories.json`);

  const finalPath = path.join(workDir, 'selected_final.json');
  if (fs.existsSync(finalPath)) {
    const finalData = JSON.parse(fs.readFileSync(finalPath, 'utf8'));
    const bySid = new Map((finalData.stories || []).map((s) => [getItemStoryId(s) || s.id, s.images]));
    const storyPhotos = finalData.storyPhotos || {};
    for (const st of allStories) {
      const sid = getItemStoryId(st) || st.id;
      const manualImgs = storyPhotos[sid] || bySid.get(sid);
      if (Array.isArray(manualImgs) && manualImgs.length) st.images = manualImgs;
    }
    console.log('Loaded approved/manual image selections from selected_final.json');
  }

  const startArg = process.argv.find((a) => a.startsWith('--start='));
  const limitArg = process.argv.find((a) => a.startsWith('--limit='));
  const slotKeyArg = process.argv.find((a) => a.startsWith('--slot-key='));
  const slotLabelArg = process.argv.find((a) => a.startsWith('--slot-label='));
  const themeColorArg = process.argv.find((a) => a.startsWith('--theme-color='));
  const slotKeyFilter = slotKeyArg ? slotKeyArg.split('=')[1].trim() : '';
  const resolvedSlotLabel = slotLabelArg ? slotLabelArg.split('=')[1] : sessionTitle;
  const themeColor = themeColorArg ? themeColorArg.split('=')[1].trim() : '';
  const startIdx = Math.max(0, Number(startArg ? startArg.split('=')[1] : 0) || 0);
  const limitCount = limitArg ? Math.max(1, Number(limitArg.split('=')[1]) || 0) : 0;
  const rawSlice = shortIdFilter
    ? allStories.filter((s) => (getItemStoryId(s) || s.id) === shortIdFilter)
    : (slotKeyFilter
      ? allStories.filter((s) => s.slotKey === slotKeyFilter)
      : (limitCount > 0 ? allStories.slice(startIdx, startIdx + limitCount) : allStories.slice(startIdx)));
  const stories = rawSlice.filter((s) => !s.dropped);
  if (!stories.length) throw new Error(`No non-dropped stories in slice shortId=${shortIdFilter || 'none'} slotKey=${slotKeyFilter || 'none'} start=${startIdx} limit=${limitCount}`);

  if (!process.argv.includes('--allow-missing-photos')) {
    const photoCheck = verifySlotPhotosReady(stories, workDir);
    if (!photoCheck.ok) {
      throw new Error(`Missing manual photos for non-dropped items in batch_id=${batchId}: [${photoCheck.missingIds.join(', ')}]`);
    }
  }

  const manifestPath = [path.join(ctx.runDir, 'manifest.json'), path.join(workDir, 'manifest.json')].find((p) => fs.existsSync(p));
  const manifestObj = manifestPath ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : data.manifest;
  const requireApproval = process.argv.includes('--require-approval');
  const approvalsPath = [path.join(workDir, 'approvals.json'), path.join(ctx.runDir, 'approvals.json')].find((p) => fs.existsSync(p));
  const approvalsObj = approvalsPath ? JSON.parse(fs.readFileSync(approvalsPath, 'utf8')) : null;
  const targetStoryIds = stories.map((s) => getItemStoryId(s)).filter(Boolean);
  const integrity = verifyBatchIntegrity(data, ctx.audioDir, manifestObj, {
    expectedBatchId: batchId,
    expectedSession: sessionKey,
    requireAudio: true,
    requireApproval,
    approvals: approvalsObj,
    targetStoryIds
  });
  if (!integrity.ok) {
    throw new Error(
      `ID/Hash verification failed for batch_id=${batchId}: ` +
      `missing=[${integrity.missingIds.join(',')}] ` +
      `mismatch=[${integrity.mismatchIds.join(',')}] ` +
      `edited=[${integrity.editedIds.join(',')}] ` +
      `unapproved=[${integrity.unapprovedIds.join(',')}] | ` +
      integrity.errors.join('; ')
    );
  }
  if (slotLabelArg || slotKeyFilter) {
    console.log(`Rendering slot [${slotKeyFilter || resolvedSlotLabel}]: ${stories.length} items (theme=${themeColor || 'default'})`);
  }

  const slotsManifestPath = [path.join(ctx.runDir, 'slots_manifest.json'), path.join(workDir, 'slots_manifest.json')].find((p) => fs.existsSync(p));
  const slotsManifestObj = slotsManifestPath ? JSON.parse(fs.readFileSync(slotsManifestPath, 'utf8')) : (data.slotsManifest || null);
  const slotMetaObj = (slotsManifestObj && Array.isArray(slotsManifestObj.slots) && slotKeyFilter)
    ? (slotsManifestObj.slots.find((sl) => sl.slotKey === slotKeyFilter) || null)
    : null;
  const slotAudienceSegments = (slotMetaObj && slotMetaObj.audienceSegments)
    || (data.audienceSegments && slotKeyFilter ? data.audienceSegments[slotKeyFilter] : null)
    || null;

  const introDurationSec = Number(data.introDuration || 4);
  const { chromium } = require('playwright');
  const browser = await chromium.launch({ headless: true });
  const clipMp4s = [];

  let shutterClipMp4 = '';

  try {
    try {
    if (templateMode !== 'shorts' && stories.length > 1) {
      shutterClipMp4 = path.join(tempDir, 'clip-shutter.mp4');
      const bumperSlotLabel = stories[0]?.slotLabel || resolvedSlotLabel;
      const bumperTheme = themeColor || stories[0]?.slotThemeColor || '';
      await renderShutterTransitionClip(
        browser,
        htmlPath,
        bumperSlotLabel,
        {
          title: bumperSlotLabel,
          slotThemeColor: bumperTheme,
          templateMode,
          hideClock: true,
          introDuration: 0,
          clipDurationSec: 3,
          totalStories: stories.length,
          stories: [
            {
              ...stories[0],
              headline: 'अगली बड़ी खबर',
              bullets: [],
              points: [],
              marquee: stories.map((x) => x.headline).filter(Boolean).join('   ★   ')
            }
          ]
        },
        introMusicPath,
        tempDir,
        shutterClipMp4,
        0.65
      );
    }
    // 1) INTRO क्लिप (0 से introDurationSec — live template में)
    if (templateMode !== 'upload' && templateMode !== 'shorts') {
      console.log(`Rendering INTRO clip (${introDurationSec}s)...`);
      const { outWebm: introWebm, trimStartSec: introTrim } = await renderClip(
        browser,
        htmlPath,
        sessionTitle,
        {
          title: sessionTitle,
          hideClock: true,
          introDuration: introDurationSec + 1,
          clipDurationSec: introDurationSec,
          totalStories: stories.length,
          stories: [stories[0]]
        },
        tempDir,
        'clip-00-intro'
      );
      const introMp4 = path.join(tempDir, 'clip-00-intro.mp4');
      execFileSync(
        'ffmpeg',
        [
          '-y',
          '-ss', String(introTrim),
          '-i', introWebm,
          '-i', introMusicPath,
          '-t', String(introDurationSec),
          '-filter_complex', `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${introDurationSec},afade=t=out:st=${Math.max(0, introDurationSec - 0.8)}:d=0.8[a]`,
          '-map', '0:v:0', '-map', '[a]',
          '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-r', '30',
          '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k',
          '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2',
          introMp4
        ],
        { stdio: 'inherit' }
      );
      clipMp4s.push(introMp4);
    }

    // 2) हर खबर का अलग-अलग क्लिप (ठीक उसके ऑडियो की लंबाई जितना)
    for (let i = 0; i < stories.length; i++) {
      const s = stories[i];
      const sid = getItemStoryId(s);
      const resolvedReuseClip = s.clipPath ? path.resolve(workDir, s.clipPath) : '';
      if (s.reuseExistingClip && resolvedReuseClip && fs.existsSync(resolvedReuseClip)) {
        console.log(`Reusing existing clip ${i + 1}/${stories.length} -> "${resolvedReuseClip}"`);
        clipMp4s.push(resolvedReuseClip);
        continue;
      }
      const relAudioPath = s.audioFile ? path.resolve(workDir, s.audioFile) : '';
      const defaultAudioName = `${sid}.mp3`;
      const runAudioCandidate = path.join(ctx.audioDir, defaultAudioName);
      const voPath = (relAudioPath && fs.existsSync(relAudioPath))
        ? relAudioPath
        : (fs.existsSync(runAudioCandidate) ? runAudioCandidate : '');
      const exactVoSec = voPath && fs.existsSync(voPath) ? getAudioDurationSec(voPath) : 0;
      let voSec = exactVoSec > 0 ? exactVoSec : (Number(s.audioMs || 0) / 1000);
      let trimmedVoPath = voPath;
      if (voPath && fs.existsSync(voPath)) {
        trimmedVoPath = path.join(tempDir, `vo-trim-${i + 1}.mp3`);
        execFileSync(
          'ffmpeg',
          [
            '-y', '-i', voPath,
            '-af', 'areverse,silenceremove=start_periods=1:start_duration=0.12:start_threshold=-58dB,areverse,apad=pad_dur=0.15',
            '-ar', '44100', '-ac', '2', '-b:a', '192k',
            trimmedVoPath
          ],
          { stdio: 'ignore' }
        );
        const trimmedSec = getAudioDurationSec(trimmedVoPath);
        if (trimmedSec > 0) voSec = trimmedSec;
      }
      const clipSec = Number((voSec > 0 ? (voSec + 0.05) : Number(s.duration || 8)).toFixed(3));

      console.log(`Rendering Story ${i + 1}/${stories.length} (${clipSec}s) -> "${s.headline.slice(0, 40)}..."`);

      const imgsDir = path.join(tempDir, 'imgs');
      const { localImages, localVideos } = await downloadStoryMedia(s, imgsDir, `s${i + 1}`, workDir);
      const storyCopy = {
        ...s,
        images: localImages,
        duration: clipSec,
        audioMs: Math.round(clipSec * 1000),
        startMs: 0
      };
      const activeSlotLabel = s.slotLabel || resolvedSlotLabel;
      const activeTheme = themeColor || s.slotThemeColor || '';
      const scenePayloads = (localImages.length ? localImages : ['']).map((imgUrl, scIdx, arr) => ({
        slotLabel: activeSlotLabel,
        slotThemeColor: activeTheme,
        category: s.category || 'बड़ी खबर',
        location: s.location || 'बिहार-झारखंड',
        index: i + 1,
        total: stories.length,
        sceneIndex: scIdx + 1,
        sceneTotal: arr.length,
        headline: s.headline,
        image: imgUrl,
        bullets: s.bullets || [],
        points: Array.isArray(s.points) ? s.points : (Array.isArray(s.bullets) ? s.bullets.slice(0, 5) : []),
        summary: s.summary || s.anchorScript || s.impactValue || '',
        bottomText: s.bottomText || '',
        contextText: s.impactValue || s.location || 'ताज़ा क्षेत्रीय समाचार और प्रमुख विवरण',
        marquee: stories.map((x) => x.headline).filter(Boolean).join('   ★   ')
      }));

      const { outWebm: storyWebm, trimStartSec: storyTrim } = await renderClip(
        browser,
        htmlPath,
        activeSlotLabel,
        {
          title: activeSlotLabel,
          slotThemeColor: activeTheme,
          templateMode,
          scenePayloads,
          hideClock: true,
          introDuration: 0,
          clipDurationSec: clipSec,
          totalStories: stories.length,
          audienceSegments: slotAudienceSegments,
          stories: [storyCopy]
        },
        tempDir,
        `clip-${String(i + 1).padStart(2, '0')}`
      );

      const storyMp4 = path.join(ctx.clipsDir, `${sid || `story_${String(i + 1).padStart(2, '0')}`}.mp4`);
      const BGM_LEVELS = { aggressive: 0.14, normal: 0.10, emotional: 0.06 };
      const emotionKey = String(s.emotion || 'normal').trim().toLowerCase();
      const bgmVol = BGM_LEVELS[emotionKey] || BGM_LEVELS.normal;
      const fadeOutStart = Math.max(0, Number((clipSec - 0.5).toFixed(3)));

      const ffArgs = ['-y', '-ss', String(storyTrim), '-i', storyWebm];
      const hasWhoosh = fs.existsSync(whooshPath);
      if (trimmedVoPath && fs.existsSync(trimmedVoPath) && hasWhoosh) {
        ffArgs.push(
          '-i', trimmedVoPath,
          '-i', whooshPath,
          '-stream_loop', '-1', '-i', introMusicPath,
          '-filter_complex',
          `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${clipSec},asplit=2[vo_mix][vo_sc];` +
          `[2:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:1.2,volume=0.55[sfx];` +
          `[3:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${clipSec},volume=${bgmVol},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart}:d=0.5[bg_shaped];` +
          `[bg_shaped][vo_sc]sidechaincompress=threshold=0.025:ratio=8:attack=30:release=450[bg_ducked];` +
          `[vo_mix][sfx][bg_ducked]amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`
        );
      } else if (trimmedVoPath && fs.existsSync(trimmedVoPath)) {
        ffArgs.push(
          '-i', trimmedVoPath,
          '-stream_loop', '-1', '-i', introMusicPath,
          '-filter_complex',
          `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${clipSec},asplit=2[vo_mix][vo_sc];` +
          `[2:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${clipSec},volume=${bgmVol},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart}:d=0.5[bg_shaped];` +
          `[bg_shaped][vo_sc]sidechaincompress=threshold=0.025:ratio=8:attack=30:release=450[bg_ducked];` +
          `[vo_mix][bg_ducked]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`
        );
      } else {
        ffArgs.push(
          '-stream_loop', '-1', '-i', introMusicPath,
          '-filter_complex',
          `[1:a]aformat=sample_rates=44100:channel_layouts=stereo,atrim=0:${clipSec},volume=${bgmVol},afade=t=in:st=0:d=0.4,afade=t=out:st=${fadeOutStart}:d=0.5,alimiter=limit=0.95[aout]`
        );
      }
      ffArgs.push(
        '-map', '0:v:0', '-map', '[aout]',
        '-t', String(clipSec),
        '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-r', '30',
        '-g', '60', '-keyint_min', '60', '-sc_threshold', '0', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k',
        '-c:a', 'aac', '-b:a', '192k', '-ar', '44100', '-ac', '2',
        storyMp4
      );

      if (localVideos.length > 0 && templateMode !== 'shorts') {
        const vidRawMp4 = path.join(ctx.clipsDir, `${sid || `story_${String(i + 1).padStart(2, '0')}`}_base.mp4`);
        ffArgs[ffArgs.length - 1] = vidRawMp4;
        execFileSync('ffmpeg', ffArgs, { stdio: 'inherit' });
        const box = templateMode === 'upload' ? { x: 48, y: 144, w: 1180, h: 560 } : { x: 642, y: 170, w: 1230, h: 676 };
        const vidItem = localVideos[0];
        const vidInput = typeof vidItem === 'string' ? vidItem : vidItem.path;
        const vidCropFilter = buildVideoCropScaleFilter(box, typeof vidItem === 'object' ? vidItem.crop : null);
        execFileSync(
          'ffmpeg',
          [
            '-y', '-i', vidRawMp4, '-stream_loop', '-1', '-t', String(clipSec), '-i', vidInput,
            '-filter_complex', `[1:v]${vidCropFilter},fps=30,format=yuv420p[svid];[0:v][svid]overlay=${box.x}:${box.y}:shortest=1[vout]`,
            '-map', '[vout]', '-map', '0:a:0', '-t', String(clipSec),
            '-c:v', 'libx264', '-profile:v', 'high', '-level', '4.1', '-pix_fmt', 'yuv420p', '-r', '30',
            '-c:a', 'copy', storyMp4
          ],
          { stdio: 'inherit' }
        );
      } else {
        execFileSync('ffmpeg', ffArgs, { stdio: 'inherit' });
      }
      clipMp4s.push(storyMp4);
      if (shutterClipMp4 && i < stories.length - 1) {
        clipMp4s.push(shutterClipMp4);
      }
    }
  } finally {
    await browser.close();
  }

  console.log('Final playlist order:', clipMp4s.map((p) => path.basename(p)).join(' -> '));

  // 3) सभी क्लिप्स को एक साथ मर्ज करें
  const listFile = path.join(tempDir, 'concat.txt');
  const listContent = clipMp4s.map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
  fs.writeFileSync(listFile, listContent + '\n', 'utf8');

  console.log(`Merging ${clipMp4s.length} clips into ${outputMp4}...`);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listFile,
      '-map', '0:v:0',
      '-map', '0:a:0',
      '-c', 'copy',
      '-movflags', '+faststart',
      outputMp4
    ],
    { stdio: 'inherit' }
  );

  console.log(`[${formatIST()}] Successfully merged final video:`, outputMp4);
  } finally {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      console.log(`[Cleanup] Removed ${tempDir} (post-render temp files)`);
    }
  }
}

function verifySlotPhotosReady(stories = [], workDir = __dirname) {
  const missingIds = [];
  for (const s of stories) {
    if (!s || s.dropped) continue;
    const sid = getItemStoryId(s) || String(s.id || '');
    const imgs = Array.isArray(s.images) ? s.images.filter(Boolean) : [];
    const hasFile = imgs.some((img) => fs.existsSync(path.resolve(workDir, String(img))));
    if (!hasFile) missingIds.push(sid || '(unknown)');
  }
  return { ok: missingIds.length === 0, missingIds };
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { buildInnerBumperFfmpegArgs, buildShutterTransitionFfmpegArgs, generateShutterSlamWav, verifySlotPhotosReady, downloadStoryMedia, buildVideoCropScaleFilter };
