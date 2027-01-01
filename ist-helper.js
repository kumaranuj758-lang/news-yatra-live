const path = require('path');

const SESSIONS = {
  daily: 'आज की बड़ी खबरें',
  round1: 'राउंड 1 (सुबह विशेष + मॉर्निंग + नौकरी/लोकल)',
  round2: 'राउंड 2 (दोपहर + ट्रेंडिंग व टेक)',
  round3: 'राउंड 3 (प्राइम टाइम + रात्रि रीकैप)',
  morning: 'सुबह की फटाफट खबरें',
  afternoon: '12:00 बजे की फटाफट खबरें',
  evening: '6:00 बजे की फटाफट खबरें'
};

function getISTDateStr(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(date);
}

function getTargetShowDateIST(roundNum = 0, date = new Date()) {
  const istHour = Number(
    date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false })
  );
  const baseIst = getISTDateStr(date);
  if (Number(roundNum) === 1 && istHour >= 16) {
    const nextDay = new Date(Date.parse(`${baseIst}T12:00:00+05:30`) + 24 * 3600 * 1000);
    return getISTDateStr(nextDay);
  }
  return baseIst;
}

function getSessionFromIST(mode = 'render', date = new Date()) {
  const istHour = Number(
    date.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false })
  );
  if (mode === 'fetch') {
    if (istHour >= 4 && istHour < 10) return 'morning';
    if (istHour >= 10 && istHour < 16) return 'afternoon';
    return 'evening';
  }
  if (istHour >= 6 && istHour < 12) return 'morning';
  if (istHour >= 12 && istHour < 18) return 'afternoon';
  return 'evening';
}

function formatIST(date = new Date()) {
  return (
    date.toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true
    }) + ' IST'
  );
}

function resolveRunContext(workDir, argv = process.argv, mode = 'render') {
  const sessionArg = argv.find((a) => a.startsWith('--session='));
  const reqSession = sessionArg ? sessionArg.split('=')[1].trim().toLowerCase() : '';
  const session = SESSIONS[reqSession] ? reqSession : getSessionFromIST(mode);

  const dateArg = argv.find((a) => a.startsWith('--date='));
  const roundArg = argv.find((a) => a.startsWith('--round='));
  const roundNum = roundArg ? Number(roundArg.split('=')[1]) || 0 : (session === 'round1' ? 1 : 0);
  const istDate = dateArg ? dateArg.split('=')[1].trim() : (mode === 'fetch' ? getTargetShowDateIST(roundNum) : getISTDateStr());

  const batchArg = argv.find((a) => a.startsWith('--batch-id='));
  const batchId = batchArg ? batchArg.split('=')[1].trim() : String(process.env.BATCH_ID || '').trim();

  const runFolder = batchId || `${istDate}_${session}`;
  const runDir = path.join(workDir, 'output', runFolder);
  const audioDir = path.join(runDir, 'audio');
  const clipsDir = path.join(runDir, 'clips');
  const uploadMp4 = path.join(runDir, `upload_${runFolder}.mp4`);
  const liveMp4 = path.join(runDir, `live_${runFolder}.mp4`);

  return {
    batchId,
    istDate,
    session,
    sessionTitle: SESSIONS[session],
    runFolder,
    runDir,
    audioDir,
    clipsDir,
    uploadMp4,
    liveMp4
  };
}

module.exports = {
  SESSIONS,
  getISTDateStr,
  getTargetShowDateIST,
  getSessionFromIST,
  formatIST,
  resolveRunContext
};
