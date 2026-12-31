const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const WORK_DIR = __dirname;
const envPath = path.join(WORK_DIR, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
}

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

const queueDir = path.join(WORK_DIR, 'queue');
const pendingSwitchPath = path.join(queueDir, 'pending_switch.json');
const activeMetaPath = path.join(queueDir, 'active_bulletin_meta.json');
const activeBulletinPath = path.join(WORK_DIR, 'active_bulletin.mp4');
const fallbackBulletinPath = path.join(WORK_DIR, 'news-yatra-live-test.mp4');
let streamHealthy = false;

function checkPendingSwitch() {
  if (!fs.existsSync(pendingSwitchPath)) return false;
  try {
    const pending = JSON.parse(fs.readFileSync(pendingSwitchPath, 'utf8'));
    const nextLive = pending.liveFile || pending.bulletinPath;
    const targetMs = Number(pending.scheduledTimestampMs || 0);
    if (pending.scheduledTime === 'now' || Date.now() >= targetMs) {
      if (nextLive && fs.existsSync(nextLive)) {
        let prevLive = '';
        if (fs.existsSync(activeMetaPath)) {
          try { prevLive = JSON.parse(fs.readFileSync(activeMetaPath, 'utf8')).activeLiveFile || ''; } catch {}
        }
        fs.copyFileSync(nextLive, activeBulletinPath);
        fs.mkdirSync(queueDir, { recursive: true });
        fs.writeFileSync(
          activeMetaPath,
          JSON.stringify({ activeLiveFile: nextLive, switchedAtIst: formatIST() }, null, 2),
          'utf8'
        );
        fs.unlinkSync(pendingSwitchPath);
        console.log(
          `[${formatIST()}] SWITCHED active_bulletin.mp4 -> ${path.basename(nextLive)} (scheduled: ${pending.scheduledIst || pending.scheduledTime})`
        );
        if (prevLive && prevLive !== nextLive && fs.existsSync(prevLive) && streamHealthy) {
          fs.unlinkSync(prevLive);
          console.log(`[${formatIST()}] Auto-deleted previous live file: ${path.basename(prevLive)}`);
        }
        return true;
      }
    }
  } catch (err) {
    console.error(`[${formatIST()}] pending_switch.json error:`, err.message);
  }
  return false;
}

function buildLiveOverlayFilter() {
  // Real-time IST hourly banner + live clock + reload=1 live ticker overlay (TZ=IST-5:30)
  const hrFmt = process.platform === 'win32' ? '%#I' : '%-I';
  const tickerFile = path.join(WORK_DIR, 'ticker.txt').replace(/\\/g, '/').replace(/^([A-Za-z]):/, '$1\\:');
  return [
    `drawtext=fontfile='C\\:/Windows/Fonts/NirmalaB.ttf':expansion=strftime:text='${hrFmt} बजे तक की बड़ी खबरें':x=(w-text_w)/2:y=22:fontsize=34:fontcolor=0xFACC15:box=1:boxcolor=0x061838@0.92:boxborderw=10`,
    "drawtext=fontfile='C\\:/Windows/Fonts/arialbd.ttf':expansion=strftime:text='LIVE  |  %d %b %Y  |  %I\\:%M\\:%S %p IST':x=42:y=122:fontsize=22:fontcolor=white:box=1:boxcolor=0x061838@0.92:boxborderw=8",
    `drawtext=fontfile='C\\:/Windows/Fonts/NirmalaB.ttf':textfile='${tickerFile}':reload=1:x=240:y=h-44:fontsize=24:fontcolor=white:box=1:boxcolor=0x061838@1.0:boxborderw=10`
  ].join(',');
}

function runTestOverlay() {
  const src = fs.existsSync(activeBulletinPath) ? activeBulletinPath : fallbackBulletinPath;
  if (!fs.existsSync(src)) {
    throw new Error('No bulletin MP4 found for --test-overlay');
  }
  const testOut = path.join(WORK_DIR, 'test-live-overlay.mp4');
  console.log(`[${formatIST()}] Testing real-time IST drawtext overlay -> ${testOut}`);
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-i', src,
      '-t', '4',
      '-vf', buildLiveOverlayFilter(),
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      testOut
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, TZ: 'IST-5:30' }
    }
  );
  console.log(`[${formatIST()}] Verified live IST overlay clip: ${testOut}`);
}

function startLiveLoop() {
  if (!fs.existsSync(activeBulletinPath) && fs.existsSync(fallbackBulletinPath)) {
    fs.copyFileSync(fallbackBulletinPath, activeBulletinPath);
  }
  checkPendingSwitch();
  setInterval(checkPendingSwitch, 5000);

  const rtmpUrl = (process.env.YOUTUBE_STREAM_URL || process.env.YOUTUBE_RTMP_URL || '').trim();
  const streamKey = (process.env.YOUTUBE_STREAM_KEY || '').trim();
  if (!rtmpUrl || !streamKey) {
    console.log(`[${formatIST()}] YOUTUBE_STREAM_URL / YOUTUBE_STREAM_KEY not set; watching pending_switch.json in standby.`);
    return;
  }

  const tickerFile = path.join(WORK_DIR, 'ticker.txt');
  if (!fs.existsSync(tickerFile)) {
    fs.writeFileSync(tickerFile, 'News Yatra बिहार-झारखंड — ताज़ा बड़ी खबरें\n', 'utf8');
  }
  const tickerProc = spawn(process.execPath, [path.join(WORK_DIR, 'ticker-updater.js'), '--watch'], {
    cwd: WORK_DIR,
    stdio: 'inherit'
  });

  const target = `${rtmpUrl.replace(/\/$/, '')}/${streamKey}`;
  console.log(`[${formatIST()}] Starting YouTube Live FFmpeg stream with TZ=Asia/Kolkata drawtext overlay...`);
  const ff = spawn(
    'ffmpeg',
    [
      '-re',
      '-stream_loop', '-1',
      '-i', activeBulletinPath,
      '-vf', buildLiveOverlayFilter(),
      '-c:v', 'libx264', '-preset', 'veryfast', '-b:v', '4500k', '-maxrate', '4500k', '-bufsize', '9000k', '-pix_fmt', 'yuv420p', '-g', '60',
      '-c:a', 'aac', '-b:a', '192k', '-ar', '44100',
      '-f', 'flv', target
    ],
    {
      stdio: 'inherit',
      env: { ...process.env, TZ: 'IST-5:30' }
    }
  );
  streamHealthy = true;
  ff.on('close', (code) => {
    streamHealthy = false;
    try { tickerProc.kill('SIGTERM'); } catch {}
    console.log(`[${formatIST()}] YouTube Live FFmpeg exited with code ${code}`);
  });
}

if (require.main === module) {
  if (process.argv.includes('--test-overlay')) {
    runTestOverlay();
  } else {
    startLiveLoop();
  }
}

module.exports = { formatIST, checkPendingSwitch, buildLiveOverlayFilter };
