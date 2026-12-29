const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function normText(v) {
  return String(v || '').replace(/\s+/g, ' ').trim();
}

function computeScriptHash(item) {
  const payload = {
    headline: normText(item?.headline),
    script: normText(item?.anchorScript || item?.script || item?.tts_text || ''),
    points: Array.isArray(item?.points) ? item.points.map(normText) : []
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function computeFileHash(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeStoryId(kind, seed, batchId, index = 0) {
  const prefix = kind === 'short' ? 'sh' : 'st';
  const digest = crypto
    .createHash('sha1')
    .update(`${prefix}|${batchId || ''}|${seed || ''}|${index}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `${prefix}_${digest}`;
}

function getItemStoryId(item) {
  const sid = String(item?.story_id || '').trim();
  if (sid && !/^\d+$/.test(sid)) return sid;
  const id = String(item?.id || '').trim();
  if (id && !/^\d+$/.test(id)) return id;
  return '';
}

function buildManifest(storiesData, existingManifest = null) {
  const batchId = String(storiesData?.batch_id || '').trim();
  if (!batchId) throw new Error('buildManifest: batch_id is required');
  const session = String(storiesData?.session || '').trim();
  if (!session) throw new Error('buildManifest: session is required');

  const prevItems = (existingManifest && existingManifest.batch_id === batchId && existingManifest.items) || {};
  const items = {};

  for (const st of storiesData.stories || []) {
    const sid = getItemStoryId(st);
    if (!sid) throw new Error(`buildManifest: missing permanent story_id on story "${st?.headline || ''}"`);
    const scriptHash = computeScriptHash(st);
    const prev = prevItems[sid];
    const scriptChanged = Boolean(prev && prev.script_hash && prev.script_hash !== scriptHash);
    items[sid] = {
      story_id: sid,
      kind: 'story',
      slotKey: String(st.slotKey || ''),
      script_hash: scriptHash,
      audio_hash: scriptChanged ? null : (prev?.audio_hash || null),
      status: scriptChanged ? 'invalidated' : (prev?.status || 'drafted')
    };
  }

  for (const sh of storiesData.shorts || []) {
    const sid = getItemStoryId(sh);
    if (!sid) throw new Error(`buildManifest: missing permanent story_id on short "${sh?.headline || ''}"`);
    const scriptHash = computeScriptHash(sh);
    const prev = prevItems[sid];
    const scriptChanged = Boolean(prev && prev.script_hash && prev.script_hash !== scriptHash);
    items[sid] = {
      story_id: sid,
      kind: 'short',
      slotKey: 'shorts',
      script_hash: scriptHash,
      audio_hash: scriptChanged ? null : (prev?.audio_hash || null),
      status: scriptChanged ? 'invalidated' : (prev?.status || 'drafted')
    };
  }

  return {
    batch_id: batchId,
    istDate: String(storiesData.istDate || ''),
    session,
    createdAt: existingManifest?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    items
  };
}

function verifyBatchIntegrity(storiesData, audioDir, manifest, options = {}) {
  const {
    expectedBatchId = '',
    expectedSession = '',
    requireAudio = false,
    requireApproval = false,
    approvals = null,
    targetStoryIds = null
  } = options;

  const missingIds = [];
  const mismatchIds = [];
  const editedIds = [];
  const unapprovedIds = [];
  const errors = [];

  const actualBatchId = String(storiesData?.batch_id || '').trim();
  const actualSession = String(storiesData?.session || '').trim();

  if (!actualBatchId) errors.push('missing_batch_id');
  if (!actualSession) errors.push('missing_session');
  if (expectedBatchId && actualBatchId !== expectedBatchId) {
    mismatchIds.push(`batch_id:${actualBatchId || 'empty'}!=${expectedBatchId}`);
    errors.push(`batch_id mismatch: got "${actualBatchId}", expected "${expectedBatchId}"`);
  }
  if (expectedSession && actualSession !== expectedSession) {
    mismatchIds.push(`session:${actualSession || 'empty'}!=${expectedSession}`);
    errors.push(`session mismatch: got "${actualSession}", expected "${expectedSession}"`);
  }

  const m = manifest || storiesData?.manifest;
  if (!m || !m.items || typeof m.items !== 'object') {
    errors.push('missing_manifest');
  } else {
    if (actualBatchId && m.batch_id !== actualBatchId) {
      mismatchIds.push(`manifest.batch_id:${m.batch_id}!=${actualBatchId}`);
      errors.push(`manifest batch_id mismatch: got "${m.batch_id}", expected "${actualBatchId}"`);
    }
    if (actualSession && m.session && m.session !== actualSession) {
      mismatchIds.push(`manifest.session:${m.session}!=${actualSession}`);
      errors.push(`manifest session mismatch: got "${m.session}", expected "${actualSession}"`);
    }
  }

  const allItems = [
    ...(storiesData?.stories || []).map((x) => ({ kind: 'story', item: x })),
    ...(storiesData?.shorts || []).map((x) => ({ kind: 'short', item: x }))
  ];

  const filterSet = Array.isArray(targetStoryIds) && targetStoryIds.length
    ? new Set(targetStoryIds.map(String))
    : null;

  for (const { kind, item } of allItems) {
    const sid = getItemStoryId(item);
    if (!sid) {
      missingIds.push(`missing_story_id(${kind}:${item?.headline || 'unknown'})`);
      errors.push(`Missing permanent story_id on ${kind}`);
      continue;
    }
    if (filterSet && !filterSet.has(sid)) continue;

    const entry = m?.items?.[sid];
    if (!entry) {
      missingIds.push(`manifest:${sid}`);
      errors.push(`Manifest missing story_id=${sid}`);
      continue;
    }
    if (entry.status === 'invalidated') {
      editedIds.push(sid);
      errors.push(`Manifest invalidated for ${sid} (script changed)`);
    }
    const curScriptHash = computeScriptHash(item);
    if (entry.script_hash !== curScriptHash) {
      editedIds.push(sid);
      errors.push(`Script edited for ${sid}: hash ${curScriptHash.slice(0, 12)} != manifest ${String(entry.script_hash || '').slice(0, 12)}`);
    }

    if (requireAudio) {
      const mp3Path = path.join(audioDir || '', `${sid}.mp3`);
      if (!fs.existsSync(mp3Path) || fs.statSync(mp3Path).size <= 5120) {
        missingIds.push(`audio:${sid}.mp3`);
        errors.push(`Missing or invalid audio file: ${sid}.mp3`);
      } else if (entry.audio_hash) {
        const curAudioHash = computeFileHash(mp3Path);
        if (curAudioHash !== entry.audio_hash) {
          mismatchIds.push(`audio_hash:${sid}`);
          errors.push(`Audio hash mismatch for ${sid}.mp3`);
        }
      } else {
        mismatchIds.push(`audio_hash_missing:${sid}`);
        errors.push(`Manifest missing audio_hash for ${sid}`);
      }
    }

    if (requireApproval) {
      const slotApprovals = approvals?.slotApprovals || {};
      const storyApprovals = approvals?.storyApprovals || {};
      const shortApprovals = approvals?.shortApprovals || {};
      let app = null;
      if (kind === 'short') {
        app = shortApprovals[sid] || null;
      } else {
        app = storyApprovals[sid] || (item.slotKey ? slotApprovals[item.slotKey] : null);
      }
      if (!app || app.status !== 'approved') {
        unapprovedIds.push(sid);
        errors.push(`Not approved: ${sid}`);
      } else {
        if (app.batch_id && app.batch_id !== actualBatchId) {
          mismatchIds.push(`approval_batch:${sid}`);
          errors.push(`Approval batch_id mismatch for ${sid}`);
        }
        if (app.script_hash && app.script_hash !== curScriptHash) {
          editedIds.push(sid);
          errors.push(`Approval invalidated (script edited) for ${sid}`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0 && missingIds.length === 0 && mismatchIds.length === 0 && editedIds.length === 0 && unapprovedIds.length === 0,
    batch_id: actualBatchId,
    session: actualSession,
    missingIds: [...new Set(missingIds)],
    mismatchIds: [...new Set(mismatchIds)],
    editedIds: [...new Set(editedIds)],
    unapprovedIds: [...new Set(unapprovedIds)],
    errors
  };
}

module.exports = {
  normText,
  computeScriptHash,
  computeFileHash,
  makeStoryId,
  getItemStoryId,
  buildManifest,
  verifyBatchIntegrity
};
