const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { MsEdgeTTS, OUTPUT_FORMAT } = require('msedge-tts');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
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
        if (wavOut !== rawOutFile) {
          fs.renameSync(wavOut, rawOutFile);
        }
        return true;
      }
    } catch (err) {
      console.warn(`[Local XTTS Fallback] ${err.message || err} -> falling back to default TTS`);
    } finally {
      if (fs.existsSync(tmpTxt)) fs.unlinkSync(tmpTxt);
      if (fs.existsSync(wavOut) && wavOut !== rawOutFile) {
        try { fs.unlinkSync(wavOut); } catch {}
      }
    }
  }

  const ttsUrl = (process.env.LOCAL_TTS_URL || 'http://127.0.0.1:8000/tts').trim();
  const model = (process.env.LOCAL_VOICE_MODEL || 'default').trim();
  try {
    const res = await fetch(ttsUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, language: 'hi', model, speaker_wav: speakerWav || undefined }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      console.warn(`[Local AI Voice Fallback] HTTP ${res.status} from ${ttsUrl} -> falling back to default TTS`);
      return false;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 2048) {
      console.warn(`[Local AI Voice Fallback] Empty audio (${buf.length}B) -> falling back to default TTS`);
      return false;
    }
    fs.writeFileSync(rawOutFile, buf);
    return true;
  } catch (err) {
    console.warn(`[Local AI Voice Fallback] ${err.message || err} -> falling back to default TTS`);
    return false;
  }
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

function splitChunks(text, maxLen = 170) {
  const words = text.split(/\s+/);
  const chunks = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > maxLen) {
      if (cur) chunks.push(cur.trim());
      cur = w;
    } else {
      cur = (cur + ' ' + w).trim();
    }
  }
  if (cur) chunks.push(cur.trim());
  return chunks;
}

async function synthesizeGoogleHindi(text, outFile, workDir) {
  const chunks = splitChunks(text, 170);
  const partFiles = [];
  for (let idx = 0; idx < chunks.length; idx++) {
    const url = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodeURIComponent(chunks[idx])}&tl=hi&client=tw-ob`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });
    if (!res.ok) throw new Error(`Google Hindi TTS HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const partPath = path.join(workDir, `_part_${idx}.mp3`);
    fs.writeFileSync(partPath, buf);
    partFiles.push(partPath);
  }
  if (partFiles.length === 1) {
    fs.renameSync(partFiles[0], outFile);
  } else {
    const listFile = path.join(workDir, '_concat.txt');
    fs.writeFileSync(listFile, partFiles.map((f) => `file '${f.replace(/'/g, "'\\''")}'`).join('\n'));
    execFileSync('ffmpeg', ['-y', '-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', outFile], { stdio: 'ignore' });
    fs.unlinkSync(listFile);
    partFiles.forEach((f) => fs.existsSync(f) && fs.unlinkSync(f));
  }
}

async function synthEdgeSegment(text, voice, prosody, outFile, audioDir) {
  const delays = [3000, 6000, 10000, 15000];
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      const tts = new MsEdgeTTS();
      await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
      const { audioFilePath } = await tts.toFile(audioDir, text, prosody);
      if (audioFilePath && audioFilePath !== outFile) {
        fs.renameSync(audioFilePath, outFile);
      }
      return true;
    } catch (e) {
      if (attempt < 5) await new Promise((r) => setTimeout(r, delays[attempt - 1] || 15000));
    }
  }
  return false;
}

const MASTERING_FILTER = [
  'atempo=1.07',
  'highpass=f=80',
  'equalizer=f=140:t=q:w=1.2:g=3.5',
  'equalizer=f=320:t=q:w=1.4:g=-1.8',
  'equalizer=f=3500:width_type=o:width=1.2:g=3.5',
  'acompressor=threshold=-20dB:ratio=4:attack=5:release=60:makeup=3',
  'alimiter=limit=0.92',
  'loudnorm=I=-14:TP=-1.5:LRA=7',
  'apad=pad_dur=0.25'
].join(',');

async function main() {
  const voiceArg = process.argv.find((a) => a.startsWith('--voice='));
  const voiceMode = voiceArg ? voiceArg.split('=')[1].toLowerCase() : 'madhur';

  const workDir = __dirname;
  const storiesPath = path.join(workDir, 'stories.json');
  const audioDir = path.join(workDir, 'audio');
  fs.mkdirSync(audioDir, { recursive: true });

  const data = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
  const stories = Array.isArray(data.stories) ? data.stories : [];
  if (!stories.length) throw new Error('No stories found in stories.json');

  const engineArg = process.argv.find((a) => a.startsWith('--voice-engine='));
  const voiceEngine = (engineArg ? engineArg.split('=')[1] : (process.env.VOICE_ENGINE || 'default')).toLowerCase();
  const storyArg = process.argv.find((a) => a.startsWith('--story='));
  const onlyStoryIdx = storyArg ? Number(storyArg.split('=')[1]) - 1 : -1;
  const forceRegen = process.argv.includes('--force');

  for (let i = 0; i < stories.length; i++) {
    if (onlyStoryIdx >= 0 && i !== onlyStoryIdx) continue;
    const story = stories[i];
    const outFile = path.join(audioDir, `story-${i + 1}.mp3`);
    const rawFile = path.join(audioDir, `_raw-${i + 1}.mp3`);

    const voice =
      voiceMode === 'swara'
        ? 'hi-IN-SwaraNeural'
        : voiceMode === 'alternate' && i % 2 === 1
          ? 'hi-IN-SwaraNeural'
          : 'hi-IN-MadhurNeural';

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

    let usedLabel = voice;
    if (!forceRegen && fs.existsSync(outFile) && fs.statSync(outFile).size > 5120) {
      usedLabel = 'cached';
    } else {
      const primaryText = anchorOnly || cleanHead;
      let localOk = false;
      if (voiceEngine === 'local') {
        localOk = await synthesizeLocalAiVoice(primaryText, rawFile);
        if (localOk) usedLabel = `local:${process.env.LOCAL_VOICE_MODEL || 'default'}`;
      }

      if (!localOk) {
        if (i > 0) await new Promise((r) => setTimeout(r, 2000));

        const headPart = path.join(audioDir, `_head-${i + 1}.mp3`);
        const bodyPart = path.join(audioDir, `_body-${i + 1}.mp3`);

        const headOk = await synthEdgeSegment(primaryText, voice, { rate: '+9%', pitch: '+0Hz' }, headPart, audioDir);
        if (!headOk) {
          throw new Error(`msedge-tts (${voice}) failed for story ${i + 1} after retries`);
        }

        if (!anchorOnly && extraBullets.length > 0) {
          const bodyText = extraBullets.join('। ');
          const bodyOk = await synthEdgeSegment(bodyText, voice, { rate: '+6%', pitch: '-2Hz' }, bodyPart, audioDir);
          if (bodyOk) {
            execFileSync(
              'ffmpeg',
              [
                '-y',
                '-i', headPart,
                '-i', bodyPart,
                '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[raw]',
                '-map', '[raw]',
                rawFile
              ],
              { stdio: 'ignore' }
            );
            fs.unlinkSync(headPart);
            fs.unlinkSync(bodyPart);
          } else {
            fs.renameSync(headPart, rawFile);
          }
        } else {
          fs.renameSync(headPart, rawFile);
        }
      }

      // Apply Broadcast Studio FFmpeg Mastering Chain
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
    story.audioFile = `audio/story-${i + 1}.mp3`;
    story.audioMs = exactMs;
    story.duration = Number((exactMs / 1000).toFixed(3));
    console.log(`Story ${i + 1} [${usedLabel} + Studio Master]: ${outFile} (${exactMs}ms -> slot ${story.duration}s)`);
  }

  fs.writeFileSync(storiesPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  console.log('Updated stories.json with studio-mastered TTS durations.');
}

main().catch((err) => {
  console.error('TTS ERROR:', err.message || err);
  process.exit(1);
});
