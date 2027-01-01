const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { resolveRunContext, getTargetShowDateIST } = require('./ist-helper');

const HINDI_MONTHS = [
  'जनवरी', 'फ़रवरी', 'मार्च', 'अप्रैल', 'मई', 'जून',
  'जुलाई', 'अगस्त', 'सितंबर', 'अक्टूबर', 'नवंबर', 'दिसंबर'
];

function formatHindiDateIST(input) {
  if (!input) return '';
  let d;
  if (input instanceof Date) {
    d = input;
  } else if (typeof input === 'number') {
    d = new Date(input);
  } else {
    const raw = String(input).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      d = new Date(`${raw}T06:00:00+05:30`);
    } else {
      d = new Date(raw);
    }
  }
  if (!d || Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);
  const year = parts.find((p) => p.type === 'year')?.value || '';
  const monthIdx = Number(parts.find((p) => p.type === 'month')?.value || '1') - 1;
  const day = Number(parts.find((p) => p.type === 'day')?.value || '1');
  const monthName = HINDI_MONTHS[monthIdx] || '';
  return day && monthName && year ? `${day} ${monthName} ${year}` : '';
}

function sanitizeScriptDates(script = '', options = {}) {
  let out = String(script || '');
  const showDateIst = String(options.showDateIst || '').trim();
  const targetYear = Number(options.targetYear || 0) || Number((showDateIst.match(/\b(20\d{2})\b/) || [])[1] || 0);
  out = out.replace(/\b(20\d{2}-\d{2}-\d{2})T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z?\b/gi, (_, isoDate) => {
    return formatHindiDateIST(isoDate) || showDateIst || isoDate;
  });
  out = out.replace(/\b(20\d{2}-\d{2}-\d{2})\b/g, (isoDate) => formatHindiDateIST(isoDate) || isoDate);
  out = out.replace(/\b(?:UTC|GMT)\b/gi, ' ').replace(/\s{2,}/g, ' ').trim();
  if (targetYear >= 2026) {
    out = out.replace(/\b(202[0-4])\b/g, String(targetYear));
  }
  return out;
}
const { makeStoryId, buildManifest, getItemStoryId } = require('./batch-manifest');
const { notifyTelegram } = require('./telegram-helper');

// Load .env if present
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '').trim();
    }
  }
}

const GEMINI_KEYS = Array.from(
  new Set(
    (process.env.GEMINI_API_KEYS || process.env.GEMINI_API_KEY || '')
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean)
  )
);
let geminiKeyIdx = 0;
let geminiExhausted = false;
let lastGeminiCallAt = 0;
const GEMINI_PACING_MS = 4500;
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-flash-latest'];
const activeGeminiModels = [...GEMINI_MODELS];
const GROQ_MODEL = 'llama-3.3-70b-versatile';
let groqModelsCache = null;

async function getGroqChatModels(groqKey) {
  if (Array.isArray(groqModelsCache) && groqModelsCache.length) return groqModelsCache;
  try {
    const res = await fetch('https://api.groq.com/openai/v1/models', {
      headers: { Authorization: `Bearer ${groqKey}` },
      signal: AbortSignal.timeout(10000)
    });
    if (res.ok) {
      const json = await res.json();
      const raw = (json?.data || [])
        .filter((m) => m && m.id && m.active !== false)
        .map((m) => String(m.id))
        .filter((id) => !/whisper|tts|playai|guard|safeguard|embed|orpheus|allam/i.test(id));
      const score = (id) => {
        const l = id.toLowerCase();
        if (l === GROQ_MODEL) return 100;
        if (/llama-3\.3|70b|120b|qwen|deepseek|llama-4|gpt-oss/.test(l)) return 80;
        if (/mixtral|gemma|llama/.test(l)) return 60;
        return 40;
      };
      raw.sort((a, b) => score(b) - score(a));
      if (raw.length) {
        groqModelsCache = raw;
        console.log(`[Groq Models] Cached ${raw.length} chat model(s): ${raw.slice(0, 5).join(', ')}`);
        return groqModelsCache;
      }
    }
  } catch (e) {
    console.warn('[Groq Models] Discovery error:', e.message || e);
  }
  groqModelsCache = ['llama-3.1-8b-instant', GROQ_MODEL];
  return groqModelsCache;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastGroqCallAt = 0;
const GROQ_PACING_MS = 3500;
const groqModelCooldownUntil = new Map();
let totalLlmCalls = 0;
let geminiLlmCalls = 0;
let groqLlmCalls = 0;

async function callGroqSingle(groqKey, modelId, prompt, wantsJson, timeoutMs) {
  const elapsed = Date.now() - lastGroqCallAt;
  if (lastGroqCallAt > 0 && elapsed < GROQ_PACING_MS) {
    await sleep(GROQ_PACING_MS - elapsed);
  }
  const payload = {
    model: modelId,
    messages: [{ role: 'user', content: prompt }],
    temperature: 0.1
  };
  if (wantsJson) payload.response_format = { type: 'json_object' };
  lastGroqCallAt = Date.now();
  totalLlmCalls++;
  groqLlmCalls++;
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${groqKey}`
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) {
      const errTxt = (await res.text()).slice(0, 140);
      console.warn(`[Groq Fallback] HTTP ${res.status} (${modelId}): ${errTxt}`);
      if (res.status === 404 && Array.isArray(groqModelsCache)) {
        groqModelsCache = groqModelsCache.filter((m) => m !== modelId);
      } else if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'));
        const coolSec = Number.isFinite(ra) && ra > 0 ? Math.min(60, Math.max(5, ra)) : 20;
        groqModelCooldownUntil.set(modelId, Date.now() + coolSec * 1000);
      }
      return { ok: false, status: res.status };
    }
    const json = await res.json();
    const text = json?.choices?.[0]?.message?.content || '';
    if (!text) return { ok: false, status: 500 };
    console.log(`[Groq Fallback] Succeeded using ${modelId}`);
    return {
      ok: true,
      result: {
        ok: true,
        status: 200,
        data: { candidates: [{ content: { parts: [{ text }] } }] }
      }
    };
  } catch (e) {
    console.warn(`[Groq Fallback] Error (${modelId}):`, e.message || e);
    return { ok: false, status: 0 };
  }
}

async function callGroqFallback(bodyObj, timeoutMs = 20000) {
  const groqKey = (process.env.GROQ_API_KEY || '').trim();
  if (!groqKey) return null;
  const rawPrompt = bodyObj?.contents?.[0]?.parts?.[0]?.text || '';
  if (!rawPrompt) return null;
  const prompt = rawPrompt.length > 6000 ? rawPrompt.slice(0, 6000) : rawPrompt;
  const wantsJson = bodyObj?.generationConfig?.responseMimeType === 'application/json';
  const models = await getGroqChatModels(groqKey);
  const now = Date.now();
  const ready = models.filter((m) => (groqModelCooldownUntil.get(m) || 0) <= now);
  let saw429 = false;

  for (let i = 0; i < Math.min(4, ready.length); i++) {
    const attempt = await callGroqSingle(groqKey, ready[i], prompt, wantsJson, timeoutMs);
    if (attempt.ok) return attempt.result;
    if (attempt.status === 429) saw429 = true;
  }

  if ((ready.length === 0 || saw429) && models.length > 0) {
    const sorted = [...models].sort((a, b) => (groqModelCooldownUntil.get(a) || 0) - (groqModelCooldownUntil.get(b) || 0));
    const earliestUntil = groqModelCooldownUntil.get(sorted[0]) || 0;
    const remMs = earliestUntil > Date.now() ? earliestUntil - Date.now() : 25000;
    const waitMs = Math.min(60000, Math.max(25000, remMs));
    console.warn(`[Groq Cooldown] All tried models rate-limited; waiting ${waitMs}ms before 1 retry...`);
    await sleep(waitMs);
    const retry = await callGroqSingle(groqKey, sorted[0], prompt, wantsJson, timeoutMs);
    if (retry.ok) return retry.result;
  }
  return null;
}

let consecutiveGemini503Calls = 0;
let geminiCooldownUntil = 0;
const GEMINI_503_COOLDOWN_MS = 10 * 60 * 1000;

async function callGemini(bodyObj, timeoutMs = 15000) {
  const hasGroqKey = Boolean((process.env.GROQ_API_KEY || '').trim());
  if (Date.now() < geminiCooldownUntil) {
    if (hasGroqKey) {
      const groqRes = await callGroqFallback(bodyObj, timeoutMs);
      if (groqRes) return groqRes;
    }
    return { ok: false, status: 503, errMsg: 'Gemini 503 cooldown active' };
  }
  if (!GEMINI_KEYS.length) {
    const groqRes = await callGroqFallback(bodyObj, timeoutMs);
    if (groqRes) return groqRes;
    return { ok: false, status: 0, errMsg: 'GEMINI_API_KEY(S) missing' };
  }
  if (geminiExhausted) {
    const groqRes = await callGroqFallback(bodyObj, timeoutMs);
    if (groqRes) return groqRes;
    return { ok: false, status: 429, errMsg: 'All Gemini keys exhausted (circuit breaker)' };
  }

  const backoffMs = [800, 1500, 2500];
  const maxAttempts = Math.min(4, Math.max(2, GEMINI_KEYS.length + activeGeminiModels.length));
  let lastStatus = 0;
  let lastErr = '';
  let consecutive429 = 0;
  let modelIdx = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const elapsed = Date.now() - lastGeminiCallAt;
    if (lastGeminiCallAt > 0 && elapsed < GEMINI_PACING_MS) {
      await new Promise((r) => setTimeout(r, GEMINI_PACING_MS - elapsed));
    }
    const keyIdx = geminiKeyIdx;
    geminiKeyIdx = (keyIdx + 1) % GEMINI_KEYS.length; // round-robin across keys
    const key = GEMINI_KEYS[keyIdx];
    const pool = activeGeminiModels.length ? activeGeminiModels : GEMINI_MODELS;
    const modelName = pool[modelIdx % pool.length];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${key}`;
    lastGeminiCallAt = Date.now();
    totalLlmCalls++;
    geminiLlmCalls++;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
        consecutiveGemini503Calls = 0;
        const data = await res.json();
        return { ok: true, status: 200, data };
      }
      lastStatus = res.status;
      lastErr = `HTTP ${res.status} (${modelName}): ${(await res.text()).slice(0, 140)}`;
      if (res.status === 429) {
        consecutive429++;
        console.warn(`[Gemini 429] Key #${keyIdx + 1}/${GEMINI_KEYS.length} (${modelName}) rate-limited; rotating...`);
        if (consecutive429 >= maxAttempts) {
          geminiExhausted = true;
          console.error('[Gemini Circuit Breaker] All keys exhausted on HTTP 429. Falling back to RSS.');
          break;
        }
        await new Promise((r) => setTimeout(r, backoffMs[Math.min(attempt, backoffMs.length - 1)]));
        continue;
      }
      if (res.status === 503) {
        consecutiveGemini503Calls++;
        if (consecutiveGemini503Calls >= 2) {
          geminiCooldownUntil = Date.now() + GEMINI_503_COOLDOWN_MS;
          console.warn(
            hasGroqKey
              ? '[Gemini Cooldown] Switching to Groq for 10m...'
              : '[Gemini Cooldown] 2 consecutive 503s (GROQ_API_KEY not set); pausing Gemini retries for 10m.'
          );
          break;
        }
      } else {
        consecutiveGemini503Calls = 0;
      }
      if ((res.status === 503 || res.status === 500 || res.status === 404) && attempt + 1 < maxAttempts) {
        if (res.status === 404 && activeGeminiModels.length > 1) {
          const dropIdx = activeGeminiModels.indexOf(modelName);
          if (dropIdx >= 0) activeGeminiModels.splice(dropIdx, 1);
        } else {
          modelIdx++;
        }
        const waitMs = backoffMs[Math.min(attempt, backoffMs.length - 1)];
        console.warn(`[Gemini ${res.status}] (${modelName}) Failing over to next model/key in ${waitMs}ms...`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      const groqRes = await callGroqFallback(bodyObj, timeoutMs);
      if (groqRes) return groqRes;
      return { ok: false, status: lastStatus, errMsg: lastErr };
    } catch (e) {
      lastErr = e.message || String(e);
      modelIdx++;
      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, backoffMs[Math.min(attempt, backoffMs.length - 1)]));
        continue;
      }
      const groqRes = await callGroqFallback(bodyObj, timeoutMs);
      if (groqRes) return groqRes;
      return { ok: false, status: lastStatus || 0, errMsg: lastErr };
    }
  }
  if (lastStatus === 503) {
    consecutiveGemini503Calls++;
    if (hasGroqKey && consecutiveGemini503Calls >= 2) {
      geminiCooldownUntil = Date.now() + GEMINI_503_COOLDOWN_MS;
      console.warn('[Gemini Cooldown] 2 consecutive HTTP 503 calls; routing directly to Groq for 10 minutes.');
    }
  } else {
    consecutiveGemini503Calls = 0;
  }
  const groqRes = await callGroqFallback(bodyObj, timeoutMs);
  if (groqRes) return groqRes;
  return { ok: false, status: lastStatus || 429, errMsg: lastErr || 'All Gemini keys exhausted' };
}

const GOOGLE_API_KEY = process.env.GOOGLE_API_KEY || '';
const GOOGLE_CSE_CX = process.env.GOOGLE_CSE_CX || '';

const SESSIONS = {
  daily: 'ताज़ा बड़ी खबरें',
  morning: 'सुबह की फटाफट खबरें',
  afternoon: '12:00 बजे की फटाफट खबरें',
  evening: '6:00 बजे की फटाफट खबरें'
};

function getSessionFromIST() {
  const istHour = Number(
    new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', hour12: false })
  );
  if (istHour >= 4 && istHour < 10) return 'morning';
  if (istHour >= 10 && istHour < 16) return 'afternoon';
  return 'evening';
}

function decodeHtml(str = '') {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z0-9#]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(xml, tag) {
  const m = xml.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? decodeHtml(m[1]) : '';
}

function extractImage(itemXml) {
  const mediaMatch =
    itemXml.match(/<media:content[^>]+url=["']([^"']+)["']/i) ||
    itemXml.match(/<enclosure[^>]+url=["']([^"']+)["']/i);
  if (mediaMatch && mediaMatch[1].startsWith('http')) return mediaMatch[1];
  const imgMatch = itemXml.match(/<img[^>]+src=["']([^"']+)["']/i);
  if (imgMatch && imgMatch[1].startsWith('http')) return imgMatch[1];
  return '';
}

const PUBLISHER_NAMES = [
  'Amar Ujala', 'Dainik Jagran', 'Jagran', 'Prabhat Khabar', 'ETV Bharat',
  'Dainik Bhaskar', 'Live Hindustan', 'Hindustan', 'News18', 'Zee News',
  'Aaj Tak', 'ABP News', 'NDTV', 'PIB', 'Navbharat Live', 'Navbharat Times',
  'News Track', 'OneIndia', 'India TV', 'Times Now', 'TV9 Bharatvarsh', 'BBC News',
  'inextlive', 'Hindi'
];

function stripPublisher(str = '') {
  let out = str
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/Comprehensive up-to-date news coverage,?\s*aggregated from sources all over the world by Google News\.?/gi, ' ')
    .replace(/aggregated from sources all over the world by Google News\.?/gi, ' ')
    .replace(/Comprehensive up-to-date news coverage\.?/gi, ' ');
  for (const name of PUBLISHER_NAMES) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\s*[-|–—:]?\\s*\\b${escaped}\\b\\s*`, 'gi'), ' ');
  }
  return out.replace(/\s+/g, ' ').replace(/[-|–—]+$/g, '').trim();
}

function isSimilarTopic(a = '', b = '') {
  const words = (s) => new Set(s.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/).filter((w) => w.length >= 3));
  const wa = words(a);
  const wb = words(b);
  if (!wa.size || !wb.size) return false;
  let common = 0;
  for (const w of wa) if (wb.has(w)) common++;
  return common / Math.min(wa.size, wb.size) >= 0.45;
}

// वॉटरमार्क / लोगो / टेक्स्ट / पोस्टर / बैनर / स्टॉक साइट्स ब्लॉक लिस्ट
const BLOCKED_DOMAINS = [
  'gettyimages', 'shutterstock', 'alamy', 'istockphoto', 'dreamstime', 'photobank',
  '123rf', 'depositphotos', 'vecteezy', 'freepik', 'adobestock', 'stock.adobe',
  'ftcdn', 'jagranjosh', 'watermark', 'logo', 'vector', 'clipart', 'icon',
  'thumbnail', 'pinterest', 'poster', 'banner', 'infographic', 'quote',
  'meme', 'text', 'graphic', 'template', 'holiday', 'calendar',
  'erail.in', 'ytimg.com', 'webdunia.com', 'jagranimages.com', 'zeenews.india.com', 'newsnationtv.com'
];

const ENTITY_MAP = [
  ['रांची स्टेशन', 'Ranchi Junction railway station Indian Railways'],
  ['धनबाद स्टेशन', 'Dhanbad Junction railway station Indian Railways'],
  ['आरपीएफ', 'Indian Railways RPF railway station platform'],
  ['RPF', 'Indian Railways RPF railway station platform'],
  ['बिहार विधानसभा', 'Bihar Vidhan Sabha building Patna'],
  ['पटना स्टेशन', 'Patna Junction railway station Indian Railways'],
  ['नीतीश कुमार', 'Nitish Kumar Bihar CM'],
  ['झारखंड विधानसभा', 'Jharkhand Vidhan Sabha building Ranchi'],
  ['विधानसभा', 'Bihar Jharkhand Vidhan Sabha building'],
  ['शीतकालीन सत्र', 'Bihar Jharkhand Vidhan Sabha building'],
  ['सदन की कार्यवाही', 'Bihar Jharkhand Vidhan Sabha building'],
  ['इरफान अंसारी', 'Irfan Ansari Jharkhand minister'],
  ['इरफ़ान अंसारी', 'Irfan Ansari Jharkhand minister'],
  ['हेमंत सोरेन', 'Hemant Soren Jharkhand CM'],
  ['योगी', 'Yogi Adityanath'],
  ['मोदी', 'Narendra Modi'],
  ['द्रौपदी मुर्मू', 'Droupadi Murmu'],
  ['रांची विश्वविद्यालय', 'Ranchi University campus']
];

function extractEntityQuery(text) {
  for (const [hindi, english] of ENTITY_MAP) {
    if (text.includes(hindi)) return english;
  }
  return '';
}

const DISTRICT_KEY_TO_HINDI = {
  // Bihar 38 districts
  araria: 'अररिया',
  arwal: 'अरवल',
  aurangabad: 'औरंगाबाद',
  banka: 'बांका',
  begusarai: 'बेगूसराय',
  bhagalpur: 'भागलपुर',
  bhojpur: 'भोजपुर',
  buxar: 'बक्सर',
  darbhanga: 'दरभंगा',
  east_champaran: 'पूर्वी चंपारण (मोतिहारी)',
  gaya: 'गया',
  gopalganj: 'गोपालगंज',
  jamui: 'जमुई',
  jehanabad: 'जहानाबाद',
  kaimur: 'कैमूर (भभुआ)',
  katihar: 'कटिहार',
  khagaria: 'खगड़िया',
  kishanganj: 'किशनगंज',
  lakhisarai: 'लखीसराय',
  madhepura: 'मधेपुरा',
  madhubani: 'मधुबनी',
  munger: 'मुंगेर',
  muzaffarpur: 'मुजफ्फरपुर',
  nalanda: 'नालंदा',
  nawada: 'नवादा',
  patna: 'पटना',
  purnia: 'पूर्णिया',
  rohtas: 'रोहतास',
  saharsa: 'सहरसा',
  samastipur: 'समस्तीपुर',
  saran: 'सारण (छपरा)',
  sheikhpura: 'शेखपुरा',
  sheohar: 'शिवहर',
  sitamarhi: 'सीतामढ़ी',
  siwan: 'सिवान',
  supaul: 'सुपौल',
  vaishali: 'वैशाली',
  west_champaran: 'पश्चिमी चंपारण (बेतिया)',
  // Jharkhand 24 districts
  ranchi: 'रांची',
  dhanbad: 'धनबाद',
  east_singhbhum: 'जमशेदपुर',
  bokaro: 'बोकारो',
  giridih: 'गिरिडीह',
  hazaribagh: 'हज़ारीबाग',
  deoghar: 'देवघर',
  dumka: 'दुमका',
  palamu: 'पलामू',
  garhwa: 'गढ़वा',
  latehar: 'लातेहार',
  chatra: 'चतरा',
  koderma: 'कोडरमा',
  ramgarh: 'रामगढ़',
  lohardaga: 'लोहरदगा',
  gumla: 'गुमला',
  simdega: 'सिमडेगा',
  khunti: 'खूंटी',
  west_singhbhum: 'चाईबासा',
  seraikela_kharsawan: 'सरायकेला',
  jamtara: 'जामताड़ा',
  godda: 'गोड्डा',
  sahibganj: 'साहिबगंज',
  pakur: 'पाकुड़'
};

function hasExactTerm(text = '', term = '') {
  const t = String(text || '');
  const k = String(term || '').trim();
  if (!t || !k) return false;
  const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const isAscii = /^[\x00-\x7F]+$/.test(k);
  if (isAscii) {
    return new RegExp(`\\b${escaped}\\b`, 'i').test(t);
  }
  // Hindi/Devanagari word-boundary guard (avoid matching substrings like 'आरा' in 'द्वारा' or 'हमारा')
  const boundL = '(?:^|[\\s,।|!?;:()\\[\\]"\'«»\\-–—/])';
  const boundR = '(?=$|[\\s,।|!?;:()\\[\\]"\'«»\\-–—/])';
  if (k === 'गया') {
    // Only match 'गया' as a place name, NEVER the Hindi verb 'किया गया' / 'हो गया' / 'चला गया'
    return new RegExp(`${boundL}गया\\s*(?:जिले|जिला|शहर|में|से|को|के|की|थाना|रेलवे|एयरपोर्ट|निवासी|पुलिस|डीएम|ब्लॉक)`, 'i').test(t);
  }
  return new RegExp(`${boundL}${escaped}${boundR}`, 'i').test(t);
}

const HINDI_WORD_TO_DIGIT = {
  'शून्य': '0', 'एक': '1', 'दो': '2', 'तीन': '3', 'चार': '4', 'पांच': '5', 'पाँच': '5', 'छह': '6', 'सात': '7', 'आठ': '8', 'नौ': '9', 'दस': '10',
  'ग्यारह': '11', 'बारह': '12', 'तेरह': '13', 'चौदह': '14', 'पंद्रह': '15', 'सोलह': '16', 'सत्रह': '17', 'अठारह': '18', 'उन्नीस': '19', 'बीस': '20',
  'पच्चीस': '25', 'तीस': '30', 'चालीस': '40', 'पचास': '50', 'साठ': '60', 'सत्तर': '70', 'अस्सी': '80', 'नब्बे': '90', 'सौ': '100'
};

function extractGroundingNumbers(text = '') {
  let norm = String(text || '').replace(/,/g, '');
  for (const [w, d] of Object.entries(HINDI_WORD_TO_DIGIT)) {
    norm = norm.replace(new RegExp(`(?:^|[\\s।,])${w}(?=$|[\\s।,])`, 'g'), ` ${d} `);
  }
  const nums = new Set();
  for (const m of norm.matchAll(/\b\d+(?:\.\d+)?\b/g)) {
    if (Number(m[0]) >= 2) nums.add(m[0]);
  }
  const unitHits = [];
  for (const m of norm.matchAll(/\b(\d+(?:\.\d+)?)\s*(करोड़|लाख|हज़ार|हजार|%|फीसदी|प्रतिशत|रुपये|बजे)\b/gi)) {
    unitHits.push(`${m[1]} ${m[2].toLowerCase()}`);
  }
  return { nums, unitHits };
}

function validateScriptGroundedInSource(script = '', source = {}) {
  const srcText = [source.headline, source.title, source.description, source.cleanDesc, source.bodyText].filter(Boolean).join(' ');
  const srcInfo = extractGroundingNumbers(srcText);
  const outInfo = extractGroundingNumbers(script);
  const ungrounded = [];
  for (const u of outInfo.unitHits) {
    const numPart = u.split(' ')[0];
    if (!srcInfo.nums.has(numPart)) ungrounded.push(u);
  }
  for (const n of outInfo.nums) {
    if (Number(n) >= 10 && !/^202[6-9]$/.test(n) && !srcInfo.nums.has(n)) {
      if (!ungrounded.some((u) => u.startsWith(n + ' '))) ungrounded.push(n);
    }
  }
  if (ungrounded.length) {
    console.warn(`[Fact Guard] Ungrounded number/claim [${ungrounded.join(', ')}] in script for "${String(source.headline || '').slice(0, 50)}"`);
  }
  return { ok: ungrounded.length === 0, ungroundedNumbers: ungrounded };
}

function validateEntityAndLocationGrounding(script = '', source = {}) {
  const srcText = [source.headline, source.title, source.description, source.cleanDesc, source.bodyText, source.location].filter(Boolean).join(' ');
  const outText = String(script || '');
  const warnings = [];
  const MAJOR_DISTRICTS = [
    'पटना', 'रांची', 'धनबाद', 'जमशेदपुर', 'बोकारो', 'गिरिडीह', 'हज़ारीबाग', 'हजारीबाग',
    'देवघर', 'दुमका', 'मुजफ्फरपुर', 'दरभंगा', 'भागलपुर', 'पूर्णिया', 'बेगूसराय', 'नालंदा'
  ];
  for (const dist of MAJOR_DISTRICTS) {
    if (hasExactTerm(outText, dist) && !hasExactTerm(srcText, dist)) {
      warnings.push(`ungrounded_location:${dist}`);
    }
  }
  let cleaned = outText;
  if (warnings.length) {
    console.warn(`[Entity Guard] Flagged ${warnings.join(', ')} in script for "${String(source.headline || '').slice(0, 50)}"`);
  }
  return { ok: warnings.length === 0, warnings, script: cleaned };
}

function detectLocation(text = '', categoryKey = '', districtKey = '') {
  const srcText = String(text || '');
  if (districtKey && DISTRICT_KEY_TO_HINDI[districtKey]) {
    // If the feed itself is a dedicated district feed and its text mentions that district (or doesn't name another), trust districtKey
    const mapped = DISTRICT_KEY_TO_HINDI[districtKey];
    if (hasExactTerm(srcText, mapped) || hasExactTerm(srcText, districtKey.replace(/_/g, ' '))) {
      return mapped;
    }
  }
  const localAreas = [
    ['हीरापुर', 'हीरापुर, धनबाद'],
    ['भूली', 'भूली, धनबाद'],
    ['सरायढेला', 'सरायढेला, धनबाद'],
    ['बैंक मोड़', 'बैंक मोड़, धनबाद'],
    ['कतरास', 'कतरास, धनबाद'],
    ['झरिया', 'झरिया, धनबाद'],
    ['निरसा', 'निरसा, धनबाद'],
    ['सिंदरी', 'सिंदरी, धनबाद'],
    ['गोविंदपुर', 'गोविंदपुर, धनबाद'],
    ['बाघमारा', 'बाघमारा, धनबाद'],
    ['साकची', 'साकची, जमशेदपुर'],
    ['बिष्टुपुर', 'बिष्टुपुर, जमशेदपुर'],
    ['मानगो', 'मानगो, जमशेदपुर'],
    ['जुगसलाई', 'जुगसलाई, जमशेदपुर'],
    ['टेल्को', 'टेल्को, जमशेदपुर'],
    ['डोरंडा', 'डोरंडा, रांची'],
    ['हटिया', 'हटिया, रांची'],
    ['कांके', 'कांके, रांची'],
    ['लालपुर', 'लालपुर, रांची'],
    ['बरियातू', 'बरियातू, रांची'],
    ['नामकुम', 'नामकुम, रांची']
  ];
  for (const [k, v] of localAreas) {
    if (hasExactTerm(srcText, k)) return v;
  }
  const districts = [
    ['धनबाद', 'धनबाद'], ['dhanbad', 'धनबाद'],
    ['रांची', 'रांची'], ['ranchi', 'रांची'],
    ['जमशेदपुर', 'जमशेदपुर'], ['jamshedpur', 'जमशेदपुर'], ['east singhbhum', 'जमशेदपुर'],
    ['बोकारो', 'बोकारो'], ['bokaro', 'बोकारो'],
    ['देवघर', 'देवघर'], ['deoghar', 'देवघर'],
    ['गिरिडीह', 'गिरिडीह'], ['giridih', 'गिरिडीह'],
    ['हजारीबाग', 'हज़ारीबाग'], ['हज़ारीबाग', 'हज़ारीबाग'], ['hazaribagh', 'हज़ारीबाग'],
    ['दुमका', 'दुमका'], ['dumka', 'दुमका'],
    ['मेदिनीनगर', 'मेदिनीनगर, पलामू'], ['medininagar', 'मेदिनीनगर, पलामू'],
    ['पलामू', 'पलामू'], ['palamu', 'पलामू'],
    ['चाईबासा', 'चाईबासा'], ['chaibasa', 'चाईबासा'], ['west singhbhum', 'चाईबासा'],
    ['सरायकेला', 'सरायकेला'], ['seraikela', 'सरायकेला'],
    ['रामगढ़', 'रामगढ़'], ['ramgarh', 'रामगढ़'],
    ['चतरा', 'चतरा'], ['chatra', 'चतरा'],
    ['कोडरमा', 'कोडरमा'], ['koderma', 'कोडरमा'],
    ['गोड्डा', 'गोड्डा'], ['godda', 'गोड्डा'],
    ['साहिबगंज', 'साहिबगंज'], ['sahibganj', 'साहिबगंज'],
    ['पाकुड़', 'पाकुड़'], ['pakur', 'पाकुड़'],
    ['जामताड़ा', 'जामताड़ा'], ['jamtara', 'जामताड़ा'],
    ['लातेहार', 'लातेहार'], ['latehar', 'लातेहार'],
    ['लोहरदगा', 'लोहरदगा'], ['lohardaga', 'लोहरदगा'],
    ['गुमला', 'गुमला'], ['gumla', 'गुमला'],
    ['सिमडेगा', 'सिमडेगा'], ['simdega', 'सिमडेगा'],
    ['खूंटी', 'खूंटी'], ['khunti', 'खूंटी'],
    ['गढ़वा', 'गढ़वा'], ['garhwa', 'गढ़वा'],
    // Bihar districts
    ['पटना', 'पटना'], ['patna', 'पटना'],
    ['गया', 'गया'], ['gaya', 'गया'],
    ['भागलपुर', 'भागलपुर'], ['bhagalpur', 'भागलपुर'],
    ['मुजफ्फरपुर', 'मुजफ्फरपुर'], ['muzaffarpur', 'मुजफ्फरपुर'],
    ['दरभंगा', 'दरभंगा'], ['darbhanga', 'दरभंगा'],
    ['पूर्णिया', 'पूर्णिया'], ['purnia', 'पूर्णिया'],
    ['बेगूसराय', 'बेगूसराय'], ['begusarai', 'बेगूसराय'],
    ['मोतिहारी', 'मोतिहारी'], ['motihari', 'मोतिहारी'], ['east champaran', 'मोतिहारी'],
    ['बेतिया', 'बेतिया'], ['bettiah', 'बेतिया'], ['west champaran', 'बेतिया'],
    ['आरा', 'भोजपुर'], ['भोजपुर', 'भोजपुर'], ['bhojpur', 'भोजपुर'], ['arrah', 'भोजपुर'],
    ['बक्सर', 'बक्सर'], ['buxar', 'बक्सर'],
    ['नालंदा', 'नालंदा'], ['बिहारशरीफ', 'नालंदा'], ['nalanda', 'नालंदा'], ['biharsharif', 'नालंदा'],
    ['नवादा', 'नवादा'], ['nawada', 'नवादा'],
    ['जहानाबाद', 'जहानाबाद'], ['jehanabad', 'जहानाबाद'],
    ['अरवल', 'अरवल'], ['arwal', 'अरवल'],
    ['औरंगाबाद', 'औरंगाबाद'], ['aurangabad', 'औरंगाबाद'],
    ['रोहतास', 'रोहतास'], ['सासाराम', 'रोहतास'], ['rohtas', 'रोहतास'], ['sasaram', 'रोहतास'],
    ['कैमूर', 'कैमूर'], ['भभुआ', 'कैमूर'], ['kaimur', 'कैमूर'], ['bhabua', 'कैमूर'],
    ['सारण', 'सारण'], ['छपरा', 'सारण'], ['saran', 'सारण'], ['chhapra', 'सारण'],
    ['सिवान', 'सिवान'], ['siwan', 'सिवान'],
    ['गोपालगंज', 'गोपालगंज'], ['gopalganj', 'गोपालगंज'],
    ['वैशाली', 'वैशाली'], ['हाजीपुर', 'वैशाली'], ['vaishali', 'वैशाली'], ['hajipur', 'वैशाली'],
    ['समस्तीपुर', 'समस्तीपुर'], ['samastipur', 'समस्तीपुर'],
    ['मधुबनी', 'मधुबनी'], ['madhubani', 'मधुबनी'],
    ['सीतामढ़ी', 'सीतामढ़ी'], ['sitamarhi', 'सीतामढ़ी'],
    ['शिवहर', 'शिवहर'], ['sheohar', 'शिवहर'],
    ['सहरसा', 'सहरसा'], ['saharsa', 'सहरसा'],
    ['सुपौल', 'सुपौल'], ['supaul', 'सुपौल'],
    ['मधेपुरा', 'मधेपुरा'], ['madhepura', 'मधेपुरा'],
    ['कटिहार', 'कटिहार'], ['katihar', 'कटिहार'],
    ['अररिया', 'अररिया'], ['araria', 'अररिया'],
    ['किशनगंज', 'किशनगंज'], ['kishanganj', 'किशनगंज'],
    ['खगड़िया', 'खगड़िया'], ['khagaria', 'खगड़िया'],
    ['मुंगेर', 'मुंगेर'], ['munger', 'मुंगेर'],
    ['लखीसराय', 'लखीसराय'], ['lakhisarai', 'लखीसराय'],
    ['शेखपुरा', 'शेखपुरा'], ['sheikhpura', 'शेखपुरा'],
    ['जमुई', 'जमुई'], ['jamui', 'जमुई'],
    ['बांका', 'बांका'], ['banka', 'बांका']
  ];
  for (const [k, v] of districts) {
    if (hasExactTerm(srcText, k)) return v;
  }
  if (districtKey && DISTRICT_KEY_TO_HINDI[districtKey]) {
    return DISTRICT_KEY_TO_HINDI[districtKey];
  }
  if (['national_central', 'entertainment_trends', 'jobs_schemes', 'markets_weather'].includes(categoryKey)) {
    if (/नई दिल्ली|दिल्ली|delhi|सुप्रीम कोर्ट|संसद|कैबिनेट|केंद्र सरकार|पीएम मोदी|rbi/i.test(srcText)) {
      return 'नई दिल्ली';
    }
    if (/मुंबई|mumbai|बॉलीवुड/i.test(srcText)) return 'मुंबई';
    if (/बिहार/i.test(srcText) && /झारखंड/i.test(srcText)) return 'बिहार-झारखंड';
    if (/बिहार/i.test(srcText)) return 'बिहार';
    if (/झारखंड/i.test(srcText)) return 'झारखंड';
    return 'भारत';
  }
  if (categoryKey === 'bihar' || categoryKey === 'bihar_districts') return 'बिहार';
  if (categoryKey === 'jharkhand' || categoryKey === 'jharkhand_districts' || categoryKey === 'dhanbad_local') return 'झारखंड';
  return 'बिहार-झारखंड';
}

function isCleanImageUrl(url = '') {
  if (!url || !url.startsWith('http')) return false;
  const lower = url.toLowerCase();
  if (BLOCKED_DOMAINS.some((b) => lower.includes(b))) return false;
  if (['thumbnail', 'thumb', 'poster', 'banner', 'logo', 'bharat-band', 'surrender', 'naxli', 'maxresdefault', 'hqdefault'].some((k) => lower.includes(k))) return false;
  return /\.(jpg|jpeg|png|webp)(\?|$)/i.test(lower);
}

// 1. Gemini AI से सटीक इंग्लिश सर्च क्वेरी बनवाना
async function getAiSearchQuery(headline, description) {
  if (!GEMINI_KEYS.length || geminiExhausted) return '';
  try {
    const prompt = `You are a Jharkhand Hindi news editor. For this news, give ONE short English image search query (3-6 words) focusing on a clean, real-world Indian visual scene (place, building, or public event).
STRICT RULES:
- NEVER include words like "rescue", "crime", "murder", "suicide", "accident", "blood", or "hospital" unless it is specifically a hospital news story.
- For railway station news, use "Ranchi Junction railway station platform train" or "Indian Railways station".
- For assembly/MLA news, use "Jharkhand Vidhan Sabha building Ranchi".
- Avoid obscure local person names that have few photos; prefer the landmark, city, or institution.
Headline: ${headline}
Details: ${description}
Return ONLY the query string, nothing else.`;

    const res = await callGemini({ contents: [{ parts: [{ text: prompt }] }] }, 8000);
    if (!res.ok) return '';
    return res.data?.candidates?.[0]?.content?.parts?.[0]?.text?.replace(/["'\n]/g, '').trim() || '';
  } catch {
    return '';
  }
}

// 2A. Google Custom Search Image API (अगर GOOGLE_API_KEY और GOOGLE_CSE_CX सेट हों)
async function fetchGoogleImages(query, limit = 8) {
  if (!GOOGLE_API_KEY || !GOOGLE_CSE_CX || !query) return [];
  try {
    const url = `https://www.googleapis.com/customsearch/v1?q=${encodeURIComponent(query)}&cx=${encodeURIComponent(GOOGLE_CSE_CX)}&searchType=image&imgSize=large&imgType=photo&safe=active&num=${Math.min(limit, 10)}&key=${encodeURIComponent(GOOGLE_API_KEY)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return [];
    const data = await res.json();
    return (data.items || [])
      .map((item) => ({ title: item.title || query, url: item.link }))
      .filter((x) => isCleanImageUrl(x.url));
  } catch {
    return [];
  }
}

// 2B. Bing Clean Image Search (बिलकुल फ़्री, कोई API key या Captcha नहीं)
async function fetchBingImages(query, limit = 8) {
  if (!query) return [];
  try {
    const cleanQ = `${query} -thumbnail -quote -poster -banner -meme -infographic -text`;
    const searchUrl = `https://www.bing.com/images/search?q=${encodeURIComponent(cleanQ)}&qft=+filterui:imagesize-large+filterui:aspect-wide+filterui:photo-photo&form=IRFLTR`;
    const res = await fetch(searchUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        'Accept-Language': 'en-IN,en;q=0.9,hi;q=0.8'
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return [];
    const html = await res.text();
    const matches = [...html.matchAll(/murl&quot;:&quot;(https?:\/\/[^&"]+)&quot;/gi)];
    const out = [];
    const seen = new Set();

    for (const m of matches) {
      const imgUrl = m[1].replace(/\\u002f/gi, '/');
      const lower = imgUrl.toLowerCase();
      if (seen.has(lower) || !isCleanImageUrl(imgUrl)) continue;
      seen.add(lower);
      out.push({ title: query, url: imgUrl });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

// 2C. Wikimedia Commons Backup (नेताओं और सरकारी जगहों की साफ़ फ़ोटो के लिए)
async function fetchWikimediaCandidates(query, limit = 6) {
  if (!query) return [];
  try {
    const url = `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(query)}&gsrnamespace=6&gsrlimit=${limit}&prop=imageinfo&iiprop=url|mime|size&iiurlwidth=1280&format=json`;
    const res = await fetch(url, {
      headers: { 'User-Agent': 'NewsYatraBot/1.0' },
      signal: AbortSignal.timeout(7000)
    });
    if (!res.ok) return [];
    const data = await res.json();
    const pages = Object.values(data?.query?.pages || {});
    const out = [];
    for (const p of pages) {
      const info = p?.imageinfo?.[0];
      if (!info) continue;
      if (!/^image\/(jpeg|png|webp)$/i.test(info.mime || '')) continue;
      if ((info.width || 0) < 500) continue;
      const title = (p.title || '').replace(/^File:/i, '').trim();
      out.push({ title, url: info.thumburl || info.url });
    }
    return out;
  } catch {
    return [];
  }
}

// 3. Gemini AI Image Selector (टॉप 4–5 क्लीन, बिना टेक्स्ट/लोगो वाली फ़ोटो चुनना)
async function pickBestImagesWithAI(headline, candidates, maxPick = 4) {
  const unique = [];
  const seen = new Set();
  for (const c of candidates) {
    if (!c?.url || seen.has(c.url)) continue;
    seen.add(c.url);
    unique.push(c);
  }
  if (!unique.length) return [];
  if (!GEMINI_KEYS.length || geminiExhausted || unique.length <= maxPick) {
    return unique.slice(0, maxPick).map((c) => c.url);
  }
  try {
    const listText = unique
      .map((c, i) => `${i}: [${c.title || 'photo'}] ${c.url}`)
      .join('\n');

    const prompt = `News Headline: ${headline}
Pick up to ${maxPick} image indices that BEST match this exact Indian/Jharkhand news for a YouTube news video. Strictly REJECT any image with overlaid text, headlines, breaking news banners, posters, quotes, watermarks, logos, foreign landmarks, maps, unrelated politicians, or mismatched scenes. Prefer clean, raw, natural photographs only.
Candidates:
${listText}
Return ONLY a JSON array of numbers, e.g. [0, 2, 4, 5]`;

    const res = await callGemini(
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1, topP: 0.8 }
      },
      8000
    );
    if (!res.ok) return unique.slice(0, maxPick).map((c) => c.url);
    const indices = JSON.parse(res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]');
    const picked = indices
      .filter((i) => Number.isInteger(i) && unique[i])
      .map((i) => unique[i].url);
    return picked.length ? [...new Set(picked)].slice(0, maxPick) : unique.slice(0, maxPick).map((c) => c.url);
  } catch {
    return unique.slice(0, maxPick).map((c) => c.url);
  }
}

const BROADCAST_ORDER = [
  { key: 'govt_schemes', label: 'सरकारी योजनाएँ' },
  { key: 'weather', label: 'मौसम' },
  { key: 'gold_silver', label: 'सोना-चांदी के भाव' },
  { key: 'top_breaking', label: 'बड़ी खबर' },
  { key: 'politics_govt', label: 'राजनीति / सरकार' },
  { key: 'crime_safety', label: 'अपराध / सुरक्षा' },
  { key: 'jobs_education', label: 'रोज़गार / शिक्षा' },
  { key: 'local_civic', label: 'लोकल / नागरिक' },
  { key: 'business_tech', label: 'व्यापार / टेक' },
  { key: 'sports', label: 'खेल' },
  { key: 'entertainment_viral', label: 'मनोरंजन / वायरल' },
  { key: 'positive', label: 'पॉज़िटिव न्यूज़' }
];

function classifyStory(text, rssCategoryKey) {
  const t = text.toLowerCase();
  if (
    t.includes('योजना') || t.includes('आवास') || t.includes('किसान सम्मान') ||
    t.includes('पेंशन') || t.includes('सब्सिडी') || t.includes('आयुष्मान') ||
    t.includes('छात्रवृत्ति') || t.includes('राशन') || t.includes('मईयां') || t.includes('मंईयां')
  ) return 'govt_schemes';
  if (t.includes('मौसम') || t.includes('पारा') || t.includes('ठंड') || t.includes('शीतलहर') || t.includes('बारिश') || t.includes('तापमान') || t.includes('कोहरा')) return 'weather';
  if (t.includes('सोना') || t.includes('चांदी') || t.includes('गोल्ड') || t.includes('सिल्वर') || t.includes('सर्राफा') || t.includes('कैरेट')) return 'gold_silver';
  if (t.includes('खेल') || t.includes('क्रिकेट') || t.includes('हॉकी') || t.includes('स्टेडियम') || t.includes('मैच') || t.includes('खिलाड़ी')) return 'sports';
  if (t.includes('गोली') || t.includes('हत्या') || t.includes('हमला') || t.includes('पुलिस') || t.includes('गिरफ्तार') || t.includes('रेस्क्यू') || t.includes('अपराध')) return 'crime_safety';
  if (rssCategoryKey === 'jobs_schemes' || t.includes('भर्ती') || t.includes('नौकरी') || t.includes('परीक्षा') || t.includes('जेएसएससी') || t.includes('जेपिएससी') || t.includes('जेपीएससी') || t.includes('स्कूल')) return 'jobs_education';
  if (t.includes('भाजपा') || t.includes('झामुमो') || t.includes('कांग्रेस') || t.includes('विधानसभा') || t.includes('सदन') || t.includes('विधायक') || t.includes('मंत्री') || t.includes('मुख्यमंत्री') || t.includes('सरकार')) return 'politics_govt';
  if (t.includes('व्यापार') || t.includes('बाजार') || t.includes('बैंक') || t.includes('कंपनी') || t.includes('चिप') || t.includes('सेंसर') || t.includes('डिजिटल')) return 'business_tech';
  if (t.includes('वायरल') || t.includes('सिनेमा') || t.includes('लिटरेचर') || t.includes('कॉमिक') || t.includes('फिल्म')) return 'entertainment_viral';
  if (t.includes('स्टेशन') || t.includes('ट्रेन') || t.includes('सड़क') || t.includes('बिजली') || t.includes('पानी') || t.includes('ट्रैफिक') || rssCategoryKey === 'dhanbad_local') return 'local_civic';
  if (t.includes('बढ़ाया मान') || t.includes('सम्मान') || t.includes('सफलता') || t.includes('राहत')) return 'positive';
  return 'top_breaking';
}

function stripLeadingEnglishPrefix(str = '') {
  return str.replace(/^[A-Za-z0-9\s/.,&-]+:\s*/, '').trim();
}

const MEDIA_OUTLET_PATTERN = '(?:आज\\s*तक|Aaj\\s*Tak|दैनिक\\s*भास्कर|Dainik\\s*Bhaskar|प्रभात\\s*खबर|Prabhat\\s*Khabar|लाइव\\s*हिंदुस्तान|Live\\s*Hindustan|हिंदुस्तान\\s*टाइम्स|Hindustan\\s*Times|अमर\\s*उजाला|Amar\\s*Ujala|दैनिक\\s*जागरण|Dainik\\s*Jagran|जागरण|Jagran|नवभारत\\s*टाइम्स|Navbharat\\s*Times|एबीपी\\s*न्यूज़|ABP\\s*News|ज़ी\\s*न्यूज़|Zee\\s*News|एनडीटीवी|NDTV|इंडिया\\s*टीवी|India\\s*TV|न्यूज़\\s*18|News\\s*18|रिपब्लिक(?:\\s*भारत)?|Republic(?:\\s*Bharat)?|बीबीसी|BBC|एएनआई|ANI|पीटीआई|PTI|आईएएनएस|IANS|टाइम्स\\s*ऑफ\\s*इंडिया|Times\\s*of\\s*India|फर्स्टपोस्ट|Firstpost|द\\s*हिंदू|The\\s*Hindu|इंडियन\\s*एक्सप्रेस|Indian\\s*Express|हिंदुस्तान(?!(?:\\s*(?:एयरोनॉटिक्स|कॉपर|जिंक|पेट्रोलियम|यूनिलीवर|उर्वरक|मोटर्स|Aeronautics|Copper|Zinc|Petroleum|Unilever))))';

function stripMediaOutletNames(str = '') {
  let out = String(str || '');
  const attrClause = new RegExp(
    `${MEDIA_OUTLET_PATTERN}(?:\\s*न्यूज़|\\s*News)?\\s*(?:की\\s*रिपोर्ट\\s*(?:के\\s*(?:मुताबिक|अनुसार))?|पर\\s*छपी\\s*रिपोर्ट\\s*(?:के\\s*(?:मुताबिक|अनुसार))?|के\\s*(?:मुताबिक|अनुसार)|ने\\s*(?:बताया|कहा|दावा\\s*किया|रिपोर्ट\\s*किया)\\s*(?:है\\s*)?(?:कि)?)`,
    'gi'
  );
  out = out.replace(attrClause, 'ताज़ा जानकारी के अनुसार');
  const standaloneRe = new RegExp(`(?:^|[\\s,।])${MEDIA_OUTLET_PATTERN}(?=$|[\\s,।])`, 'gi');
  out = out.replace(standaloneRe, ' ');
  return out
    .replace(/(?:ताज़ा\s+जानकारी\s+के\s+(?:अनुसार|मुताबिक)\s*){2,}/g, 'ताज़ा जानकारी के अनुसार ')
    .replace(/,\s*,+/g, ',')
    .replace(/।+/g, '।')
    .replace(/\s*([।,])\s*/g, '$1 ')
    .replace(/^[,\s।]+/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function stripMetaPhrases(str = '', allowBulletinClosing = false, sourceName = '') {
  let cleaned = (str || '')
    .replace(/Comprehensive up-to-date news coverage,?\s*aggregated from sources all over the world by Google News\.?/gi, ' ')
    .replace(/aggregated from sources all over the world by Google News\.?/gi, ' ')
    .replace(/Comprehensive up-to-date news coverage\.?/gi, ' ')
    // Strip LLM prompt/stage labels & bracketed directions
    .replace(/\[[^\]]{1,80}\]/g, ' ')
    .replace(/\b(emotion|script)\s*[:=]\s*(normal|aggressive|emotional)?\s*,?/gi, ' ')
    .replace(/\bemotion\s+(normal|aggressive|emotional)\s*,?\s*script\b\s*[:,-]?/gi, ' ')
    // Remove common filler phrases & replace generic "मीडिया रिपोर्ट्स" with actual source name
    .replace(/(?:यह\s+)?(?:तस्वीर|खबर|बात|चीज़)?\s*(?:लोगों\s+को\s+)?बहुत\s+लुभा\s+रही\s+है[।,]?/gi, ' ')
    .replace(/(?:लोग|यूज़र्स|दर्शक)\s+(?:इसे\s+)?तलाश\s+रहे\s+हैं[।,]?/gi, ' ')
    .replace(/चर्चा\s+का\s+विषय\s+बनी\s+हुई\s+है[।,]?/gi, ' ')
    .replace(/मीडिया\s+रिपोर्ट्स?(?:\s+के\s+मुताबिक|\s+के\s+अनुसार)?/gi, 'ताज़ा जानकारी के मुताबिक')
    // Strip stray English duplicate number helpers like "thirty-one यानी"
    .replace(/\b[a-z-]+(?:\s+[a-z-]+)?\s+यानी\s+/gi, '')
    // Strip time-specific spoken intros/hours so audio stays 100% time-agnostic
    .replace(/(सुबह|दोपहर|शाम|रात)\s*(\d{1,2}\s*बजे(\s*तक)?\s*)?(की\s*)?(बड़ी|ताज़ा|फटाफट)\s*खबरें[,।:\s-]*/gi, ' ')
    .replace(/\b\d{1,2}\s*बजे(\s*तक)?\s*की\s*(बड़ी|ताज़ा|फटाफट)\s*खबरें[,।:\s-]*/gi, ' ')
    // Collapse duplicate hype synonyms if both appear in the same script
    .replace(/(हड़कंप\s+मच\s+गया\s+है)[^।]{0,40}खलबली\s+मच\s+गई\s+है/g, '$1')
    .replace(/(खलबली\s+मच\s+गई\s+है)[^।]{0,40}हड़कंप\s+मच\s+गया\s+है/g, '$1')
    .replace(/[*_`#"]/g, ' ')
    .replace(/https?:\/\/\S+/gi, ' आधिकारिक वेबसाइट ')
    .replace(/\b(?:www\.)?[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:com|in|org|net|gov|edu|bank\.in|co\.in|nic\.in)\b/gi, ' आधिकारिक वेबसाइट ')
    .replace(/(आधिकारिक\s+वेबसाइट\s*){2,}/g, 'आधिकारिक वेबसाइट ')
    .replace(/\bslash\b|स्लेश/gi, ' ')
    .replace(/\b(\d+)\s*\/\s*(\d+)\b/g, '$1 $2')
    .replace(/।+/g, '।')
    .replace(/,\s*,+/g, ',')
    .replace(/\s*([।,])\s*/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();

  const kept = cleaned
    .split('।')
    .map((s) => s.trim())
    .filter((s) => {
      if (!s) return false;
      if (/वैश्विक समाचार|गूगल न्यूज़|Google News|Comprehensive up-to-date|aggregated from sources|समेकित समाचार|अद्यतन कवरेज|विभिन्न स्रोतों से|RSS/i.test(s)) {
        return false;
      }
      if (!allowBulletinClosing && /जुड़े रहिए|News Yatra|ताज़ा और भरोसेमंद अपडेट्स|चैनल को सब्सक्राइब|सब्सक्राइब करें|देखते रहिए/i.test(s)) {
        return false;
      }
      return true;
    });

  // Split overly long sentences (>180 chars) cleanly at commas or word boundaries
  const finalParts = [];
  for (const sent of kept) {
    if (sent.length <= 180) {
      finalParts.push(sent);
    } else {
      const words = sent.split(' ');
      let buf = '';
      for (const w of words) {
        if ((buf + ' ' + w).trim().length > 165 && buf) {
          finalParts.push(buf.trim().replace(/,+$/, ''));
          buf = w;
        } else {
          buf = (buf + ' ' + w).trim();
        }
      }
      if (buf) finalParts.push(buf.trim());
    }
  }
  const joined = stripMediaOutletNames(finalParts.join('। ').trim());
  return joined && !/[।.!]$/.test(joined) ? `${joined}।` : joined;
}

function stripLeadingJharkhand(str = '') {
  return str
    .replace(/^झारखंड\s*:\s*/i, '')
    .replace(/^झारखंड\s+में\s+/i, '')
    .replace(/^झारखंड\s+के\s+/i, '')
    .replace(/^झारखंड\s+की\s+/i, '')
    .replace(/^झारखंड\s+/i, '')
    .trim();
}

const ERROR_PAGE_PATTERNS = [
  /\b404\b/i,
  /page not found/i,
  /\bnot found\b/i,
  /this page could not be found/i,
  /article not found/i,
  /content unavailable/i,
  /story has been removed/i,
  /\boops\b/i,
  /access denied/i,
  /cloudflare/i,
  /just a moment/i,
  /verify you are human/i,
  /enable javascript/i,
  /\bcaptcha\b/i,
  /पेज नहीं मिला/i,
  /उपलब्ध नहीं है/i
];

function isErrorOrEmptyPage(titleOrHeadline = '', bodyText = '') {
  const titleStr = String(titleOrHeadline || '').trim();
  const bodyStr = String(bodyText || '').replace(/\s+/g, ' ').trim();
  const combined = `${titleStr} ${bodyStr}`.trim();
  if (!bodyStr || bodyStr.length < 120) return true;
  if (titleStr && bodyStr.toLowerCase() === titleStr.toLowerCase()) return true;
  return ERROR_PAGE_PATTERNS.some((re) => re.test(combined));
}

function verifyLinkMatchesStory(headline = '', pageTitle = '', pageH1 = '', finalUrl = '') {
  const urlStr = String(finalUrl || '').trim();
  if (urlStr) {
    try {
      const u = new URL(urlStr);
      const pathClean = u.pathname.replace(/\/+$/, '');
      if (!pathClean || /^\/(?:home|index(?:\.html?)?|news|latest-news|india|bihar|jharkhand)$/i.test(pathClean)) {
        return { ok: false, reason: 'homepage_redirect', overlap: 0 };
      }
    } catch {}
  }
  const hTokens = normalizeTitleTokens(headline);
  const pTokens = normalizeTitleTokens(`${pageTitle} ${pageH1}`);
  if (hTokens.length >= 2 && pTokens.length >= 2) {
    const pSet = new Set(pTokens);
    let matches = 0;
    for (const tk of hTokens) {
      if (pSet.has(tk)) matches++;
    }
    const overlap = matches / hTokens.length;
    if (overlap < 0.15) {
      return { ok: false, reason: 'title_mismatch', overlap };
    }
    return { ok: true, reason: '', overlap };
  }
  return { ok: true, reason: '', overlap: 1 };
}

async function resolveGoogleNewsUrl(url) {
  if (!/news\.google\.com\/(rss\/)?articles\//i.test(String(url || ''))) return url;
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(7000)
    });
    const html = await res.text();
    const idMatch = String(url).match(/\/articles\/([^/?]+)/);
    const sgMatch = html.match(/data-n-a-sg="([^"]+)"/);
    const tsMatch = html.match(/data-n-a-ts="([^"]+)"/);
    if (idMatch && sgMatch && tsMatch) {
      const req = JSON.stringify([[['Fbv4je', `["garturlreq",[["X","X",["X","X"],null,null,1,1,"IN:hi",null,1,null,null,null,null,null,0,1],"X","X",1,[1,1,1],1,1,null,0,0,null,0],"${idMatch[1]}",${tsMatch[1]},"${sgMatch[1]}"]`]]]);
      const bRes = await fetch('https://news.google.com/_/DotsSplashUi/data/batchexecute', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36'
        },
        body: 'f.req=' + encodeURIComponent(req),
        signal: AbortSignal.timeout(7000)
      });
      const txt = await bRes.text();
      const m = txt.match(/\\"garturlres\\",\\"(https?:\/\/[^"\\]+)/);
      if (m && m[1]) return m[1];
    }
    return res.url || url;
  } catch {
    return url;
  }
}

async function fetchArticleDetails(url) {
  try {
    const targetUrl = await resolveGoogleNewsUrl(url);
    const res = await fetch(targetUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(7000)
    });
    if (!res.ok) {
      return { ok: false, status: res.status, errorReason: `http_${res.status}`, ogImage: '', bodyText: '', canonicalUrl: targetUrl };
    }
    const html = await res.text();
    const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const pageTitle = titleMatch ? decodeHtml(titleMatch[1]) : '';
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    const pageH1 = h1Match ? decodeHtml(h1Match[1]) : '';
    const canonMatch =
      html.match(/<link[^>]+rel=["']canonical["'][^>]+href=["']([^"']+)["']/i) ||
      html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']canonical["']/i);
    const resolvedFinal = res.url || url;
    const canonicalUrl = (canonMatch && /^https?:\/\//i.test(canonMatch[1])) ? canonMatch[1].trim() : resolvedFinal;
    const imgMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const descMatch =
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const paras = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => decodeHtml(m[1]))
      .filter((p) => p.length > 30 && !/cookie|subscribe|sign in|login|newsletter|copyright|all rights reserved/i.test(p))
      .slice(0, 14);
    const rawBody = [descMatch ? decodeHtml(descMatch[1]) : '', ...paras].filter(Boolean).join(' ').slice(0, 3000);
    const bodyText = stripPublisher(rawBody);
    if (ERROR_PAGE_PATTERNS.some((re) => re.test(`${pageTitle} ${bodyText}`))) {
      return { ok: false, status: res.status, errorReason: 'soft_404', ogImage: '', bodyText: '', canonicalUrl, pageTitle, pageH1 };
    }
    if (!bodyText || bodyText.replace(/\s+/g, ' ').trim().length < 120) {
      return { ok: false, status: res.status, errorReason: 'too_short', ogImage: '', bodyText: '', canonicalUrl, pageTitle, pageH1 };
    }
    return {
      ok: true,
      status: res.status,
      errorReason: '',
      canonicalUrl,
      pageTitle,
      pageH1,
      ogImage: imgMatch && isCleanImageUrl(imgMatch[1]) ? imgMatch[1] : '',
      bodyText
    };
  } catch {
    return { ok: false, status: 0, errorReason: 'fetch_failed', ogImage: '', bodyText: '', canonicalUrl: url };
  }
}

function hasEnoughArticleDetails(headline = '', cleanDesc = '', bodyText = '') {
  const details = String(bodyText || cleanDesc || '').replace(/\s+/g, ' ').trim();
  const h = String(headline || '').replace(/\s+/g, ' ').trim();
  if (!details || details.length < 120) return false;
  if (details === h) return false;
  if (isErrorOrEmptyPage(h, details)) return false;
  const words = details.split(/\s+/).filter(Boolean);
  return words.length >= 12;
}

function hasConcretePriceDetails(headline = '', cleanDesc = '', bodyText = '') {
  const combined = `${headline} ${cleanDesc} ${bodyText}`.trim();
  const isPriceStory = /(सोना|चांदी|गोल्ड|सिल्वर|पेट्रोल|डीजल|डीज़ल|एलपीजी|गैस|सर्राफा|मंडी|भाव|दाम|कीमत|रेट्स|gold|silver|petrol|diesel)/i.test(combined);
  if (!isPriceStory) return true;
  const facts = String(bodyText || cleanDesc || '').trim();
  const hasNumbers = /₹\s*\d|\d[\d,.]*\s*(?:रुपये|प्रति|लीटर|ग्राम|तोला|किग्रा|क्विंटल|फीसदी|%)/i.test(facts);
  return hasNumbers;
}

function getTimeOfDayFraming(slotKey = '') {
  if (slotKey === 'slot01') return 'सुबह-सवेरे के विशेष अपडेट में';
  if (slotKey === 'slot02') return 'सुबह के ताज़ा बुलेटिन में';
  if (slotKey === 'slot03') return 'मिड-मॉर्निंग अपडेट में';
  if (slotKey === 'slot04') return 'दोपहर की प्रमुख खबरों में';
  if (slotKey === 'slot05') return 'तीसरे पहर के ताज़ा अपडेट में';
  if (slotKey === 'slot06') return 'शाम के प्राइम टाइम महाबुलेटिन में';
  if (slotKey === 'slot07') return 'रात के रीकैप बुलेटिन में';
  return 'ताज़ा बुलेटिन में';
}

function rewriteCrossSlotFallback(headline, cleanDesc, slotMeta = {}, prevScript = '', variantIdx = 0) {
  const framing = getTimeOfDayFraming(slotMeta.slotKey || '');
  const openers = [
    `${framing} ध्यान देने वाली बात यह है कि`,
    `${framing} एक और ज़रूरी अपडेट सामने आया है,`,
    `${framing} आइए नज़र डालते हैं इस अहम खबर पर —`,
    `${framing} ताज़ा जानकारी के मुताबिक`
  ];
  const opener = openers[Math.abs(Number(variantIdx) || 0) % openers.length];
  const parts = String(cleanDesc || '')
    .split(/[।|;]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 12);
  let body = '';
  if (parts.length >= 2) {
    body = `${parts.slice(1).join('। ')}। ${parts[0]}`;
  } else if (parts.length === 1) {
    body = parts[0];
  } else {
    body = String(headline || '').trim();
  }
  const candidate = stripMetaPhrases(`${opener} ${headline}। ${body}`.replace(/।+/g, '।').trim());
  if (prevScript && candidate === prevScript) {
    return stripMetaPhrases(`${framing} इस मामले से जुड़ा मुख्य बिंदु समझिए — ${body}। ${headline}।`);
  }
  return candidate;
}

async function buildAnchorNarration(headline, description, articleBody, bullets, loc, options = {}) {
  const cleanDesc = stripPublisher(articleBody || description || '');
  const rssFallback = options.isCrossSlotRepeat
    ? rewriteCrossSlotFallback(headline, cleanDesc, { slotKey: options.slotKey }, options.previousScript || '', options.variantIdx || 1)
    : (cleanDesc ? `${headline}। ${cleanDesc.slice(0, 180)}` : headline);
  if (!GEMINI_KEYS.length || geminiExhausted) {
    const errMsg = !GEMINI_KEYS.length ? 'GEMINI_API_KEY(S) missing' : 'All Gemini keys exhausted (circuit breaker)';
    return { script: rssFallback, emotion: 'normal', aiStatus: errMsg };
  }

  const showDateIst = String(options.showDateIst || formatHindiDateIST(getTargetShowDateIST(0)) || '').trim();
  const articleDateIst = String(options.articleDateIst || formatHindiDateIST(options.publishedAt || '') || showDateIst).trim();
  const isFirst = Boolean(options.isFirst);
  const isLast = Boolean(options.isLast);
  const avoidOpenings = Array.isArray(options.usedOpenings) ? options.usedOpenings.slice(-12) : [];
  const crossSlotNote = options.isCrossSlotRepeat
    ? `\n9. CROSS-SLOT FRESH REWRITE (MANDATORY): This story already aired in an earlier slot (${options.previousSlotLabel || 'earlier'}). Write a COMPLETELY FRESH version for "${options.slotLabel || options.slotKey}" (${getTimeOfDayFraming(options.slotKey)}): use a DIFFERENT opening hook, DIFFERENT wording, DIFFERENT sentence order/structure, and updated time-of-day framing. NEVER copy-paste or repeat this previous script: "${String(options.previousScript || '').slice(0, 350)}".`
    : '';

  try {
    const prompt = `You are a calm neighbour explaining today's news in simple spoken Hindi for "News Yatra".
Write ONLY from the provided source article facts. Never invent dates, times, durations, causes, or official statements.
STRICT SOURCE-ONLY RULE (NO HALLUCINATION): Use ONLY facts, numbers, quotes, causes, and outcomes explicitly written in the provided article headline and body. NEVER invent, extrapolate, assume, or add background claims, future predictions, fake quotes, extra names, or extra numbers absent from the source text. If the source article is brief, write a shorter accurate script instead of padding.
DATE ACCURACY RULE (MANDATORY): Show Date (IST) is "${showDateIst}" and this article's publish date (IST) is "${articleDateIst}". NEVER guess, invent, or alter dates, NEVER read UTC dates or raw timestamps, and only use "आज" if the article date matches Show Date ("${showDateIst}"); otherwise refer accurately to "${articleDateIst}" or "कल".
LOCATION ACCURACY RULE (MANDATORY): Use ONLY the exact city/district/state explicitly written in the article (Detected Location: "${loc}"). NEVER guess, substitute, or default to another district (like Patna/Ranchi/Dhanbad) unless the article actually names it.
NAME ACCURACY RULE (MANDATORY): Use the FULL, EXACT name of every person, leader, or character exactly as spelled in the article. NEVER shorten to half-names, invent titles, or alter spellings. If a name or location is unclear, omit it instead of guessing.
ERROR-PAGE SAFETY RULE (MANDATORY): If the source content looks like a 404/error page, broken link, login/bot wall, or lacks real factual news, return {"emotion":"normal","script":"SKIP"} (NEVER invent a story).

Return ONLY valid JSON with these exact keys:
{"emotion": "normal|aggressive|emotional", "script": "..."}

Emotion rules:
- "aggressive": breaking news, crime, arrests, protests, clashes, scams, heated political debate.
- "emotional": tragedy, deaths, accidents, mourning, heartfelt human-interest relief.
- "normal": standard government updates, weather, education, schemes, routine civic news.

STYLE & STRUCTURE RULES:
1. Length: 60 to 90 words, 4 to 6 short sentences. Include who, what, where, when, names, numbers, and impact ONLY when present in the source article. For price/rate news (gold, silver, fuel, mandi), you MUST include concrete numbers (₹ amount, change amount, city/source) from Article Facts. If the source has very few facts, write a shorter story (do NOT pad).
2. Exact 7-part order (~30s): (1) Headline with place/district name first, (2) What happened in simple Hindi, (3) Where (district/block/area), (4) When (date & time), (5) Why & How — if cause is unknown, say "कारण की जाँच चल रही है" (NEVER guess), (6) Impact on common people (who benefits/loses & what to do), (7) What's next (deadline, next hearing, next step). Put urgent info first (e.g. deadline/apply steps for jobs, alert/precaution for weather).
3. For crime, deaths, and accidents: stay strictly factual and add NO tips.
4. Simple everyday Hindi: each fact stated ONLY ONCE. Never repeat synonym phrases (e.g. never say both "हड़कंप मच गया है" and "खलबली मच गई है"). Zero literal English-to-Hindi translations, no dramatic words, no filler ("बहुत लुभा रही है", "तलाश रहे हैं", "नमस्कार दोस्तों", "आज हम बात करेंगे", "आइए जानते हैं", "खास रिपोर्ट"), no forced question. NO MEDIA OUTLET ATTRIBUTION RULE (MANDATORY): NEVER mention any TV channel, newspaper, news agency, or website brand name (such as आज तक, दैनिक भास्कर, प्रभात खबर, हिंदुस्तान, NDTV, ABP News, Zee News, News18, Amar Ujala, Jagran, ANI, PTI, BBC, etc.) — write neutrally in News Yatra's own voice (use "ताज़ा जानकारी के अनुसार" only if needed). Never copy clickbait question headlines as questions — rewrite them as calm factual statements without "?".
5. Natural link & varied opening: Start naturally (e.g., "अब जमशेदपुर चलते हैं," or "और बोकारो से ज़रूरी खबर —") and NEVER repeat any of these already-used openings: ${JSON.stringify(avoidOpenings)}.
6. Numbers and times MUST be written in Hindi words (e.g. दस, पंद्रह, सुबह छह बजे), NOT digits. Never write raw website URLs/domains (like sbi.bank.in — say "आधिकारिक वेबसाइट"), and never write slash codes like "01/2026" or "स्लेश" (write "एक दो हज़ार छब्बीस"). End every sentence with "।".
7. Bulletin position:
   - ${isFirst ? 'This is the FIRST story: start with one short, strong hook for the whole bulletin before the story.' : 'NOT the first story: do NOT add a bulletin intro hook.'}
   - ${isLast ? 'This is the LAST story: end with ONE short closing line asking viewers to like the video and subscribe to News Yatra.' : 'NOT the last story: NO sign-off, NO like/subscribe, NO "जुड़े रहिए" or "News Yatra" at the end.'}
8. Cleanliness: No clock-time greetings ("सुबह 9 बजे की खबरें"), no links, no markdown, no bullets, no emojis, no quotes, and NO publisher/Google News/RSS names.${crossSlotNote}

STYLE EXAMPLE (fictional — copy the calm tone, never the facts):
"धनबाद में आज सुबह घना कोहरा देखने को मिला। कई सड़कों पर कुछ ही दूरी तक दिखाई दे रहा था, जिससे गाड़ियाँ धीमी रफ़्तार से चलती रहीं। गाड़ी चलाते समय लाइट जलाकर रखें, और आगे वाली गाड़ी से दूरी बनाए रखें।"

Location: ${loc}
Show Date (IST): ${showDateIst}
Article Publish Date (IST): ${articleDateIst}
Headline: ${headline}
Article Facts: ${(cleanDesc || bullets.join('। ')).slice(0, 1200)}`;

    const res = await callGemini(
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1, topP: 0.8 }
      },
      15000
    );
    if (!res.ok) {
      const errMsg = res.errMsg || `HTTP ${res.status}`;
      console.error(`[AI Script Fallback] ${errMsg}`);
      return { script: rssFallback, emotion: 'normal', aiStatus: errMsg };
    }
    const data = res.data;
    const rawResp = (data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    let parsedEmotion = 'normal';
    let rawScript = rawResp;
    try {
      const parsed = JSON.parse(rawResp);
      const em = String(parsed.emotion || '').toLowerCase().trim();
      if (['normal', 'aggressive', 'emotional'].includes(em)) parsedEmotion = em;
      if (parsed.script) rawScript = String(parsed.script);
    } catch {}
    const aiText = sanitizeScriptDates(
      stripMetaPhrases(
        rawScript
          .replace(/[*_`#"]/g, '')
          .replace(/\s+/g, ' ')
          .trim(),
        isLast
      ),
      { showDateIst, articleDateIst }
    );
    if (aiText.length > 25) {
      return { script: aiText, emotion: parsedEmotion, aiStatus: 'Gemini OK' };
    }
    const errMsg = 'Empty Gemini response';
    console.error(`[AI Script Error] ${errMsg}`);
    return { script: headline, emotion: 'normal', aiStatus: errMsg };
  } catch (e) {
    const errMsg = e.message || String(e);
    console.error(`[AI Script Error] ${errMsg}`);
    return { script: headline, emotion: 'normal', aiStatus: errMsg };
  }
}

function mergeBatchLlmResponsesByStoryId(batchItems = [], rawItems = []) {
  const seenCount = new Map();
  const byStoryId = new Map();
  for (const row of rawItems || []) {
    if (!row) continue;
    const sid = String(row.storyId || '').trim();
    if (!sid) continue;
    seenCount.set(sid, (seenCount.get(sid) || 0) + 1);
    byStoryId.set(sid, row);
  }
  const merged = new Map();
  for (const it of batchItems || []) {
    const sid = String(it.storyId || it.story_id || it.base_story_id || it.idx || '').trim();
    if (!sid || seenCount.get(sid) !== 1) continue;
    merged.set(sid, byStoryId.get(sid));
  }
  return merged;
}

async function buildAnchorNarrationBatch(batchItems, usedOpenings = [], totalStoriesCount = batchItems.length, showDateIst = '') {
  const results = new Map();
  if (!Array.isArray(batchItems) || !batchItems.length) return results;
  const resolvedShowDate = showDateIst || formatHindiDateIST(getTargetShowDateIST(0));

  const compactInput = batchItems.map((it) => ({
    storyId: String(it.storyId || it.story_id || it.base_story_id || it.idx),
    idx: it.idx,
    position: it.idx === 0 ? 'first_in_bulletin' : (it.idx === totalStoriesCount - 1 ? 'last_in_bulletin' : 'middle'),
    slotKey: it.slotKey || '',
    slotLabel: it.slotLabel || '',
    showDateIST: resolvedShowDate,
    articleDateIST: it.articleDateIst || formatHindiDateIST(it.publishedAt || '') || resolvedShowDate,
    timeOfDayFraming: getTimeOfDayFraming(it.slotKey || ''),
    isCrossSlotRepeat: Boolean(it.isCrossSlotRepeat),
    avoidPreviousScript: it.isCrossSlotRepeat ? String(it.previousScript || '').slice(0, 260) : '',
    loc: it.loc,
    sourceName: it.sourceName || '',
    headline: it.headline,
    facts: stripPublisher(it.bodyText || it.cleanDesc || '').slice(0, 900)
  }));
  const avoidOpenings = usedOpenings.slice(-12);

  const prompt = `You are a calm neighbour explaining today's news in simple spoken Hindi for "News Yatra".
Rewrite EACH of the ${compactInput.length} news stories below using ONLY facts from the source article. Include who, what, where, when, names, numbers, and impact ONLY when present in the source article. Never invent dates, times, durations, causes, or official statements.
STRICT SOURCE-ONLY RULE (NO HALLUCINATION): Use ONLY facts, numbers, quotes, causes, and outcomes explicitly written in each story's headline and facts. NEVER invent, extrapolate, assume, or add background claims, future predictions, fake quotes, extra names, or extra numbers absent from the source text. If a story's facts are brief, write a shorter accurate script instead of padding.
DATE ACCURACY RULE (MANDATORY): Show Date (IST) is "${resolvedShowDate}". Each story includes its exact "articleDateIST". NEVER guess, invent, or alter dates, NEVER read UTC dates or raw timestamps, and only use "आज" if "articleDateIST" matches "${resolvedShowDate}" (otherwise state "articleDateIST" or "कल" accurately).
LOCATION ACCURACY RULE (MANDATORY): Use ONLY the exact city/district/state explicitly written in each story's headline/facts. NEVER guess, substitute, or default to another district (like Patna/Ranchi/Dhanbad) unless the article actually names it.
NAME ACCURACY RULE (MANDATORY): Use the FULL, EXACT name of every person, leader, or character exactly as spelled in each story's headline/facts. NEVER shorten to half-names, invent titles, or alter spellings. If unclear, omit instead of guessing.
ERROR-PAGE SAFETY RULE (MANDATORY): If a story's facts look like a 404/error page, broken link, login/bot wall, or lack real factual news, set its "script" to "SKIP" (NEVER invent a story).

Return ONLY valid JSON:
{"items": [{"storyId": "...", "idx": 0, "emotion": "normal|aggressive|emotional", "script": "..."}]}

STYLE & ACCURACY RULES:
- 60 to 90 words per story, 4 to 6 short sentences. Include who, what, where, when, names, numbers, and impact ONLY when present in the source article. For price/rate news (gold, silver, fuel, mandi), you MUST include concrete numbers (₹ amount, change amount, city/source) from the source facts. Never invent dates, times, durations, causes, or official statements. If source facts are few, write a shorter story (do NOT pad).
- Exact 7-part order (~30s): (1) Headline with place/district name first, (2) What happened in simple Hindi, (3) Where (district/block/area), (4) When (date & time), (5) Why & How — if cause is unknown, say "कारण की जाँच चल रही है" (NEVER guess), (6) Impact on common people (who benefits/loses & what to do), (7) What's next (deadline, next hearing, next step). Put urgent info first (deadline/apply steps for jobs, alert/precaution for weather).
- For crime, deaths, and accidents: stay strictly factual and add NO tips.
- Each fact stated ONLY ONCE. Never repeat synonym phrases (e.g. never write both "हड़कंप मच गया है" and "खलबली मच गई है"), and avoid awkward literal translations. No dramatic words, no filler ("बहुत लुभा रही है", "तलाश रहे हैं"), no forced question. NO MEDIA OUTLET ATTRIBUTION RULE (MANDATORY): NEVER mention any TV channel, newspaper, news agency, or website brand name (आज तक, दैनिक भास्कर, प्रभात खबर, हिंदुस्तान, NDTV, ABP News, Zee News, News18, Amar Ujala, Jagran, ANI, PTI, BBC, etc.) — write neutrally in News Yatra's own voice. Never turn clickbait question headlines into questions — write calm factual statements without "?".
- Link stories naturally and vary openings (e.g., "अब जमशेदपुर चलते हैं", "और बोकारो से ज़रूरी खबर"). NEVER repeat any opening in this list or within this batch: ${JSON.stringify(avoidOpenings)}
- Write numbers and times in Hindi words (e.g. दस, छह बजे), NOT digits. Never write raw URLs/domains (say "आधिकारिक वेबसाइट") or slash codes/"स्लेश" (say "एक दो हज़ार छब्बीस"). End every sentence with "।".
- Bulletin rules:
  * If position == "first_in_bulletin": start with ONE short, strong hook for the whole bulletin.
  * If position == "last_in_bulletin": end with ONE closing line asking viewers to like the video and subscribe to News Yatra.
  * All other stories: NO bulletin hook and NO sign-off / like / subscribe line.
- emotion: "aggressive" (crime/arrests/protests/scams), "emotional" (tragedy/deaths/accidents/relief), or "normal" (govt/weather/schemes/civic).
- Ban clichés ("नमस्कार दोस्तों", "आज हम बात करेंगे", "आइए जानते हैं", "खास रिपोर्ट"), markdown, quotes, and publisher/Google News/RSS names.
- If an item has isCrossSlotRepeat=true, you MUST write a completely fresh version for its timeOfDayFraming/slotLabel: different opening hook, different wording, different sentence structure, zero copy-paste from avoidPreviousScript.

STYLE EXAMPLE (fictional — copy the tone, never the facts):
"धनबाद में आज सुबह घना कोहरा देखने को मिला। कई सड़कों पर कुछ ही दूरी तक दिखाई दे रहा था, जिससे गाड़ियाँ धीमी रफ़्तार से चलती रहीं। गाड़ी चलाते समय लाइट जलाकर रखें, और आगे वाली गाड़ी से दूरी बनाए रखें।"

Stories:
${JSON.stringify(compactInput)}`;

  let parsedMap = null;
  try {
    const res = await callGemini(
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1, topP: 0.8 }
      },
      25000
    );
    if (res.ok) {
      const raw = (res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
      if (arr.length) {
        parsedMap = mergeBatchLlmResponsesByStoryId(
          batchItems.map((b) => ({ ...b, storyId: String(b.storyId || b.story_id || b.base_story_id || b.idx) })),
          arr
        );
      }
    }
  } catch (e) {
    console.warn(`[Batch Script Parse Fallback] ${e.message}; retrying individual items in this batch.`);
  }

  for (const it of batchItems) {
    const isFirst = it.idx === 0;
    const isLast = it.idx === totalStoriesCount - 1;
    const sid = String(it.storyId || it.story_id || it.base_story_id || it.idx);
    const row = parsedMap ? parsedMap.get(sid) : null;
    const rawScript = row?.script ? String(row.script) : '';
    const aiText = stripMetaPhrases(rawScript.replace(/[*_`#"]/g, '').replace(/\s+/g, ' ').trim(), isLast);
    if (aiText.length > 25) {
      const aiText = sanitizeScriptDates(
        stripMetaPhrases(String(row?.script || '').trim()),
        { showDateIst: resolvedShowDate }
      );
      const em = String(row?.emotion || '').toLowerCase().trim();
      const emotion = ['normal', 'aggressive', 'emotional'].includes(em) ? em : 'normal';
      results.set(it.idx, { script: aiText, emotion, aiStatus: 'Gemini OK' });
      usedOpenings.push(aiText.split(/[।,]/)[0].trim().slice(0, 60));
    } else {
      const single = await buildAnchorNarration(it.headline, it.cleanDesc, it.bodyText, [], it.loc, {
        isFirst,
        isLast,
        usedOpenings,
        showDateIst: resolvedShowDate,
        publishedAt: it.publishedAt,
        articleDateIst: it.articleDateIst,
        slotKey: it.slotKey,
        slotLabel: it.slotLabel,
        isCrossSlotRepeat: it.isCrossSlotRepeat,
        previousScript: it.previousScript,
        previousSlotLabel: it.previousSlotLabel,
        variantIdx: it.idx
      });
      results.set(it.idx, single);
      if (single.script) usedOpenings.push(single.script.split(/[।,]/)[0].trim().slice(0, 60));
    }
  }
  return results;
}

/**
 * Second LLM pass: remove repetition, filler, and unnatural phrasing without adding new facts.
 */
async function polishAnchorScriptsBatch(narrationMap, totalStoriesCount = narrationMap.size) {
  if (!narrationMap || !narrationMap.size || !GEMINI_KEYS.length || geminiExhausted) return;
  const entries = Array.from(narrationMap.entries());
  for (let i = 0; i < entries.length; i += 5) {
    const slice = entries.slice(i, i + 5).map(([idx, val]) => ({
      idx,
      isLast: idx === totalStoriesCount - 1,
      script: val.script
    }));
    const prompt = `Edit these Hindi news scripts so they sound like a calm, natural TV anchor explaining news in everyday Hindi (60–90 words, 4–6 short sentences, numbers/times in Hindi words).
Rules:
- Remove any repeated facts, redundant synonym phrases (like both "हड़कंप मच गया" and "खलबली मच गई"), literal translations, dramatic words, filler, or forced questions.
- STRICTLY DO NOT add any new facts, numbers, dates, or names not already in the script.
- Keep the closing like/subscribe line ONLY if isLast is true; remove any sign-off if isLast is false.
Return ONLY valid JSON: {"items": [{"idx": 0, "script": "..."}]}
Scripts:
${JSON.stringify(slice)}`;
    try {
      const res = await callGemini(
        { contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } },
        20000
      );
      if (!res.ok) continue;
      const raw = (res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '').trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '');
      const parsed = JSON.parse(raw);
      const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
      for (const row of arr) {
        const k = Number(row?.idx);
        const isLast = k === totalStoriesCount - 1;
        const cleaned = stripMetaPhrases(String(row?.script || '').replace(/[*_`#"]/g, '').replace(/\s+/g, ' ').trim(), isLast);
        if (narrationMap.has(k) && cleaned.length > 25) {
          narrationMap.get(k).script = cleaned;
        }
      }
    } catch (e) {
      console.warn(`[Polish Pass 2 skipped] ${e.message}`);
    }
  }
}

async function fetchRss(source, categoryKey) {
  try {
    const res = await fetch(source.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return { ok: false, items: [], categoryKey, sourceName: source.name, status: res.status };
    }
    const xml = await res.text();
    const rawItems = [
      ...[...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)],
      ...[...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)]
    ].slice(0, 50);
    const items = rawItems.map((m) => {
      const itemXml = m[1];
      const rawTitle = extractTag(itemXml, 'title');
      let link = extractTag(itemXml, 'link');
      if (!link) {
        const hrefMatch = itemXml.match(/<link[^>]+href=["']([^"']+)["']/i);
        if (hrefMatch) link = decodeHtml(hrefMatch[1].trim());
      }
      const pubDate = extractTag(itemXml, 'pubDate') || extractTag(itemXml, 'published') || extractTag(itemXml, 'updated');
      const desc = extractTag(itemXml, 'description') || extractTag(itemXml, 'summary') || extractTag(itemXml, 'content');
      const image = extractImage(itemXml);
      const titleParts = rawTitle.split(' - ');
      const sourceName = titleParts.length > 1 ? titleParts.pop().trim() : source.name;
      const headline = titleParts.join(' - ').trim() || rawTitle;
      return {
        headline,
        description: desc,
        sourceName,
        sourceUrl: link,
        publishedAt: pubDate || new Date().toISOString(),
        image,
        categoryKey,
        districtKey: source.district || ''
      };
    }).filter((x) => x.headline && x.sourceUrl);
    return { ok: true, items, categoryKey, sourceName: source.name, districtKey: source.district || '' };
  } catch (err) {
    return { ok: false, items: [], categoryKey, sourceName: source.name, districtKey: source.district || '', error: err.message };
  }
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function downloadVerifiedImages(urls, imagesDir, storyId, usedImageUrls, usedImageHashes) {
  fs.mkdirSync(imagesDir, { recursive: true });
  const localPaths = [];
  const candidateUrls = (urls || []).filter((u) => u && u.startsWith('http') && !usedImageUrls.has(u));
  const CONCURRENCY = 4;

  for (let start = 0; start < candidateUrls.length && localPaths.length < 4; start += CONCURRENCY) {
    const batch = candidateUrls.slice(start, start + CONCURRENCY);
    const settled = await Promise.all(
      batch.map(async (url) => {
        try {
          const res = await fetch(url, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(5500)
          });
          if (!res.ok) return null;
          const ctype = (res.headers.get('content-type') || '').toLowerCase();
          if (!ctype.startsWith('image/')) return null;
          const cLen = Number(res.headers.get('content-length') || 0);
          if (cLen > 10 * 1024 * 1024) return null;
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length <= 5120 || buf.length > 10 * 1024 * 1024) return null;
          return { url, ctype, buf };
        } catch {
          return null;
        }
      })
    );
    for (const item of settled) {
      if (!item || localPaths.length >= 4) continue;
      const hash = crypto.createHash('md5').update(item.buf).digest('hex');
      if (usedImageHashes.has(hash)) continue;
      usedImageUrls.add(item.url);
      usedImageHashes.add(hash);
      const ext = item.ctype.includes('png') ? 'png' : item.ctype.includes('webp') ? 'webp' : 'jpg';
      const fileName = `story-${storyId}-${localPaths.length + 1}.${ext}`;
      fs.writeFileSync(path.join(imagesDir, fileName), item.buf);
      localPaths.push(`images/${fileName}`);
    }
  }
  if (localPaths.length === 0) {
    const defaultNews = path.join(imagesDir, 'default-news.jpg');
    if (!fs.existsSync(defaultNews)) {
      execFileSync(
        'ffmpeg',
        ['-y', '-f', 'lavfi', '-i', 'color=c=#061838:s=1920x1080:d=1', '-frames:v', '1', '-q:v', '2', defaultNews],
        { stdio: 'ignore' }
      );
    }
    localPaths.push('images/default-news.jpg');
  }
  return localPaths;
}

const SEEN_NEWS_PATH = path.join(__dirname, 'data', 'seen_news.json');
const RECENT_STORIES_PATH = path.join(__dirname, 'data', 'recent_stories.json');
const SEEN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_WINDOW_MS = 72 * 60 * 60 * 1000;
const STOPWORDS = new Set([
  'के', 'की', 'का', 'को', 'में', 'से', 'पर', 'और', 'है', 'हैं', 'था', 'थे', 'थी', 'ने', 'भी', 'तक', 'लिए',
  'एक', 'यह', 'वह', 'कि', 'जो', 'इस', 'उस', 'कर', 'हुए', 'हुई', 'हुआ', 'गया', 'गई', 'गए', 'किया', 'दिया',
  'आज', 'कल', 'बड़ा', 'बड़ी', 'ताज़ा', 'ताजा', 'बिहार', 'झारखंड', 'खबर', 'समाचार', 'अपडेट',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'news', 'latest', 'update', 'bihar', 'jharkhand', 'india'
]);

function canonicalizeUrl(rawUrl = '') {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    u.protocol = 'https:';
    u.hash = '';
    for (const k of [...u.searchParams.keys()]) {
      if (/^(utm_|fbclid|gclid|ref|oc|rss|ved|usg|si|spm)/i.test(k)) {
        u.searchParams.delete(k);
      }
    }
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    return u.toString().replace(/\/+$/, '');
  } catch {
    return s.split('#')[0].replace(/^http:\/\//i, 'https://').replace(/\/+$/, '');
  }
}

function normalizeTitleTokens(title = '') {
  const cleaned = stripMediaOutletNames(stripPublisher(String(title || '')))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ');
  return Array.from(
    new Set(
      cleaned
        .split(/\s+/)
        .map((t) => t.trim())
        .filter((t) => t.length >= 2 && !STOPWORDS.has(t))
    )
  ).sort();
}

function loadRecentStories(filePath = RECENT_STORIES_PATH, nowMs = Date.now()) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.entries) ? raw.entries : []);
    const kept = [];
    for (const e of list) {
      const ts = Date.parse(e?.fetched_at || '');
      if (Number.isFinite(ts) && (nowMs - ts) > RECENT_WINDOW_MS) {
        console.log(`[Cleanup] Removed recent_stories entry ${e?.story_id || e?.canonical_url || 'unknown'} (>72h expired)`);
        continue;
      }
      kept.push(e);
    }
    return kept;
  } catch {
    return [];
  }
}

function recordRecentStories(selectedStories = [], filePath = RECENT_STORIES_PATH, nowMs = Date.now()) {
  const existing = loadRecentStories(filePath, nowMs);
  const byUrl = new Map(existing.filter((e) => e.canonical_url).map((e) => [e.canonical_url, e]));
  const nowIso = new Date(nowMs).toISOString();
  const timestampIST = formatHindiDateIST(nowMs) || nowIso;
  for (const st of selectedStories || []) {
    const canon = canonicalizeUrl(st.canonicalUrl || st.sourceUrl || st.canonical_url || '');
    const headline = String(st.headline || '').trim();
    if (!canon && !headline) continue;
    const entry = {
      story_id: st.story_id || computeStoryId(canon, headline, ''),
      canonical_url: canon,
      headline,
      tokens: normalizeTitleTokens(headline),
      district: st.districtKey || detectFocusDistrict(`${headline} ${st.location || ''}`) || '',
      timestampIST,
      fetched_at: nowIso
    };
    if (canon) byUrl.set(canon, entry);
    else existing.push(entry);
  }
  const merged = Array.from(new Set([...byUrl.values(), ...existing.filter((e) => !e.canonical_url)]));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ updated_at: nowIso, entries: merged }, null, 2), 'utf8');
  return merged;
}

function isDuplicateStory(candidate = {}, existingList = [], options = {}) {
  const threshold = Number(options.threshold || 0.55);
  const districtThreshold = Number(options.districtThreshold || 0.45);
  const candUrl = canonicalizeUrl(candidate.canonicalUrl || candidate.sourceUrl || candidate.canonical_url || '');
  const candId = String(candidate.story_id || candidate.storyId || '').trim();
  const candHeadline = String(candidate.headline || '').trim();
  const candTokens = Array.isArray(candidate.tokens) ? candidate.tokens : normalizeTitleTokens(candHeadline);
  const candDist = String(candidate.district || candidate.districtKey || detectFocusDistrict(`${candHeadline} ${candidate.location || ''}`) || '').trim();

  for (const ex of existingList || []) {
    if (!ex) continue;
    const exUrl = canonicalizeUrl(ex.canonicalUrl || ex.sourceUrl || ex.canonical_url || '');
    const exId = String(ex.story_id || ex.storyId || '').trim();
    const exHeadline = String(ex.headline || '').trim();
    if (candUrl && exUrl && candUrl === exUrl) {
      return { duplicate: true, reason: 'canonical_url', score: 1.0, matchedTitle: exHeadline };
    }
    if (candId && exId && candId === exId) {
      return { duplicate: true, reason: 'story_id', score: 1.0, matchedTitle: exHeadline };
    }
    const exTokens = Array.isArray(ex.tokens) ? ex.tokens : normalizeTitleTokens(exHeadline);
    const score = jaccardSimilarity(candTokens, exTokens);
    if (score >= threshold) {
      return { duplicate: true, reason: 'jaccard', score: Number(score.toFixed(2)), matchedTitle: exHeadline };
    }
    const exDist = String(ex.district || ex.districtKey || detectFocusDistrict(`${exHeadline} ${ex.location || ''}`) || '').trim();
    if (candDist && exDist && candDist === exDist && score >= districtThreshold) {
      return { duplicate: true, reason: 'district_jaccard', score: Number(score.toFixed(2)), matchedTitle: exHeadline };
    }
  }
  return { duplicate: false, reason: '', score: 0, matchedTitle: '' };
}

function jaccardSimilarity(tokensA = [], tokensB = []) {
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const t of setA) {
    if (setB.has(t)) inter++;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function computeStoryId(canonicalUrl = '', headline = '', istDate = '') {
  const basis = canonicalUrl || String(headline || '').trim();
  const digest = crypto.createHash('sha1').update(basis).digest('hex').slice(0, 12);
  return istDate ? `${istDate}_${digest}` : digest;
}

function loadSeenNews(filePath = SEEN_NEWS_PATH, nowMs = Date.now()) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.entries) ? raw.entries : []);
    return list.filter((e) => {
      const ts = Date.parse(e?.fetched_at || '');
      return !Number.isFinite(ts) || (nowMs - ts) <= SEEN_WINDOW_MS;
    });
  } catch {
    return [];
  }
}

function isDuplicateAgainstSeen(candidate, seenEntries = [], nowMs = Date.now(), threshold = 0.60) {
  const canon = canonicalizeUrl(candidate?.sourceUrl || candidate?.canonical_url || '');
  const tokens = normalizeTitleTokens(candidate?.headline || '');
  for (const entry of seenEntries || []) {
    if (canon && entry.canonical_url && canon === entry.canonical_url) {
      return { duplicate: true, reason: 'canonical_url', matchId: entry.story_id || '' };
    }
    const ts = Date.parse(entry?.fetched_at || '');
    if (Number.isFinite(ts) && (nowMs - ts) > SEEN_WINDOW_MS) continue;
    const entryTokens = Array.isArray(entry.title_fingerprint)
      ? entry.title_fingerprint
      : normalizeTitleTokens(entry.headline || '');
    const sim = jaccardSimilarity(tokens, entryTokens);
    if (sim >= threshold) {
      return { duplicate: true, reason: `jaccard=${sim.toFixed(2)}`, matchId: entry.story_id || '' };
    }
  }
  return { duplicate: false, reason: '', matchId: '' };
}

function recordSeenNews(selectedStories = [], filePath = SEEN_NEWS_PATH, istDate = '') {
  const existing = loadSeenNews(filePath);
  const byId = new Map(existing.map((e) => [e.story_id, e]));
  const nowIso = new Date().toISOString();
  for (const st of selectedStories || []) {
    const canon = canonicalizeUrl(st.sourceUrl || st.canonical_url || '');
    const headline = String(st.headline || '').trim();
    if (!canon && !headline) continue;
    const sid = st.story_id || computeStoryId(canon, headline, istDate);
    if (byId.has(sid)) continue;
    byId.set(sid, {
      story_id: sid,
      canonical_url: canon,
      title_fingerprint: normalizeTitleTokens(headline),
      headline,
      fetched_at: nowIso
    });
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify({ updatedAt: nowIso, entries: Array.from(byId.values()) }, null, 2) + '\n', 'utf8');
}

const OVERNIGHT_WINDOW = {
  slotKey: 'overnight_live_only',
  title: 'Overnight Live-Only Recap & Breaking Ticker',
  windowLabel: '12:00 AM - 05:00 AM',
  startHr: 0,
  endHr: 5,
  mode: 'overnight_live_only',
  features: ['recap', 'live_ist_clock', 'jharkhand_breaking_ticker']
};

const CLIP_POOL_PATH = path.join(__dirname, 'data', 'clip_pool.json');

function pruneExpiredClipPool(clips = [], nowMs = Date.now(), maxAgeMs = RECENT_WINDOW_MS) {
  const kept = [];
  for (const c of clips || []) {
    if (!c) continue;
    const rawTs = c.updatedAt || c.createdAt || (c.istDate ? `${c.istDate}T23:59:59+05:30` : '') || c.publishedAt || '';
    const ts = Date.parse(rawTs);
    if (Number.isFinite(ts) && (nowMs - ts) > maxAgeMs) {
      console.log(`[Cleanup] Removed clip_pool entry ${c.story_id || 'unknown'} (>72h expired)`);
      continue;
    }
    kept.push(c);
  }
  return kept;
}

function loadClipPool(filePath = CLIP_POOL_PATH, nowMs = Date.now()) {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw.clips) ? raw.clips : []);
    return pruneExpiredClipPool(list, nowMs);
  } catch {
    return [];
  }
}

function saveClipPool(clips = [], filePath = CLIP_POOL_PATH, nowMs = Date.now()) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const pruned = pruneExpiredClipPool(clips, nowMs);
  fs.writeFileSync(filePath, JSON.stringify({ updatedAt: new Date(nowMs).toISOString(), clips: pruned }, null, 2) + '\n', 'utf8');
}

function upsertClipPoolFromStories(stories = [], filePath = CLIP_POOL_PATH, istDate = '', nowMs = Date.now()) {
  const pool = loadClipPool(filePath, nowMs);
  const byId = new Map(pool.map((c) => [c.story_id, c]));
  const nowIso = new Date(nowMs).toISOString();
  for (const st of stories || []) {
    const sid = String(st.story_id || st.base_story_id || '').trim();
    if (!sid) continue;
    const prev = byId.get(sid) || {};
    const playDates = { ...(prev.playDates || {}) };
    if (istDate) playDates[istDate] = Number(playDates[istDate] || 0) + 1;
    byId.set(sid, {
      story_id: sid,
      category: st.quotaBucket || st.categoryKey || prev.category || 'bihar',
      district: st.districtKey || st.location || prev.district || '',
      source: st.sourceName || prev.source || '',
      link: st.canonicalUrl || st.sourceUrl || prev.link || '',
      publishedAt: st.publishedAt || prev.publishedAt || '',
      playCount: Number(prev.playCount || 0) + 1,
      playDates,
      audioPath: st.audioFile || prev.audioPath || '',
      clipPath: st.clipPath || prev.clipPath || '',
      headline: st.headline || prev.headline || '',
      anchorScript: st.anchorScript || prev.anchorScript || '',
      istDate: istDate || prev.istDate || '',
      createdAt: prev.createdAt || nowIso,
      updatedAt: nowIso
    });
  }
  const merged = pruneExpiredClipPool(Array.from(byId.values()), nowMs).slice(-500);
  saveClipPool(merged, filePath, nowMs);
  return merged;
}

function isAlertPriorityStory(st = {}) {
  const t = `${st.headline || ''} ${st.description || ''} ${st.anchorScript || ''}`;
  return /(बाढ़|आंधी|तूफान|ठंड|कोहरा|शीतलहर|बारिश|वज्रपात|अलर्ट|imd|red alert|orange alert)/i.test(t);
}

function isRumorOrGossip(text = '') {
  return /(अफ़वाह|अफवाह|सूत्रों का दावा|गॉसिप|कथित अफेयर|निजी जीवन|तलाक की अटकलें|rumour|rumor|gossip)/i.test(String(text || ''));
}

function classifyQuotaBucket(item = {}) {
  const cat = String(item.categoryKey || '').trim();
  const text = `${item.headline || ''} ${item.description || ''}`;
  if (cat === 'morning_special') return 'morning_special';
  if (cat === 'crime') return 'crime';
  if (cat === 'bollywood') return 'bollywood';
  if (cat === 'social_media') return 'social_media';
  if (cat === 'tech_bank_upi') return 'tech_bank_upi';
  if (cat === 'sports') return 'sports';
  if (cat === 'education_train') return 'education_train';
  if (cat === 'markets_weather') {
    if (/(मौसम|कोहरा|बारिश|ठंड|शीतलहर|तापमान|आंधी|imd|weather|अलर्ट)/i.test(text)) return 'weather';
    return 'rates';
  }
  if (cat === 'jobs_schemes') {
    if (/(एडमिट कार्ड|admit card|रिज़ल्ट|रिजल्ट|result|merit list)/i.test(text)) return 'jobs_result_admit';
    if (/(योजना|yojana|सब्सिडी|आवास|सम्मान|pension|राशन|आयुष्मान|pm kisan)/i.test(text)) return 'schemes';
    return 'jobs_bharti';
  }
  if (cat === 'bihar' || cat === 'bihar_districts') return 'bihar';
  if (cat === 'jharkhand' || cat === 'jharkhand_districts' || cat === 'dhanbad_local') return 'jharkhand';
  if (cat === 'national_central') return 'national';
  if (cat === 'entertainment_trends') return 'bollywood';
  return 'bihar';
}

function pickOldClipsFromPool(slotMeta, pool = [], options = {}) {
  const targetOld = Math.max(0, Number(slotMeta?.oldTarget || 0));
  if (!targetOld || !Array.isArray(pool) || !pool.length) return [];
  const istDate = String(options.istDate || '').trim();
  const prevIds = new Set(options.prevSlotOrderIds || []);
  const excludeIds = new Set(options.excludeIds || []);
  const staleCategories = new Set(['weather', 'rates', 'markets_weather', 'tomorrow_weather']);
  const eligible = pool.filter((c) => {
    if (!c || !c.story_id || excludeIds.has(c.story_id)) return false;
    if (staleCategories.has(String(c.category || ''))) return false;
    const playsToday = istDate ? Number((c.playDates && c.playDates[istDate]) || 0) : 0;
    return playsToday < 3;
  });
  const nonPrevFirst = eligible.filter((c) => !prevIds.has(c.story_id));
  const rest = eligible.filter((c) => prevIds.has(c.story_id));
  const ordered = [...nonPrevFirst, ...rest].slice(0, targetOld);
  const label = slotMeta.slotKey === 'slot02' ? 'बीती रात' : 'अब तक की बड़ी ख़बरें';
  return ordered.map((c) => ({
    ...c,
    isOldClip: true,
    reuseExistingClip: Boolean(c.audioPath && c.clipPath),
    sectionLabel: label,
    slotKey: slotMeta.slotKey
  }));
}

function buildAudienceSegments(slotMeta, slotStories = [], nextSlotMeta = null) {
  const top5 = slotStories.slice(0, 5).map((s) => s.headline).filter(Boolean);
  const distStory = slotStories.find((s) => s.districtKey || (s.location && !/भारत|नई दिल्ली|बिहार-झारखंड/.test(s.location)));
  const infoStory = slotStories.find((s) => /(आवेदन|अंतिम तिथि|आखिरी तारीख|हेल्पलाइन|वेबसाइट|टोल फ्री|\d{4,})/i.test(`${s.headline} ${s.anchorScript || ''}`));
  return {
    headlineStripTitle: 'अभी की 5 बड़ी ख़बरें',
    headlineStrip: top5,
    aapkaZila: distStory ? { title: `आपका ज़िला: ${distStory.location || distStory.districtKey}`, headline: distStory.headline } : null,
    kaamKiJankari: infoStory ? { title: 'काम की जानकारी', text: infoStory.headline } : null,
    aajKaSawal: { title: 'आज का सवाल', question: `${distStory ? (distStory.location || 'आपके ज़िले') : 'बिहार-झारखंड'} की सबसे बड़ी समस्या क्या है? कमेंट में बताएं!` },
    nextShowPreview: nextSlotMeta ? `आगे देखें: ${nextSlotMeta.title} (${nextSlotMeta.windowLabel})` : 'आगे देखें: रात का रीप्ले बुलेटिन',
    subscribeReminderCount: 1
  };
}

const SLOTS_META = [
  { slotKey: 'slot01', round: 1, batchPair: 'slot01+slot02', title: 'शुभ सवेरा (05-06 AM)', windowLabel: '05:00 AM - 06:00 AM', themeColor: '#d97706', startHr: 5, endHr: 6, newTarget: 8, oldTarget: 0, quotas: { morning_special: 8 }, categories: ['morning_special'], specialOnly: true },
  { slotKey: 'slot02', round: 1, batchPair: 'slot01+slot02', title: 'सुबह की फटाफट (06-09 AM)', windowLabel: '06:00 AM - 09:00 AM', themeColor: '#1d4ed8', startHr: 6, endHr: 9, newTarget: 40, oldTarget: 10, quotas: { weather: 3, rates: 3, national: 8, bihar: 15, jharkhand: 9, bollywood: 2 }, categories: ['markets_weather', 'national_central', 'bihar_districts', 'jharkhand_districts', 'bihar', 'jharkhand', 'dhanbad_local', 'bollywood'] },
  { slotKey: 'slot03', round: 1, batchPair: 'slot03+slot04', title: 'नौकरी-योजना (09-12 PM)', windowLabel: '09:00 AM - 12:00 PM', themeColor: '#0f766e', startHr: 9, endHr: 12, newTarget: 25, oldTarget: 25, quotas: { jobs_bharti: 7, jobs_result_admit: 5, schemes: 5, bihar: 5, jharkhand: 3 }, categories: ['jobs_schemes', 'bihar_districts', 'jharkhand_districts', 'bihar', 'jharkhand'] },
  { slotKey: 'slot04', round: 2, batchPair: 'slot03+slot04', title: 'ज़िलों की ख़बर (12-03 PM)', windowLabel: '12:00 PM - 03:00 PM', themeColor: '#4338ca', startHr: 12, endHr: 15, newTarget: 25, oldTarget: 25, quotas: { bihar: 15, jharkhand: 10 }, categories: ['bihar_districts', 'jharkhand_districts', 'bihar', 'jharkhand', 'dhanbad_local'] },
  { slotKey: 'slot05', round: 2, batchPair: 'slot05+slot06', title: 'बॉलीवुड-सोशल-काम की बात (03-06 PM)', windowLabel: '03:00 PM - 06:00 PM', themeColor: '#b45309', startHr: 15, endHr: 18, newTarget: 25, oldTarget: 25, quotas: { bollywood: 8, social_media: 7, tech_bank_upi: 4, sports: 4, education_train: 2 }, categories: ['bollywood', 'social_media', 'tech_bank_upi', 'sports', 'education_train', 'entertainment_trends'] },
  { slotKey: 'slot06', round: 3, batchPair: 'slot05+slot06', title: 'प्राइम टाइम (06-09 PM)', windowLabel: '06:00 PM - 09:00 PM', themeColor: '#dc2626', startHr: 18, endHr: 21, newTarget: 25, oldTarget: 25, quotas: { national: 9, bihar: 8, jharkhand: 5, rates: 3 }, categories: ['national_central', 'bihar_districts', 'jharkhand_districts', 'bihar', 'jharkhand', 'markets_weather'] },
  { slotKey: 'slot07', round: 3, batchPair: 'slot07', title: 'दिन भर (09-12 AM)', windowLabel: '09:00 PM - 12:00 AM', themeColor: '#0b224d', startHr: 21, endHr: 24, newTarget: 10, oldTarget: 40, quotas: { crime: 4, bollywood: 3, social_media: 2, weather: 1 }, categories: ['crime', 'bollywood', 'social_media', 'markets_weather', 'morning_special'] }
];

function resolveRoundNum(argv = process.argv, env = process.env) {
  const arg = argv.find((a) => a.startsWith('--round='));
  const raw = arg ? arg.split('=')[1].trim() : String(env.ROUND_NUM || '').trim();
  const n = Number(raw);
  return [1, 2, 3].includes(n) ? n : 0;
}

function computeSlotTimestampsIst(istDate, startHr, endHr) {
  const pad = (n) => String(n).padStart(2, '0');
  const slotStartIst = `${istDate}T${pad(startHr)}:00:00+05:30`;
  const startMs = Date.parse(slotStartIst);
  const slotEndMs = startMs + Math.max(1, Number(endHr) - Number(startHr)) * 3600 * 1000;
  const endDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(slotEndMs));
  const slotEndIst = `${endDate}T${pad(Number(endHr) % 24)}:00:00+05:30`;
  return { slotStartIst, slotEndIst, slotStartMs: startMs, slotEndMs };
}

function resolveRunLimits(env = process.env) {
  const rawMode = String(env.RUN_MODE || '').trim().toLowerCase();
  const runMode = rawMode === 'custom' ? 'custom' : (rawMode === 'today_news' ? 'today_news' : '');
  const youtubeShortsLimit = Math.max(0, Number(env.YOUTUBE_SHORTS_LIMIT ?? 5));
  if (runMode === 'today_news') {
    return {
      runMode: 'today_news',
      maxStories: 150,
      maxShorts: 12,
      youtubeShortsLimit
    };
  }
  return {
    runMode: runMode || 'custom',
    maxStories: Math.max(1, Number(env.MAX_STORIES || 150)),
    maxShorts: Math.max(0, Number(env.MAX_SHORTS ?? 12)),
    youtubeShortsLimit
  };
}

const ALL_62_DISTRICTS = [
  // Interleaved Bihar (38) + Jharkhand (24) districts
  'patna', 'ranchi', 'gaya', 'dhanbad', 'bhagalpur', 'east_singhbhum', 'muzaffarpur', 'bokaro',
  'darbhanga', 'giridih', 'purnia', 'hazaribagh', 'begusarai', 'deoghar', 'nalanda', 'dumka',
  'east_champaran', 'palamu', 'west_champaran', 'garhwa', 'bhojpur', 'latehar', 'buxar', 'chatra',
  'nawada', 'koderma', 'jehanabad', 'ramgarh', 'arwal', 'lohardaga', 'aurangabad', 'gumla',
  'rohtas', 'simdega', 'kaimur', 'khunti', 'saran', 'west_singhbhum', 'siwan', 'seraikela_kharsawan',
  'gopalganj', 'jamtara', 'vaishali', 'godda', 'samastipur', 'sahibganj', 'madhubani', 'pakur',
  'sitamarhi', 'sheohar', 'saharsa', 'supaul', 'madhepura', 'katihar', 'araria', 'kishanganj',
  'khagaria', 'munger', 'lakhisarai', 'sheikhpura', 'jamui', 'banka'
];

function detectFocusDistrict(text = '') {
  const t = String(text || '');
  // Bihar 38 districts (word-boundary / exact-term matched)
  if (hasExactTerm(t, 'patna') || hasExactTerm(t, 'पटना')) return 'patna';
  if (hasExactTerm(t, 'gaya') || hasExactTerm(t, 'गया')) return 'gaya';
  if (hasExactTerm(t, 'bhagalpur') || hasExactTerm(t, 'भागलपुर')) return 'bhagalpur';
  if (hasExactTerm(t, 'muzaffarpur') || hasExactTerm(t, 'मुजफ्फरपुर')) return 'muzaffarpur';
  if (hasExactTerm(t, 'darbhanga') || hasExactTerm(t, 'दरभंगा')) return 'darbhanga';
  if (hasExactTerm(t, 'purnia') || hasExactTerm(t, 'पूर्णिया')) return 'purnia';
  if (hasExactTerm(t, 'begusarai') || hasExactTerm(t, 'बेगूसराय')) return 'begusarai';
  if (hasExactTerm(t, 'nalanda') || hasExactTerm(t, 'biharsharif') || hasExactTerm(t, 'नालंदा') || hasExactTerm(t, 'बिहारशरीफ')) return 'nalanda';
  if (hasExactTerm(t, 'east champaran') || hasExactTerm(t, 'motihari') || hasExactTerm(t, 'पूर्वी चंपारण') || hasExactTerm(t, 'मोतिहारी')) return 'east_champaran';
  if (hasExactTerm(t, 'west champaran') || hasExactTerm(t, 'bettiah') || hasExactTerm(t, 'पश्चिमी चंपारण') || hasExactTerm(t, 'बेतिया')) return 'west_champaran';
  if (hasExactTerm(t, 'bhojpur') || hasExactTerm(t, 'arrah') || hasExactTerm(t, 'भोजपुर') || hasExactTerm(t, 'आरा')) return 'bhojpur';
  if (/buxar|बक्सर/.test(t)) return 'buxar';
  if (/nawada|नवादा/.test(t)) return 'nawada';
  if (/jehanabad|जहानाबाद/.test(t)) return 'jehanabad';
  if (/arwal|अरवल/.test(t)) return 'arwal';
  if (/aurangabad|औरंगाबाद/.test(t)) return 'aurangabad';
  if (/rohtas|sasaram|रोहतास|सासाराम/.test(t)) return 'rohtas';
  if (/kaimur|bhabua|कैमूर|भभुआ/.test(t)) return 'kaimur';
  if (/saran|chhapra|सारण|छपरा/.test(t)) return 'saran';
  if (/siwan|सिवान/.test(t)) return 'siwan';
  if (/gopalganj|गोपालगंज/.test(t)) return 'gopalganj';
  if (/vaishali|hajipur|वैशाली|हाजीपुर/.test(t)) return 'vaishali';
  if (/samastipur|समस्तीपुर/.test(t)) return 'samastipur';
  if (/madhubani|मधुबनी/.test(t)) return 'madhubani';
  if (/sitamarhi|सीतामढ़ी/.test(t)) return 'sitamarhi';
  if (/sheohar|शिवहर/.test(t)) return 'sheohar';
  if (/saharsa|सहरसा/.test(t)) return 'saharsa';
  if (/supaul|सुपौल/.test(t)) return 'supaul';
  if (/madhepura|मधेपुरा/.test(t)) return 'madhepura';
  if (/katihar|कटिहार/.test(t)) return 'katihar';
  if (/araria|अररिया/.test(t)) return 'araria';
  if (/kishanganj|किशनगंज/.test(t)) return 'kishanganj';
  if (/khagaria|खगड़िया/.test(t)) return 'khagaria';
  if (/munger|मुंगेर/.test(t)) return 'munger';
  if (/lakhisarai|लखीसराय/.test(t)) return 'lakhisarai';
  if (/sheikhpura|शेखपुरा/.test(t)) return 'sheikhpura';
  if (/jamui|जमुई/.test(t)) return 'jamui';
  if (/banka|बांका/.test(t)) return 'banka';
  // Jharkhand 24 districts
  if (/ranchi|रांची/.test(t)) return 'ranchi';
  if (/dhanbad|धनबाद|jharia|झरिया|nirsa|निरसा|sindri|सिंदरी/.test(t)) return 'dhanbad';
  if (/east[\s_]*singhbhum|jamshedpur|जमशेदपुर|पूर्वी सिंहभूम/.test(t)) return 'east_singhbhum';
  if (/bokaro|बोकारो|chas|चास|bermo|बेरमो/.test(t)) return 'bokaro';
  if (/giridih|गिरिडीह|dumri|डुमरी|bagodar|बगोदर/.test(t)) return 'giridih';
  if (/hazaribagh|हजारीबाग|हज़ारीबाग|barhi|बरही/.test(t)) return 'hazaribagh';
  if (/deoghar|देवघर/.test(t)) return 'deoghar';
  if (/dumka|दुमका/.test(t)) return 'dumka';
  if (/palamu|medininagar|पलामू|मेदिनीनगर/.test(t)) return 'palamu';
  if (/garhwa|गढ़वा/.test(t)) return 'garhwa';
  if (/latehar|लातेहार/.test(t)) return 'latehar';
  if (/chatra|चतरा/.test(t)) return 'chatra';
  if (/koderma|कोडरमा/.test(t)) return 'koderma';
  if (/ramgarh|रामगढ़/.test(t)) return 'ramgarh';
  if (/lohardaga|लोहरदगा/.test(t)) return 'lohardaga';
  if (/gumla|गुमला/.test(t)) return 'gumla';
  if (/simdega|सिमडेगा/.test(t)) return 'simdega';
  if (/khunti|खूंटी/.test(t)) return 'khunti';
  if (/west[\s_]*singhbhum|chaibasa|चाईबासा|पश्चिमी सिंहभूम/.test(t)) return 'west_singhbhum';
  if (/seraikela|kharsawan|सरायकेला|खरसावां/.test(t)) return 'seraikela_kharsawan';
  if (/jamtara|जामताड़ा/.test(t)) return 'jamtara';
  if (/godda|गोड्डा/.test(t)) return 'godda';
  if (/sahibganj|साहिबगंज/.test(t)) return 'sahibganj';
  if (/pakur|पाकुड़/.test(t)) return 'pakur';
  return 'other';
}

function balanceDistrictBuckets(items = []) {
  const order = [...ALL_62_DISTRICTS, 'other'];
  const groups = new Map(order.map((k) => [k, []]));
  for (const it of items) {
    const d = (it.districtKey && groups.has(it.districtKey))
      ? it.districtKey
      : detectFocusDistrict(`${it.headline || ''} ${it.sourceName || ''} ${it.location || ''}`);
    groups.get(d).push(it);
  }
  const balanced = [];
  let added = true;
  while (added) {
    added = false;
    for (const k of order) {
      const arr = groups.get(k);
      if (arr && arr.length) {
        balanced.push(arr.shift());
        added = true;
      }
    }
  }
  return balanced;
}

function getStoryIdentityKey(st = {}) {
  return String(st.canonical_url || st.sourceUrl || st.base_story_id || st.story_id || st.headline || '').trim().toLowerCase();
}

function assignStoriesToSlots(specialStories, generalStories, options = {}) {
  const roundNum = Number(options.round || 0);
  const slotArg = String(options.slotKey || '').trim();
  const slotList = slotArg ? slotArg.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const activeMetas = slotList.length
    ? SLOTS_META.filter((m) => slotList.includes(m.slotKey))
    : (roundNum ? SLOTS_META.filter((m) => m.round === roundNum) : SLOTS_META);
  const slotMap = {};
  for (const m of activeMetas) {
    slotMap[m.slotKey] = m.specialOnly ? (specialStories || []).map((st) => ({ ...st, isOldClip: false })) : [];
  }
  const daytimeMetas = activeMetas.filter((m) => !m.specialOnly);
  const clipPool = Array.isArray(options.clipPool) ? options.clipPool : loadClipPool();
  const istDate = String(options.istDate || '').trim();

  if (daytimeMetas.length > 0) {
    const bucketMap = new Map();
    for (const st of generalStories || []) {
      const b = st.quotaBucket || classifyQuotaBucket(st);
      if (!bucketMap.has(b)) bucketMap.set(b, []);
      bucketMap.get(b).push({ ...st, quotaBucket: b });
    }
    for (const localBucket of ['bihar', 'jharkhand']) {
      if (bucketMap.has(localBucket)) {
        bucketMap.set(localBucket, balanceDistrictBuckets(bucketMap.get(localBucket)));
      }
    }
    for (const [bKey, arr] of bucketMap.entries()) {
      arr.sort((a, b) => Number(isAlertPriorityStory(b)) - Number(isAlertPriorityStory(a)));
      bucketMap.set(bKey, arr);
    }

    const usedGlobally = new Set();
    let prevSlotIds = [];
    for (const meta of daytimeMetas) {
      const quotas = meta.quotas || {};
      const freshSelected = [];
      for (const [qCat, qCount] of Object.entries(quotas)) {
        const poolArr = bucketMap.get(qCat) || [];
        let added = 0;
        for (const cand of poolArr) {
          if (added >= qCount) break;
          const key = getStoryIdentityKey(cand);
          if (!key || usedGlobally.has(key)) continue;
          usedGlobally.add(key);
          freshSelected.push({ ...cand, isOldClip: false, sectionLabel: 'ताज़ा ख़बरें' });
          added++;
        }
        if (added < qCount) {
          console.log(`[Slot Quota] ${meta.slotKey} ${qCat}: got ${added}/${qCount} fresh stories (no padding).`);
        }
      }
      freshSelected.sort((a, b) => Number(isAlertPriorityStory(b)) - Number(isAlertPriorityStory(a)));
      const oldClips = pickOldClipsFromPool(meta, clipPool, {
        istDate,
        prevSlotOrderIds: prevSlotIds,
        excludeIds: freshSelected.map((s) => s.story_id || s.base_story_id)
      });
      const combined = [...freshSelected, ...oldClips];
      const primaryCount = combined.length;
      const STRICT_SLOT_TARGET = 50;
      const inThisSlot = new Set(combined.map((s) => getStoryIdentityKey(s)).filter(Boolean));
      const sameSlotCats = new Set(Object.keys(quotas));

      // Tier 2: Same-category fresh backfill (no repeat inside same slot)
      if (combined.length < STRICT_SLOT_TARGET) {
        const sameCatCands = (generalStories || []).filter((st) => {
          const b = st.quotaBucket || classifyQuotaBucket(st);
          const k = getStoryIdentityKey(st);
          return k && !inThisSlot.has(k) && sameSlotCats.has(b);
        });
        sameCatCands.sort((a, b) => Number(usedGlobally.has(getStoryIdentityKey(a))) - Number(usedGlobally.has(getStoryIdentityKey(b))));
        for (const cand of sameCatCands) {
          if (combined.length >= STRICT_SLOT_TARGET) break;
          const k = getStoryIdentityKey(cand);
          if (!k || inThisSlot.has(k)) continue;
          inThisSlot.add(k);
          usedGlobally.add(k);
          combined.push({ ...cand, isOldClip: false, isBackfill: true, sectionLabel: 'ताज़ा ख़बरें' });
        }
      }

      // Tier 3: Cross-category fresh (Bihar/Jharkhand/National/others) + clip_pool backfill up to 50
      if (combined.length < STRICT_SLOT_TARGET) {
        const crossCatCands = (generalStories || []).filter((st) => {
          const k = getStoryIdentityKey(st);
          return k && !inThisSlot.has(k);
        });
        crossCatCands.sort((a, b) => Number(usedGlobally.has(getStoryIdentityKey(a))) - Number(usedGlobally.has(getStoryIdentityKey(b))));
        for (const cand of crossCatCands) {
          if (combined.length >= STRICT_SLOT_TARGET) break;
          const k = getStoryIdentityKey(cand);
          if (!k || inThisSlot.has(k)) continue;
          inThisSlot.add(k);
          usedGlobally.add(k);
          combined.push({ ...cand, isOldClip: false, isBackfill: true, sectionLabel: 'ताज़ा ख़बरें' });
        }
      }

      if (combined.length < STRICT_SLOT_TARGET && Array.isArray(clipPool) && clipPool.length) {
        const staleCats = new Set(['weather', 'rates', 'markets_weather', 'tomorrow_weather']);
        const poolCands = clipPool.filter((c) => {
          if (!c || staleCats.has(String(c.category || ''))) return false;
          const k = getStoryIdentityKey(c);
          return k && !inThisSlot.has(k);
        });
        poolCands.sort((a, b) => {
          const pa = istDate ? Number((a.playDates && a.playDates[istDate]) || 0) : 0;
          const pb = istDate ? Number((b.playDates && b.playDates[istDate]) || 0) : 0;
          return pa - pb;
        });
        for (const c of poolCands) {
          if (combined.length >= STRICT_SLOT_TARGET) break;
          const k = getStoryIdentityKey(c);
          if (!k || inThisSlot.has(k)) continue;
          inThisSlot.add(k);
          combined.push({
            ...c,
            isOldClip: true,
            isBackfill: true,
            reuseExistingClip: Boolean(c.audioPath && c.clipPath),
            sectionLabel: meta.slotKey === 'slot02' ? 'बीती रात' : 'अब तक की बड़ी ख़बरें',
            slotKey: meta.slotKey
          });
        }
      }

      const backfillCount = combined.length - primaryCount;
      console.log(`[Strict 50 Rule] Slot ${meta.slotKey}: primary=${primaryCount}, backfill=${backfillCount}, final=${combined.length}`);
      if (combined.length < STRICT_SLOT_TARGET) {
        console.warn(`[Strict 50 Rule WARNING] Slot ${meta.slotKey} has ${combined.length}/${STRICT_SLOT_TARGET} stories (total available RSS + clip_pool < 50).`);
      }

      prevSlotIds = combined.map((s) => s.story_id || s.base_story_id).filter(Boolean);
      slotMap[meta.slotKey] = combined;
      console.log(`[Slot Summary] ${meta.slotKey}: new=${combined.filter((x) => !x.isOldClip).length}, old=${combined.filter((x) => x.isOldClip).length}, total=${combined.length}`);
    }
  }

  const orderedAll = [];
  for (const meta of activeMetas) {
    const arr = slotMap[meta.slotKey] || [];
    for (const st of arr) {
      st.slotKey = meta.slotKey;
      st.slotLabel = meta.title;
      st.slotThemeColor = meta.themeColor;
      orderedAll.push(st);
    }
  }
  orderedAll.forEach((s, i) => {
    s.id = i + 1;
    s.index = `खबर ${i + 1}/${orderedAll.length}`;
  });
  return { orderedAll, slotMap };
}

async function main() {
  const workDir = __dirname;
  // Clean Cache First (MANDATORY)
  const audioDir = path.join(workDir, 'audio');
  const imagesDir = path.join(workDir, 'images');
  if (fs.existsSync(audioDir)) {
    for (const f of fs.readdirSync(audioDir)) {
      if (/^story-\d+\.mp3$/i.test(f)) fs.unlinkSync(path.join(audioDir, f));
    }
  }
  if (fs.existsSync(imagesDir)) {
    for (const f of fs.readdirSync(imagesDir)) {
      if (f !== 'default-news.jpg') fs.rmSync(path.join(imagesDir, f), { recursive: true, force: true });
    }
  }

  const sources = JSON.parse(fs.readFileSync(path.join(workDir, 'sources.json'), 'utf8'));

  const categoryMap = {
    bihar: 'बिहार विशेष',
    bihar_districts: 'बिहार ज़िला न्यूज़',
    jharkhand: 'झारखंड विशेष',
    jharkhand_districts: 'झारखंड ज़िला न्यूज़',
    dhanbad_local: 'धनबाद लोकल',
    jobs_schemes: 'रोज़गार / योजना',
    official: 'सरकारी अपडेट'
  };

  const slotOnlyArg = process.argv.find((a) => a.startsWith('--slot='));
  const slotOnlyKey = slotOnlyArg ? slotOnlyArg.split('=')[1].trim() : '';
  const slotOnlyList = slotOnlyKey ? slotOnlyKey.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const slotOnlyMetas = slotOnlyList.length ? SLOTS_META.filter((m) => slotOnlyList.includes(m.slotKey)) : [];
  const activeTaskMetas = slotOnlyMetas.length ? slotOnlyMetas : (roundNum ? SLOTS_META.filter((m) => m.round === roundNum) : SLOTS_META);
  const allowedFeedCats = new Set(activeTaskMetas.flatMap((m) => m.categories || []));
  if (activeTaskMetas.some((m) => !m.specialOnly)) {
    allowedFeedCats.add('national_central');
    allowedFeedCats.add('bihar');
    allowedFeedCats.add('jharkhand');
  }
  const bufferLimitByBucket = {};
  for (const m of activeTaskMetas) {
    for (const [bKey, q] of Object.entries(m.quotas || {})) {
      bufferLimitByBucket[bKey] = Math.max(50, (bufferLimitByBucket[bKey] || 0) + Math.ceil(q * 2));
    }
  }
  if (activeTaskMetas.some((m) => !m.specialOnly)) {
    for (const fb of ['national', 'bihar', 'jharkhand']) {
      bufferLimitByBucket[fb] = Math.max(bufferLimitByBucket[fb] || 0, 50);
    }
  }

  const taskSpecs = [];
  for (const [catKey, list] of Object.entries(sources)) {
    if (catKey === 'sensitiveKeywords' || !Array.isArray(list)) continue;
    if (slotOnlyMetas.length && !allowedFeedCats.has(catKey)) continue;
    for (const src of list) {
      taskSpecs.push({ src, catKey });
    }
  }

  const earlyCtx = resolveRunContext(workDir, process.argv, 'fetch');
  await notifyTelegram(`News Yatra [${earlyCtx.session}] started: Fetching fresh stories & scripts...`);

  // Do NOT reuse cached old-style scripts (always draft fresh calm anchor scripts)
  const prevUrls = new Set();
  const prevNorms = new Set();
  const prevHeadlines = [];
  const outputRoot = path.join(workDir, 'output');
  const prevIstDate = new Date(Date.parse(`${earlyCtx.istDate}T00:00:00+05:30`) - 24 * 3600 * 1000 + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  if (fs.existsSync(outputRoot)) {
    const curFolder = `${earlyCtx.istDate}_${earlyCtx.session}`;
    for (const dirName of fs.readdirSync(outputRoot)) {
      if ((!dirName.startsWith(`${earlyCtx.istDate}_`) && !dirName.startsWith(`${prevIstDate}_`)) || dirName === curFolder) continue;
      const prevStoriesFile = path.join(outputRoot, dirName, 'stories.json');
      if (!fs.existsSync(prevStoriesFile)) continue;
      try {
        const prevData = JSON.parse(fs.readFileSync(prevStoriesFile, 'utf8'));
        for (const ps of prevData.stories || []) {
          if (ps.sourceUrl) prevUrls.add(ps.sourceUrl.trim());
          const pNorm = (ps.headline || '').trim().toLowerCase().slice(0, 60);
          if (pNorm) prevNorms.add(pNorm);
          if (ps.headline) prevHeadlines.push(ps.headline);
        }
      } catch {}
    }
  }
  if (prevHeadlines.length) {
    console.log(`Cross-session dedup: loaded ${prevHeadlines.length} earlier stories from ${earlyCtx.istDate}.`);
  }

  const feedResults = await mapWithConcurrency(taskSpecs, 8, ({ src, catKey }) => fetchRss(src, catKey));
  let succeededFeeds = 0;
  let failedFeeds = 0;
  const rawByCategory = {};
  const districtFeedStats = {};
  const results = [];
  for (const fr of feedResults) {
    if (Array.isArray(fr)) {
      succeededFeeds++;
      for (const it of fr) {
        rawByCategory[it.categoryKey] = (rawByCategory[it.categoryKey] || 0) + 1;
        results.push(it);
      }
      continue;
    }
    if (fr && fr.districtKey) {
      districtFeedStats[fr.districtKey] = {
        ok: Boolean(fr.ok),
        raw: (fr.items || []).length,
        kept: 0,
        sourceName: fr.sourceName || fr.districtKey
      };
    }
    if (fr && fr.ok) {
      succeededFeeds++;
      for (const it of fr.items || []) {
        rawByCategory[it.categoryKey] = (rawByCategory[it.categoryKey] || 0) + 1;
        results.push(it);
      }
    } else {
      failedFeeds++;
      if (fr && fr.districtKey) {
        console.warn(`[District Feed Failed] ${fr.sourceName || fr.districtKey}: ${fr.error || fr.status || 'unknown'}`);
      }
    }
  }
  console.log(`[Feed Summary] total=${feedResults.length}, succeeded=${succeededFeeds}, failed=${failedFeeds}, raw_total=${results.length}`);
  const runLimits = resolveRunLimits();
  const freshRoundNum = resolveRoundNum();
  const freshReport = filterArticlesByFreshness(results, {
    runMode: runLimits.runMode || 'today_news',
    round: freshRoundNum
  });
  console.log(
    `[Freshness Filter] fetched=${results.length}, kept=${freshReport.kept.length}, ` +
    `dropped_stale=${freshReport.droppedStale.length}, dropped_missing_ts=${freshReport.droppedMissingTs.length} ` +
    `(maxAge=${freshReport.effectiveHours}h, runMode=${runLimits.runMode || 'today_news'})`
  );
  for (const s of freshReport.kept.slice(0, 3)) {
    console.log(`  [Kept Sample] ${formatIstTimestamp(s._pubTs)} | ${String(s.headline || '').slice(0, 65)}`);
  }
  for (const s of freshReport.droppedStale.slice(0, 3)) {
    console.log(`  [Dropped Stale Sample] ${formatIstTimestamp(s._pubTs)} | ${String(s.headline || '').slice(0, 65)}`);
  }
  const orderedResults = freshReport.kept;

  const seenNewsEntries = loadSeenNews();
  const recentStoriesEntries = loadRecentStories();
  const prevBatchList = [...prevHeadlines.map((h) => ({ headline: h })), ...recentStoriesEntries];
  const seen = new Set();
  const unique = [];
  const keptByCategory = {};
  const keptByQuotaBucket = {};
  let dedupDroppedCount = 0;
  let gossipDroppedCount = 0;
  let regionalDroppedCount = 0;
  const { maxStories: runMaxStories } = resolveRunLimits();
  for (const item of orderedResults) {
    const urlKey = canonicalizeUrl(item.sourceUrl || '');
    const norm = item.headline.trim().toLowerCase().slice(0, 60);
    if (!norm || seen.has(norm)) { dedupDroppedCount++; continue; }
    if (urlKey && prevUrls.has(urlKey)) { dedupDroppedCount++; continue; }
    if (prevNorms.has(norm)) { dedupDroppedCount++; continue; }
    const fullPreview = `${item.headline} ${item.description || ''}`;
    if (isRumorOrGossip(fullPreview)) {
      gossipDroppedCount++;
      console.log(`[Gossip/Rumor Guard] Skipped unverified rumor: ${item.headline.slice(0, 60)}`);
      continue;
    }
    if (!isAllowedRegionalNews(fullPreview, item.categoryKey)) { regionalDroppedCount++; continue; }
    if (item.categoryKey === 'national_central' && !isImportantCentralNews(fullPreview)) continue;
    if (item.categoryKey === 'entertainment_trends' && !isIndiaRelevantEntertainment(fullPreview)) continue;
    if (item.districtKey && DISTRICT_KEY_TO_HINDI[item.districtKey]) {
      const detectedInText = detectLocation(fullPreview, item.categoryKey, '');
      const expectedLoc = DISTRICT_KEY_TO_HINDI[item.districtKey];
      if (detectedInText && !['बिहार', 'झारखंड', 'बिहार-झारखंड', 'भारत', expectedLoc].includes(detectedInText) && !hasExactTerm(fullPreview, expectedLoc)) {
        regionalDroppedCount++;
        console.log(`[District Guard] Dropped mismatched story for ${item.districtKey} (detected=${detectedInText}): ${item.headline.slice(0, 60)}`);
        continue;
      }
    }

    const dupPrev = isDuplicateStory(item, prevBatchList);
    if (dupPrev.duplicate) {
      dedupDroppedCount++;
      console.log(`[Dedup Guard] Dropped duplicate "${item.headline.slice(0, 60)}" (matched "${String(dupPrev.matchedTitle || '').slice(0, 60)}", score=${dupPrev.score}, reason=${dupPrev.reason})`);
      continue;
    }
    const dupUnique = isDuplicateStory(item, unique);
    if (dupUnique.duplicate) {
      dedupDroppedCount++;
      console.log(`[Dedup Guard] Dropped duplicate "${item.headline.slice(0, 60)}" (matched "${String(dupUnique.matchedTitle || '').slice(0, 60)}", score=${dupUnique.score}, reason=${dupUnique.reason})`);
      continue;
    }
    const seenCheck = isDuplicateAgainstSeen({ sourceUrl: urlKey, headline: item.headline }, seenNewsEntries);
    if (seenCheck.duplicate) {
      dedupDroppedCount++;
      console.log(`[Dedup Guard] Dropped duplicate "${item.headline.slice(0, 60)}" (matched seen id=${seenCheck.matchId}, reason=${seenCheck.reason})`);
      continue;
    }

    const qBucket = classifyQuotaBucket(item);
    const bucketCap = bufferLimitByBucket[qBucket];
    if (bucketCap && (keptByQuotaBucket[qBucket] || 0) >= bucketCap) continue;

    item.quotaBucket = qBucket;
    item.canonical_url = urlKey;
    item.story_id = computeStoryId(urlKey, item.headline, earlyCtx.istDate);
    seen.add(norm);
    unique.push(item);
    keptByCategory[item.categoryKey] = (keptByCategory[item.categoryKey] || 0) + 1;
    keptByQuotaBucket[qBucket] = (keptByQuotaBucket[qBucket] || 0) + 1;
    if (item.districtKey && districtFeedStats[item.districtKey]) {
      districtFeedStats[item.districtKey].kept++;
    }
    if (runMaxStories <= 6 && unique.length >= runMaxStories) break;
  }
  console.log(`[Dedup & Guard Summary] dedup_dropped=${dedupDroppedCount}, regional_dropped=${regionalDroppedCount}, gossip_dropped=${gossipDroppedCount}, unique_kept=${unique.length}`);
  for (const catKey of new Set([...Object.keys(rawByCategory), ...Object.keys(keptByCategory)])) {
    console.log(`[Category Pool] ${catKey}: raw=${rawByCategory[catKey] || 0}, kept=${keptByCategory[catKey] || 0}`);
  }
  for (const [dKey, st] of Object.entries(districtFeedStats)) {
    console.log(`[District Feed] ${dKey}: ok=${st.ok}, raw=${st.raw}, kept=${st.kept}`);
  }
  if (process.argv.includes('--dry-run')) {
    const slotPreview = assignStoriesToSlots([], unique, { slotKey: slotOnlyKey, round: freshRoundNum, istDate: earlyCtx.istDate });
    const newStories = slotPreview.orderedAll.filter((s) => !s.isOldClip);
    const oldStories = slotPreview.orderedAll.filter((s) => s.isOldClip);
    const byBucket = {};
    for (const st of newStories) {
      const b = st.quotaBucket || 'other';
      byBucket[b] = (byBucket[b] || 0) + 1;
    }
    console.log(`[Dry Run Slot Report] slot=${slotOnlyKey || 'all'} total_fetched=${results.length}, fresh_kept=${freshReport.kept.length}, stale_dropped=${freshReport.droppedStale.length}, dedup_dropped=${dedupDroppedCount}, regional_dropped=${regionalDroppedCount}, gossip_dropped=${gossipDroppedCount}, new_selected=${newStories.length}, old_selected=${oldStories.length}`);
    console.log('[Dry Run Category Counts]', JSON.stringify(byBucket));
    return;
  }

  const total = unique.length;
  const stories = [];
  const skippedThinStories = [];
  let fewerStoriesWarning = '';
  const usedImageUrls = new Set();
  const usedImageHashes = new Set();

  let completedScripts = 0;
  let downloadedImagesCount = 0;
  let lastReportedCompleted = -1;
  const MAX_AI_REWRITES = Math.max(10, Number(process.env.MAX_AI_REWRITES || 200));
  let aiRewritesCount = 0;
  const progressTimer = setInterval(() => {
    if (completedScripts !== lastReportedCompleted) {
      lastReportedCompleted = completedScripts;
      notifyTelegram(
        `Progress [${earlyCtx.session}]: ${completedScripts}/${total} scripts ready (images downloaded: ${downloadedImagesCount})`
      );
    }
  }, 10 * 60 * 1000);
  if (typeof progressTimer.unref === 'function') progressTimer.unref();

  try {
    const preparedMeta = [];
    const pendingAi = [];
    for (let idx = 0; idx < unique.length; idx++) {
      const item = unique[idx];
      const rawCleanHeadline = stripLeadingEnglishPrefix(
        stripPublisher(item.headline).split(/\s+[-–—]\s+(?=[A-Za-z])/)[0].trim()
      );
      const cleanHeadline = stripLeadingJharkhand(rawCleanHeadline) || rawCleanHeadline;
      const cleanDesc = stripLeadingEnglishPrefix(stripPublisher(item.description));
      const fullText = `${cleanHeadline} ${cleanDesc}`;
      const details = await fetchArticleDetails(item.sourceUrl);
      if (!details.ok || isErrorOrEmptyPage(cleanHeadline, details.bodyText)) {
        const reason = details.errorReason || 'soft_404';
        skippedThinStories.push({ headline: cleanHeadline, sourceName: item.sourceName, reason });
        console.warn(`[ErrorPage Guard] Dropped ${item.sourceUrl} (${reason}): "${cleanHeadline}"`);
        continue;
      }
      if (!hasEnoughArticleDetails(cleanHeadline, cleanDesc, details.bodyText)) {
        skippedThinStories.push({ headline: cleanHeadline, sourceName: item.sourceName, reason: 'too_few_details' });
        console.warn(`[Skipped Thin Story] "${cleanHeadline}" (source=${item.sourceName || 'unknown'}): details too short beyond headline.`);
        continue;
      }
      if (!hasConcretePriceDetails(cleanHeadline, cleanDesc, details.bodyText)) {
        skippedThinStories.push({ headline: cleanHeadline, sourceName: item.sourceName, reason: 'missing_price_numbers' });
        console.warn(`[Skipped Thin Price Story] "${cleanHeadline}" (source=${item.sourceName || 'unknown'}): missing concrete ₹/numbers in source facts.`);
        continue;
      }
      const linkCheck = verifyLinkMatchesStory(cleanHeadline, details.pageTitle, details.pageH1, details.canonicalUrl || item.sourceUrl);
      if (!linkCheck.ok) {
        skippedThinStories.push({ headline: cleanHeadline, sourceName: item.sourceName, reason: linkCheck.reason });
        console.warn(`[LinkMatch Guard] Mismatched URL for "${cleanHeadline}" -> ${details.canonicalUrl || item.sourceUrl} (${linkCheck.reason})`);
        continue;
      }
      const loc = detectLocation(fullText, item.categoryKey, item.districtKey);
      const prepIdx = preparedMeta.length;
      item.canonicalUrl = details.canonicalUrl || item.sourceUrl;
      item.linkMismatch = !linkCheck.ok;
      preparedMeta.push({ item, cleanHeadline, cleanDesc, fullText, details, loc });
      if (aiRewritesCount < MAX_AI_REWRITES) {
        aiRewritesCount++;
        pendingAi.push({
          idx: prepIdx,
          storyId: item.story_id || String(prepIdx),
          headline: cleanHeadline,
          cleanDesc,
          bodyText: details.bodyText,
          loc,
          sourceName: item.sourceName || ''
        });
      }
    }
    if (skippedThinStories.length) {
      console.log(`[Thin Story Filter] Skipped ${skippedThinStories.length} story/stories with too few source details:`, skippedThinStories.map((x) => x.headline));
    }
    const { maxStories: maxStoriesReq } = resolveRunLimits();
    if (preparedMeta.length === 0) {
      await notifyTelegram(`❌ News Yatra [${earlyCtx.session}]: 0 stories remained after filtering thin articles (requested ${maxStoriesReq}). Stopping.`);
      throw new Error(`No stories remained after thin-story filter (requested ${maxStoriesReq}).`);
    }
    fewerStoriesWarning = preparedMeta.length < maxStoriesReq
      ? `⚠️ Requested ${maxStoriesReq} stories, but only ${preparedMeta.length} had enough details after filtering thin stories; continuing with ${preparedMeta.length}.`
      : '';
    if (fewerStoriesWarning) {
      console.warn(fewerStoriesWarning);
    }

    const narrationByIdx = new Map();
    const usedOpenings = [];
    for (let b = 0; b < pendingAi.length; b += 5) {
      const chunk = pendingAi.slice(b, b + 5);
      console.log(`[Batch AI Rewrite] Processing stories ${b + 1}-${b + chunk.length} of ${pendingAi.length}...`);
      const batchRes = await buildAnchorNarrationBatch(chunk, usedOpenings, pendingAi.length, formatHindiDateIST(earlyCtx.istDate));
      for (const [k, v] of batchRes.entries()) narrationByIdx.set(k, v);
    }
    if (narrationByIdx.size > 0) {
      console.log(`[Batch AI Polish Pass 2] Refining ${narrationByIdx.size} scripts for repetition & flow...`);
      await polishAnchorScriptsBatch(narrationByIdx, pendingAi.length);
    }

    for (let idx = 0; idx < preparedMeta.length; idx++) {
    const { item, cleanHeadline, cleanDesc, fullText, details, loc } = preparedMeta[idx];
    const orderKey = classifyStory(fullText, item.categoryKey);
    const orderObj = BROADCAST_ORDER.find((o) => o.key === orderKey) || BROADCAST_ORDER[0];

    const isExtremeSensitive = ['हत्या', 'शव', 'खून', 'बलात्कार', 'आत्महत्या', 'मर्डर'].some((kw) =>
      fullText.includes(kw)
    );
    const isAccident = ['दुर्घटना', 'एक्सीडेंट', 'सड़क हादसा', 'टक्कर', 'ओवरटेक', 'मौत'].some((kw) =>
      fullText.includes(kw)
    );

    let anchorScript, emotion, aiStatus;
    if (narrationByIdx.has(idx)) {
      ({ script: anchorScript, emotion, aiStatus } = narrationByIdx.get(idx));
      if (String(anchorScript || '').trim().toUpperCase() === 'SKIP') {
        console.warn(`[ErrorPage Guard] Dropped ${item.sourceUrl} (llm_skip): "${cleanHeadline}"`);
        continue;
      }
    } else {
      anchorScript = cleanDesc ? `${cleanHeadline}। ${cleanDesc.slice(0, 220)}` : cleanHeadline;
      emotion = 'normal';
      aiStatus = 'RSS Cap Fallback';
    }
    const wordCount = anchorScript.split(/\s+/).filter(Boolean).length;

    const localImages = [];
    const imageSource = 'Manual Upload';
    const namedEntities = [];
    const imageDetails = [];
    const beatAudit = [];
    const searchQuery = '';

    const normHead = cleanHeadline.toLowerCase().slice(0, 35);

    let bullets = [];
    if (cleanDesc) {
      bullets = cleanDesc
        .split(/[।|;]|(?<!\d)[,.](?!\d)/)
        .map((s) => stripPublisher(s.trim()))
        .filter((s) => s.length > 10 && !s.toLowerCase().startsWith(normHead));
    }
    if (bullets.length < 3) {
      const headParts = cleanHeadline
        .split(/(?<!\d),(?!\d)|[:–—]/)
        .map((s) => stripPublisher(s.trim()))
        .filter((s) => s.length > 10 && !bullets.includes(s));
      bullets.push(...headParts);
    }
    bullets = [...new Set(bullets)].slice(0, 4);

    // Build 3 distinct factual Hindi bullets (never duplicating exact headline)
    const scriptSentences = anchorScript
      .split('।')
      .map((s) => stripLeadingEnglishPrefix(s.trim()))
      .filter((s) => s.length > 10 && !s.toLowerCase().startsWith(normHead));
    const combinedBullets = [...new Set([...bullets, ...scriptSentences])].slice(0, 3);

    stories.push({
      id: idx + 1,
      orderKey,
      categoryKey: item.categoryKey || '',
      districtKey: item.districtKey || '',
      canonical_url: item.canonical_url || '',
      base_story_id: item.story_id || '',
      index: `खबर ${idx + 1}/${total}`,
      duration: 15,
      category: orderObj.label,
      location: loc,
      credit: `स्रोत: ${item.sourceName}`,
      sourceName: item.sourceName,
      sourceUrl: item.sourceUrl,
      canonicalUrl: item.canonicalUrl || item.canonical_url || item.sourceUrl,
      linkMismatch: Boolean(item.linkMismatch),
      sourceFacts: (details.bodyText || cleanDesc || '').slice(0, 1200),
      factWarning: (() => {
        const fc = validateScriptGroundedInSource(anchorScript, { headline: cleanHeadline, cleanDesc, bodyText: details.bodyText });
        return fc.ok ? '' : fc.ungroundedNumbers.join(', ');
      })(),
      publishedAt: item.publishedAt,
      ogImage: '',
      imageMode: 'manual',
      imageSource,
      namedEntities,
      imageDetails,
      beatAudit,
      images: localImages,
      headline: cleanHeadline,
      bullets: combinedBullets,
      anchorScript,
      emotion: emotion || 'normal',
      aiStatus,
      wordCount,
      impactLabel: '📍 मुख्य अपडेट',
      impactValue: 'ताज़ा क्षेत्रीय समाचार और प्रमुख विवरण',
      searchQuery
    });
    // AUTOSAVE_EVERY_STORY
    completedScripts = stories.length;
    downloadedImagesCount += Array.isArray(localImages) ? localImages.length : 0;
    try {
      fs.writeFileSync(path.join(workDir, 'stories.json'), JSON.stringify({ title: sessionTitle, introDuration: 4, stories }, null, 2) + '\n', 'utf8');
    } catch (e) {}
  }
  } finally {
    clearInterval(progressTimer);
  }

  stories.sort(
    (a, b) =>
      BROADCAST_ORDER.findIndex((o) => o.key === a.orderKey) -
      BROADCAST_ORDER.findIndex((o) => o.key === b.orderKey)
  );
  stories.forEach((s, i) => {
    s.id = i + 1;
    s.index = `खबर ${i + 1}/${stories.length}`;
  });

async function generateYouTubeSeo(stories, sessionKey, sessionTitle, istDate) {
  const topBullets = stories
    .slice(0, 8)
    .map((s) => `• ${s.headline}`)
    .join('\n');
  const fallbackTitle = `${stories[0]?.headline || sessionTitle} | ${sessionTitle}`.slice(0, 92);
  const fallbackDesc = `${sessionTitle} (${istDate}) — आज की प्रमुख और ताज़ा खबरें।\n\nमुख्य खबरें:\n${topBullets}\n\nNews Yatra पर पाएं हर बड़ी खबर, सरकारी योजनाएँ, मौसम और स्थानीय अपडेट्स।\n#NewsYatra #HindiNews #BreakingNews #JharkhandNews #AajKiTaazaKhabar #TopNews #LatestNews #IndiaNews`;
  const fallbackTags = [
    'News Yatra', 'Hindi News', 'Breaking News', 'Aaj Ki Taaza Khabar', 'Bihar Jharkhand News',
    'Bihar News', 'Jharkhand News', 'Patna News', 'Ranchi News', 'Dhanbad News', 'Gaya News',
    'Muzaffarpur News', 'Sarkari Yojana', 'Mausam Samachar', 'Gold Silver Rate',
    'Today News Hindi', 'Fatafat Khabrein', 'Live News Hindi', 'India News', 'Latest Hindi News'
  ].join(', ');

  if (!GEMINI_KEYS.length || geminiExhausted || !stories.length) {
    return { ytTitle: fallbackTitle, ytDescription: fallbackDesc, ytTags: fallbackTags };
  }

  try {
    const digest = stories.slice(0, 15).map((s, idx) => ({
      n: idx + 1,
      category: s.category,
      location: s.location,
      entities: s.namedEntities || [],
      headline: s.headline,
      summary: (s.anchorScript || '').slice(0, 180)
    }));

    const prompt = `You are a senior YouTube News SEO Strategist for "News Yatra" (Hindi news channel).
Analyze these top stories for ${istDate} (${sessionTitle}) and generate high-CTR, policy-compliant YouTube SEO metadata.

Return ONLY valid JSON with these exact keys:
{"ytTitle": "...", "ytDescription": "...", "ytTags": "..."}

Rules:
1. Pick the 2-3 stories with the highest mass appeal, urgency, and search trend potential.
2. ytTitle (MAX 92 characters): Strong Hindi breaking-news hook + high-search keywords + specific names/numbers from the top stories. No fake clickbait.
3. ytDescription:
   - First 2 lines: keyword-rich breaking summary for YouTube Search & Browse SEO.
   - Next: bulleted highlights of key topics/leaders/places covered in this bulletin.
   - Footer: brief News Yatra channel intro + 8 to 12 targeted trending hashtags (#NewsYatra #HindiNews #BreakingNews ...).
4. ytTags: 15 to 20 comma-separated high-volume Hindi + Hinglish + English search tags directly tied to today's exact topics, leaders, places, and events.

Stories:
${JSON.stringify(digest)}`;

    const res = await callGemini(
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.1, topP: 0.8 }
      },
      20000
    );
    if (!res.ok) return { ytTitle: fallbackTitle, ytDescription: fallbackDesc, ytTags: fallbackTags };
    const raw = res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
    const parsed = JSON.parse(raw);
    const ytTitle = String(parsed.ytTitle || fallbackTitle).replace(/\s+/g, ' ').trim().slice(0, 92);
    const ytDescription = String(parsed.ytDescription || fallbackDesc).trim();
    const ytTags = Array.isArray(parsed.ytTags)
      ? parsed.ytTags.join(', ')
      : String(parsed.ytTags || fallbackTags).trim();
    return {
      ytTitle: ytTitle || fallbackTitle,
      ytDescription: ytDescription || fallbackDesc,
      ytTags: ytTags || fallbackTags
    };
  } catch (e) {
    console.warn('[YouTube SEO fallback]', e.message);
    return { ytTitle: fallbackTitle, ytDescription: fallbackDesc, ytTags: fallbackTags };
  }
}

const BIHAR_JHARKHAND_DISTRICTS = [
  // Jharkhand 24 districts
  'रांची', 'धनबाद', 'जमशेदपुर', 'पूर्वी सिंहभूम', 'बोकारो', 'गिरिडीह', 'हज़ारीबाग', 'हजारीबाग',
  'देवघर', 'दुमका', 'पलामू', 'गढ़वा', 'गोड्डा', 'साहिबगंज', 'पाकुड़', 'जामताड़ा', 'कोडरमा',
  'चतरा', 'रामगढ़', 'लोहरदगा', 'गुमला', 'सिमडेगा', 'खूंटी', 'सरायकेला', 'पश्चिमी सिंहभूम', 'लातेहार',
  // Bihar 38 districts
  'पटना', 'गया', 'भागलपुर', 'मुजफ्फरपुर', 'दरभंगा', 'पूर्णिया', 'बेगूसराय', 'मोतिहारी', 'पूर्वी चंपारण',
  'बेतिया', 'पश्चिमी चंपारण', 'आरा', 'भोजपुर', 'बक्सर', 'नालंदा', 'बिहारशरीफ', 'नवादा', 'जहानाबाद',
  'अरवल', 'औरंगाबाद', 'रोहतास', 'सासाराम', 'कैमूर', 'भभुआ', 'सारण', 'छपरा', 'सिवान', 'गोपालगंज',
  'वैशाली', 'हाजीपुर', 'समस्तीपुर', 'मधुबनी', 'सीतामढ़ी', 'शिवहर', 'सहरसा', 'सुपौल', 'मधेपुरा',
  'कटिहार', 'अररिया', 'किशनगंज', 'खगड़िया', 'मुंगेर', 'लखीसराय', 'शेखपुरा', 'जमुई', 'बांका'
];

function detectJharkhandDistrict(text = '') {
  for (const d of BIHAR_JHARKHAND_DISTRICTS) {
    if (text.includes(d)) return d;
  }
  return '';
}

function isIndiaRelevantEntertainment(text = '') {
  const t = text.toLowerCase();
  const isHollywood = /hollywood|हॉलीवुड|oscar|marvel|dc |avatar|disney|warner/i.test(t);
  if (!isHollywood) return true; // Bollywood & Indian influencers pass
  return /india|भारत|इंडिया|हिंदी|रिलीज़|release|बॉक्स ऑफिस|box office|netflix|prime|hotstar|ट्रेलर/i.test(t);
}

async function buildMorningSpecialStories(istDate, rssContextText) {
  const dayName = new Date(`${istDate}T06:00:00+05:30`).toLocaleDateString('hi-IN', { weekday: 'long' });
  const showDateHindi = formatHindiDateIST(istDate) || istDate;
  const fallback = [
    { topic: 'rashifal', headline: 'आज का राशिफल: मेष से मीन तक सभी 12 राशियों का हाल', script: 'आज के राशिफल में सभी बारह राशियों के लिए कार्यक्षेत्र, परिवार और स्वास्थ्य से जुड़े महत्वपूर्ण संकेत हैं। मेष, वृषभ और सिंह राशि वालों को आर्थिक मामलों में सतर्कता बरतनी होगी, जबकि कर्क, तुला और धनु राशि के लिए दिन सकारात्मक रहेगा।' },
    { topic: 'panchang', headline: `आज का पंचांग व तिथि (${dayName})`, script: `आज ${dayName} का पंचांग, शुभ मुहूर्त और राहुकाल का समय विशेष महत्व रखता है। किसी भी नए कार्य की शुरुआत अभिजीत मुहूर्त में करना शुभ माना गया है और राहुकाल के दौरान बड़े लेन-देन से बचना चाहिए।` },
    { topic: 'vaar_vishesh', headline: `वार विशेष (${dayName}): आज क्या करें और क्या न करें`, script: `आज ${dayName} के वार विशेष नियमों के अनुसार संयम, स्वच्छता और बुजुर्गों के सम्मान का विशेष महत्व है। आज जल्दबाज़ी में बड़े फैसले लेने और अनावश्यक विवाद से पूरी तरह बचना चाहिए।` },
    { topic: 'festivals', headline: 'आगामी व्रत, त्योहार और ग्रहण की प्रमुख तिथियां', script: 'आने वाले दिनों के प्रमुख व्रत, एकादशी, संक्रांति और सूर्य या चंद्र ग्रहण से जुड़ी तिथियों और नियमों की जानकारी पहले से होना जरूरी है, ताकि पूजा-पाठ और यात्रा की योजना समय पर बन सके।' },
    { topic: 'shubh_names', headline: 'आज का राशिफल विशेष: किन नाम अक्षर और राशियों का दिन रहेगा सबसे शुभ', script: 'आज मेष, कर्क, तुला और धनु राशि के साथ अ, क, म और र नाम अक्षर वाले लोगों के लिए नए कार्य, व्यापार और यात्रा के लिए दिन विशेष रूप से अनुकूल है। शुभ मुहूर्त में काम करने से सफलता की संभावना बढ़ेगी।' }
  ];

  let items = fallback;
  if (GEMINI_KEYS.length && !geminiExhausted) {
    try {
      const prompt = `You are a Hindi morning-show anchor for "News Yatra". For ${showDateHindi} (${istDate}, ${dayName}, Asia/Kolkata IST), create 5 concise, authentic Hindi spoken segments (60-90 words each, NO greetings/channel promos, NO politics, NO crime, NO weather) as JSON array [{"topic":"rashifal|panchang|vaar_vishesh|festivals|shubh_names","headline":"...","script":"..."}]. STRICT SOURCE-ONLY RULE: Do not invent fake astrological claims or events not in context:
1. rashifal: Today's Rashifal covering all 12 zodiac signs briefly.
2. panchang: Today's Panchang, Tithi, Nakshatra, Shubh Muhurat & Rahukaal guidance.
3. vaar_vishesh: ${dayName} Vaar Vishesh — what to do & strictly what to avoid today.
4. festivals: Upcoming Festivals, Vrats & Grahan (Eclipses) highlights.
5. shubh_names: Lucky zodiac signs and starting letters/names for today.
Context: ${rssContextText.slice(0, 900)}`;
      const res = await callGemini({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: 'application/json' } }, 18000);
      if (res.ok) {
        const parsed = JSON.parse(res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '[]');
        if (Array.isArray(parsed) && parsed.length >= 4) items = parsed.slice(0, 5);
      }
    } catch {}
  }

  return items.map((it) => ({
    orderKey: 'morning_special',
    category: 'सुबह विशेष',
    location: 'बिहार-झारखंड',
    district: '',
    credit: 'News Yatra विशेष',
    sourceName: 'News Yatra',
    sourceUrl: '',
    publishedAt: new Date().toISOString(),
    ogImage: '',
    imageMode: 'photo',
    imageSource: 'Deferred to Review Bundle',
    namedEntities: [],
    imageDetails: [],
    beatAudit: [],
    images: [],
    headline: stripMetaPhrases(String(it.headline || '')).slice(0, 120),
    bullets: [String(it.script || '').slice(0, 140)],
    anchorScript: stripMetaPhrases(String(it.script || '')),
    emotion: 'normal',
    aiStatus: 'Morning Special',
    wordCount: String(it.script || '').split(/\s+/).length,
    impactLabel: '🌅 सुबह विशेष',
    impactValue: 'राशिफल • पंचांग • वार विशेष • मौसम',
    searchQuery: ''
  }));
}

function isPanIndiaShortCandidate(item) {
  const cat = String(item.categoryKey || '');
  if (cat === 'jharkhand' || cat === 'jharkhand_districts' || cat === 'dhanbad_local' || cat === 'bihar' || cat === 'bihar_districts') return false;
  const text = `${item.headline || ''} ${item.description || ''}`;
  if (detectJharkhandDistrict(text)) return false;
  const panIndiaKw = /upi|यूपीआई|whatsapp|व्हाट्सएप|instagram|इंस्टाग्राम|tech|टेक|ai|मोबाइल|बैंक|rbi|टैक्स|सरकार|मोदी|पीएम|योजना|कैबिनेट|संसद|सुप्रीम कोर्ट|सोना|चांदी|पेट्रोल|डीजल|महंगाई|रेलवे|क्राइम|साइबर|ठगी|गिरफ्तार|फिल्म|बॉलीवुड|भारत|देश/i;
  return cat === 'national_central' || cat === 'jobs_schemes' || cat === 'markets_weather' || panIndiaKw.test(text);
}

function classifyShortMeta(text = '') {
  if (/upi|यूपीआई|बैंक|पेमेंट|rbi|लोन|टैक्स|emi/i.test(text)) {
    return { category: 'UPI अलर्ट', slotLabel: 'UPI व बैंकिंग ★', bottomText: 'UPI, बैंकिंग नियम, डिजिटल पेमेंट और देश की बड़ी ख़बरें' };
  }
  if (/टेक|tech|whatsapp|व्हाट्सएप|instagram|इंस्टाग्राम|facebook|मोबाइल|ऐप|\bai\b/i.test(text)) {
    return { category: 'टेक न्यूज़', slotLabel: 'टेक अपडेट ★', bottomText: 'टेक, WhatsApp, मोबाइल ऐप्स और डिजिटल दुनिया की बड़ी ख़बरें' };
  }
  if (/नीति|योजना|सरकार|नियम|बजट|कानून|पीएम|मोदी|कैबिनेट|रेलवे/i.test(text)) {
    return { category: 'सरकारी योजना', slotLabel: 'सरकारी नीति ★', bottomText: 'सरकारी योजनाएं, नए नियम और देश की प्रमुख नीतिगत ख़बरें' };
  }
  if (/सोना|चांदी|gold|silver|पेट्रोल|डीजल|बाजार|महंगाई|रेट|भाव/i.test(text)) {
    return { category: 'बाज़ार भाव', slotLabel: 'सोना-चांदी व भाव ★', bottomText: 'सोना-चांदी, पेट्रोल-डीजल और आम आदमी के बजट की बड़ी ख़बरें' };
  }
  if (/क्राइम|crime|हत्या|गिरफ्तार|पुलिस|ठगी|साइबर|धोखाधड़ी/i.test(text)) {
    return { category: 'क्राइम अलर्ट', slotLabel: 'क्राइम अलर्ट ★', bottomText: 'देशभर की बड़ी क्राइम और साइबर सुरक्षा अलर्ट ख़बरें' };
  }
  return { category: 'देश की ख़बर', slotLabel: 'देश की बड़ी ख़बर ★', bottomText: 'टेक, UPI, सरकारी नीति, सोना-चांदी और देश की तमाम बड़ी ख़बरें' };
}

function computeStaggeredIstIso(istDate, idx) {
  const slots = ['07:00', '08:30', '10:00', '11:30', '13:00', '14:30', '16:00', '17:30', '19:00', '20:30', '21:30', '22:30'];
  const hhmm = slots[idx % slots.length];
  let iso = `${istDate}T${hhmm}:00+05:30`;
  if (Date.parse(iso) <= Date.now() + 10 * 60 * 1000) {
    const nextDay = new Date(Date.parse(`${istDate}T00:00:00+05:30`) + 86400 * 1000);
    const nextIst = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(nextDay);
    iso = `${nextIst}T${hhmm}:00+05:30`;
  }
  return iso;
}

async function buildPanIndiaShorts(orderedResults, finalStories, istDate) {
  const { maxShorts, youtubeShortsLimit } = resolveRunLimits();
  if (maxShorts === 0) return [];
  const picked = [];
  const seenNorm = new Set();
  for (const item of orderedResults || []) {
    if (!isPanIndiaShortCandidate(item)) continue;
    const rawH = stripLeadingEnglishPrefix(stripPublisher(item.headline || '').split(/\s+[-–—]\s+(?=[A-Za-z])/)[0].trim());
    const norm = rawH.toLowerCase().slice(0, 50);
    if (!norm || seenNorm.has(norm)) continue;
    if (picked.some((p) => isSimilarTopic(p.headline, rawH))) continue;
    seenNorm.add(norm);
    const matchStory = (finalStories || []).find((s) => isSimilarTopic(s.headline, rawH));
    picked.push({
      headline: rawH,
      description: stripMetaPhrases(item.description || ''),
      sourceUrl: item.sourceUrl || '',
      sourceName: item.sourceName || '',
      publishedAt: item.publishedAt || '',
      images: []
    });
    if (picked.length >= maxShorts) break;
  }

  const fallbackShorts = picked.map((p, idx) => {
    const id = `short_${String(idx + 1).padStart(2, '0')}`;
    const meta = classifyShortMeta(`${p.headline} ${p.description}`);
    const baseScript = stripMetaPhrases(`${p.headline}। ${p.description || 'इस महत्वपूर्ण राष्ट्रीय अपडेट का सीधा असर देशभर के नागरिकों पर पड़ सकता है।'}`).slice(0, 520);
    const hShort = p.headline.slice(0, 75);
    return {
      id,
      category: meta.category,
      slotLabel: meta.slotLabel,
      headline: p.headline.slice(0, 110),
      points: [],
      summary: (p.description || p.headline).slice(0, 220),
      script: baseScript,
      anchorScript: baseScript,
      emotion: /क्राइम|ठगी|हत्या|अलर्ट/i.test(p.headline) ? 'aggressive' : 'normal',
      bottomText: meta.bottomText,
      sourceUrl: p.sourceUrl || '',
      sourceName: p.sourceName || '',
      publishedAt: p.publishedAt || '',
      images: [],
      ytTitle: `${hShort} #Shorts #NewsYatra`.slice(0, 95),
      ytDescription: `${p.headline}\n\n${p.description || ''}\n\n#Shorts #NewsYatra #HindiNews #BreakingNews #IndiaNews`,
      ytTags: 'Shorts, News Yatra, Hindi News, Breaking News, India News, Viral News',
      publishToYouTube: idx < youtubeShortsLimit,
      scheduledAt: computeStaggeredIstIso(istDate, idx),
      approved: false
    };
  });

  if (!GEMINI_KEYS.length || geminiExhausted || !picked.length) {
    return fallbackShorts;
  }

  try {
    const prompt = `You are a viral Hindi YouTube Shorts & Facebook Reels producer for "News Yatra" (Pan-India audience).
Convert these ${picked.length} nationwide stories into high-retention 45-60 second Hindi vertical Shorts.

Return ONLY valid JSON: {"shorts": [ ... ]} with exactly ${picked.length} items matching index 0..${picked.length - 1}.
Each item must have:
- "headline": crisp Hindi headline (use 1 comma ',' to split yellow hook + white punchline, max 95 chars)
- "points": array of 3 to 5 short Hindi bullet points (<= 65 chars each) IF it is an explainer/rules/rates/list topic, OR empty array [] if it is a direct breaking news story
- "summary": 2-line Hindi summary (used when points is [])
- "script": natural 45-60 second spoken Hindi voiceover (85-115 words, NO channel outro like जुड़े रहिए)
- "emotion": "normal" | "aggressive" | "emotional"
- "ytTitle": high-CTR Hindi+Hinglish title with #Shorts (max 95 chars)
- "ytDescription": 2-line summary + 6 hashtags (#Shorts #NewsYatra #HindiNews ...)
- "ytTags": 10 comma-separated Hindi+English tags

Stories:
${JSON.stringify(picked.map((p, i) => ({ idx: i, headline: p.headline, details: p.description.slice(0, 260) })))}`;

    const res = await callGemini({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: 'application/json' }
    }, 25000);
    if (res.ok) {
      const parsed = JSON.parse(res.data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}');
      const aiList = Array.isArray(parsed.shorts) ? parsed.shorts : [];
      return fallbackShorts.map((fb, idx) => {
        const ai = aiList[idx];
        if (!ai) return fb;
        const pts = Array.isArray(ai.points) ? ai.points.map((x) => stripMetaPhrases(String(x))).filter(Boolean).slice(0, 5) : [];
        const script = stripMetaPhrases(String(ai.script || fb.script));
        const emo = ['normal', 'aggressive', 'emotional'].includes(String(ai.emotion || '').toLowerCase()) ? String(ai.emotion).toLowerCase() : fb.emotion;
        return {
          ...fb,
          headline: stripMetaPhrases(String(ai.headline || fb.headline)).slice(0, 110),
          points: pts.length >= 2 ? pts : [],
          summary: stripMetaPhrases(String(ai.summary || fb.summary)).slice(0, 240),
          script,
          anchorScript: script,
          emotion: emo,
          ytTitle: String(ai.ytTitle || fb.ytTitle).slice(0, 95),
          ytDescription: String(ai.ytDescription || fb.ytDescription),
          ytTags: Array.isArray(ai.ytTags) ? ai.ytTags.join(', ') : String(ai.ytTags || fb.ytTags)
        };
      });
    }
  } catch (e) {
    console.warn('[Pan-India Shorts fallback]', e.message);
  }
  return fallbackShorts;
}

function shouldIncludeMorningSpecial(env = process.env) {
  const raw = String(env.INCLUDE_MORNING_SPECIAL ?? '').trim().toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no') return false;
  if (raw === 'true' || raw === '1' || raw === 'yes') return true;
  return resolveRunLimits(env).maxStories > 5;
}

  const roundNum = resolveRoundNum();
  const baseCtx = resolveRunContext(workDir, process.argv, 'fetch');
  const sessionKey = baseCtx.session;
  const batchId = `${baseCtx.istDate}_${sessionKey}_${Date.now()}`;
  const ctx = resolveRunContext(workDir, [...process.argv, `--batch-id=${batchId}`], 'fetch');
  fs.mkdirSync(ctx.runDir, { recursive: true });
  const morningRssCtx = results
    .filter((r) => r.categoryKey === 'morning_special')
    .slice(0, 8)
    .map((r) => r.headline)
    .join(' | ');
  const specialStories = (shouldIncludeMorningSpecial() && (!roundNum || roundNum === 1))
    ? await buildMorningSpecialStories(ctx.istDate, morningRssCtx)
    : [];
  const { maxStories: limitMaxStories } = resolveRunLimits();
  const { orderedAll: finalStories, slotMap } = assignStoriesToSlots(specialStories, stories, {
    maxStories: limitMaxStories,
    round: roundNum,
    slotKey: slotOnlyKey,
    istDate: ctx.istDate
  });

  // Rewrite any cross-slot repeated story with fresh opening, wording, sentence structure, and time-of-day framing
  const rewriteUsedOpenings = [];
  let crossSlotRewrites = 0;
  for (let idx = 0; idx < finalStories.length; idx++) {
    const st = finalStories[idx];
    if (st.isCrossSlotRepeat) {
      crossSlotRewrites++;
      const rewritten = await buildAnchorNarration(
        st.headline,
        st.sourceFacts || '',
        st.sourceFacts || '',
        st.bullets || [],
        st.location || 'बिहार-झारखंड',
        {
          isFirst: false,
          isLast: false,
          usedOpenings: rewriteUsedOpenings,
          sourceName: st.sourceName || '',
          slotKey: st.slotKey,
          slotLabel: st.slotLabel,
          isCrossSlotRepeat: true,
          previousScript: st.previousScript || st.anchorScript || '',
          previousSlotLabel: st.previousSlotLabel || '',
          variantIdx: idx + crossSlotRewrites
        }
      );
      let nextScript = rewritten && rewritten.script ? rewritten.script : '';
      if (!nextScript || nextScript === st.anchorScript || nextScript === st.previousScript) {
        nextScript = rewriteCrossSlotFallback(st.headline, st.sourceFacts || '', { slotKey: st.slotKey }, st.previousScript || st.anchorScript || '', idx + crossSlotRewrites);
      }
      st.anchorScript = nextScript;
      st.wordCount = nextScript.split(/\s+/).filter(Boolean).length;
      if (rewritten && rewritten.emotion) st.emotion = rewritten.emotion;
      st.aiStatus = rewritten ? `${rewritten.aiStatus} (Cross-Slot Fresh Rewrite)` : 'Cross-Slot Fallback Rewrite';
    }
    if (st.anchorScript) {
      rewriteUsedOpenings.push(st.anchorScript.split(/[।,]/)[0].trim().slice(0, 60));
    }
    delete st.previousScript;
    const baseSeed = st.canonical_url || st.sourceUrl || st.headline;
    st.story_id = makeStoryId('story', `${baseSeed}|${st.slotKey || 'slot01'}`, batchId, idx);
  }
  const activeSlotMetas = roundNum ? SLOTS_META.filter((m) => m.round === roundNum) : SLOTS_META;
  console.log(`[Slot Summary] ${activeSlotMetas.map((m) => `${m.slotKey}=${(slotMap[m.slotKey] || []).length}`).join(', ')} (cross-slot rewrites=${crossSlotRewrites})`);

  const masterSeo = await generateYouTubeSeo(finalStories, sessionKey, ctx.sessionTitle, ctx.istDate);
  const slotsManifest = [];
  for (const meta of activeSlotMetas) {
    const slotStories = slotMap[meta.slotKey] || [];
    if (!slotStories.length) continue;
    const ts = computeSlotTimestampsIst(ctx.istDate, meta.startHr, meta.endHr);
    const slotTop = slotStories[0]?.headline || meta.title;
    const slotBullets = slotStories.slice(0, 6).map((s) => `• ${s.headline}`).join('\n');
    const nextMeta = SLOTS_META.find((m) => m.startHr === meta.endHr) || null;
    const audienceSegments = buildAudienceSegments(meta, slotStories, nextMeta);
    slotsManifest.push({
      slotKey: meta.slotKey,
      batchPair: meta.batchPair || meta.slotKey,
      title: meta.title,
      windowLabel: meta.windowLabel,
      focus: meta.focus || '',
      themeColor: meta.themeColor,
      startHr: meta.startHr,
      endHr: meta.endHr,
      slotStartIst: ts.slotStartIst,
      slotEndIst: ts.slotEndIst,
      slotStartMs: ts.slotStartMs,
      slotEndMs: ts.slotEndMs,
      storyIds: slotStories.map((s) => s.story_id),
      story_ids: slotStories.map((s) => s.story_id),
      storyCount: slotStories.length,
      newCount: slotStories.filter((s) => !s.isOldClip).length,
      oldCount: slotStories.filter((s) => s.isOldClip).length,
      audienceSegments,
      status: 'pending',
      ytTitle: `${slotTop} | ${meta.title}`.slice(0, 92),
      ytDescription: `${meta.title} (${meta.windowLabel} • ${ctx.istDate})\n\n${slotBullets}\n\n${masterSeo.ytDescription.split('\n').slice(-2).join('\n')}`,
      ytTags: masterSeo.ytTags
    });
  }

  const seoMeta = masterSeo;
  const shorts = await buildPanIndiaShorts(orderedResults, finalStories, ctx.istDate);
  shorts.forEach((sh, idx) => {
    const permanentId = makeStoryId('short', sh.headline || sh.script, batchId, idx);
    sh.story_id = permanentId;
    sh.id = permanentId;
  });
  const limits = resolveRunLimits();
  const out = {
    batch_id: batchId,
    istDate: ctx.istDate,
    session: sessionKey,
    run_mode: limits.runMode,
    youtube_shorts_limit: limits.youtubeShortsLimit,
    title: ctx.sessionTitle,
    introDuration: 4,
    ytTitle: seoMeta.ytTitle,
    ytDescription: seoMeta.ytDescription,
    ytTags: seoMeta.ytTags,
    overnightWindow: OVERNIGHT_WINDOW,
    slotsManifest,
    stories: finalStories,
    shorts
  };
  out.manifest = buildManifest(out);

  const storiesPath = path.join(workDir, 'stories.json');
  fs.writeFileSync(storiesPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(workDir, 'manifest.json'), JSON.stringify(out.manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'stories.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'manifest.json'), JSON.stringify(out.manifest, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'slots_manifest.json'), JSON.stringify({ batch_id: batchId, istDate: ctx.istDate, session: sessionKey, slots: slotsManifest }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'shorts.json'), JSON.stringify({ batch_id: batchId, istDate: ctx.istDate, session: sessionKey, shorts }, null, 2) + '\n', 'utf8');
  const reviewDataOut = {
    batch_id: batchId,
    istDate: ctx.istDate,
    session: sessionKey,
    status: 'audio_pending',
    ytTitle: seoMeta.ytTitle,
    ytDescription: seoMeta.ytDescription,
    ytTags: seoMeta.ytTags,
    slotsManifest,
    manifest: out.manifest,
    stories: finalStories.map((st) => ({
      id: st.id,
      story_id: st.story_id,
      slotKey: st.slotKey || 'slot01',
      slotLabel: st.slotLabel || '',
      headline: st.headline,
      category: st.category || '',
      story_type: st.story_type || 'general_issue',
      who: st.who || st.location || '',
      where: st.where || st.location || '',
      what: st.what || st.headline || '',
      sourceUrl: st.sourceUrl || '',
      sourceName: st.sourceName || '',
      publishedAt: st.publishedAt || '',
      sourceFacts: st.sourceFacts || st.description || '',
      script: st.anchorScript || '',
      script_hash: out.manifest.items[st.story_id]?.script_hash || '',
      scenes: [],
      images: []
    })),
    shorts: shorts.map((sh) => ({
      id: sh.id,
      story_id: sh.story_id,
      headline: sh.headline,
      category: sh.category || '',
      sourceUrl: sh.sourceUrl || '',
      sourceName: sh.sourceName || '',
      publishedAt: sh.publishedAt || '',
      script: sh.script || sh.anchorScript || '',
      script_hash: out.manifest.items[sh.story_id]?.script_hash || '',
      images: [],
      approved: false
    }))
  };
  fs.writeFileSync(path.join(workDir, 'review_data.json'), JSON.stringify(reviewDataOut, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'review_data.json'), JSON.stringify(reviewDataOut, null, 2) + '\n', 'utf8');

  recordSeenNews(finalStories, SEEN_NEWS_PATH, ctx.istDate);
  recordRecentStories(finalStories, RECENT_STORIES_PATH);
  upsertClipPoolFromStories(finalStories.filter((s) => !s.isOldClip), CLIP_POOL_PATH, ctx.istDate);
  const previewLines = finalStories.map((s, i) => (
    `=== ${i + 1}. [${s.story_id}] ${s.headline} (${s.sourceName || 'Source'}) ===\n` +
    `SOURCE FACTS: ${s.sourceFacts || s.description || '(none)'}\n` +
    `ANCHOR SCRIPT: ${s.anchorScript}\n`
  ));
  fs.writeFileSync(path.join(ctx.runDir, 'script_vs_facts_preview.txt'), previewLines.join('\n'), 'utf8');
  console.log('--- Script vs Source Facts Preview ---\n' + previewLines.slice(0, 5).join('\n'));
  console.log(`Fetched ${finalStories.length} stories across ${slotsManifest.length} slots + ${shorts.length} Pan-India shorts -> ${ctx.runDir}/stories.json (session: ${sessionKey}, Gemini AI: ${GEMINI_KEYS.length ? `ON (${GEMINI_KEYS.length} key(s))` : 'OFF'})`);
  console.log(`[LLM Summary] Stories processed: ${finalStories.length} (+ ${shorts.length} shorts) | Total LLM calls: ${totalLlmCalls} (Gemini: ${geminiLlmCalls}, Groq: ${groqLlmCalls})`);
  const skippedNote = skippedThinStories.length ? `\n⚠️ Skipped ${skippedThinStories.length} thin stories (too few details): ${skippedThinStories.slice(0, 3).map((x) => x.headline).join(' | ')}` : '';
  const warnNote = fewerStoriesWarning ? `\n${fewerStoriesWarning}` : '';
  await notifyTelegram(
    `Scripts DONE [${sessionKey}]: ${finalStories.length} scripts ready across ${slotsManifest.length} slots.${warnNote}${skippedNote}`
  );
  for (const s of finalStories) {
    console.log(`  [${s.id}] (${s.imageMode}) ${s.headline}`);
    if (s.searchQuery) console.log(`       QUERY  -> "${s.searchQuery}"`);
    console.log(`       IMAGES ->`, s.images);
  }
}

function parsePublishTimestampMs(item = {}) {
  const raw = String(item.publishedAt || item.pubDate || item.isoDate || item.updated || '').trim();
  if (!raw) return 0;
  const ts = Date.parse(raw);
  return Number.isFinite(ts) && ts > 0 ? ts : 0;
}

function formatIstTimestamp(tsMs) {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return 'missing';
  return new Date(tsMs + 5.5 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' IST';
}

function filterArticlesByFreshness(items = [], options = {}) {
  const nowMs = Number(options.nowMs || Date.now());
  const runMode = String(options.runMode || '').trim().toLowerCase();
  const hardMaxMs = 24 * 60 * 60 * 1000;
  const todayNewsMaxMs = Number(options.maxAgeHours || 18) * 60 * 60 * 1000;
  const effectiveMaxMs = runMode === 'today_news' ? Math.min(hardMaxMs, todayNewsMaxMs) : hardMaxMs;

  const kept = [];
  const droppedStale = [];
  const droppedMissingTs = [];

  for (const item of items || []) {
    const ts = parsePublishTimestampMs(item);
    const clone = { ...item, _pubTs: ts };
    if (!ts) {
      if (clone.categoryKey === 'morning_special') {
        kept.push(clone);
      } else {
        droppedMissingTs.push(clone);
      }
      continue;
    }
    const ageMs = nowMs - ts;
    if (ageMs > effectiveMaxMs || ageMs > hardMaxMs) {
      droppedStale.push(clone);
      continue;
    }
    kept.push(clone);
  }

  kept.sort((a, b) => b._pubTs - a._pubTs);
  droppedStale.sort((a, b) => b._pubTs - a._pubTs);
  return {
    kept,
    droppedStale,
    droppedMissingTs,
    effectiveHours: Math.round(effectiveMaxMs / (60 * 60 * 1000))
  };
}

function isImportantCentralNews(text = '') {
  const t = text.toLowerCase();
  const important = [
    'मोदी', 'पीएम', 'प्रधानमंत्री', 'कैबिनेट', 'केंद्र सरकार', 'केंद्रीय', 'सरकार', 'संसद', 'लोकसभा', 'राज्यसभा',
    'बजट', 'टैक्स', 'इनकम टैक्स', 'जीएसटी', 'सब्सिडी', 'रेलवे', 'ट्रेन', 'हाईवे', 'एनएचएआई', 'सड़क',
    'सुप्रीम कोर्ट', 'हाईकोर्ट', 'रक्षा', 'सेना', 'विदेश', 'चुनाव', 'राहुल गांधी', 'अमित शाह',
    'मंत्रिमंडल', 'कानून', 'नियम', 'नीति', 'योजना', 'आरबीआई', 'पीआईबी', 'बैंक', 'यूपीआई', 'ईपीएफओ',
    'पेंशन', 'आधार', 'पैन', 'बीमा', 'किसान', 'इसरो', 'एयरपोर्ट', 'विमान', 'राष्ट्रीय', 'भारत', 'देश',
    'cabinet', 'supreme court', 'parliament', 'modi', 'budget', 'rbi', 'epfo', 'gst', 'upi', 'railways', 'pib', 'national'
  ];
  return important.some((kw) => t.includes(kw));
}

function isAllowedRegionalNews(text = '', categoryKey = '') {
  const s = String(text || '');
  const hasBiharJharkhand = /(बिहार|झारखंड|पटना|रांची|धनबाद|जमशेदपुर|बोकारो|गिरिडीह|हज़ारीबाग|हजारीबाग|देवघर|दुमका|गया|भागलपुर|मुजफ्फरपुर|दरभंगा|पूर्णिया|बेगूसराय|नालंदा|पलामू|गढ़वा|कोडरमा|रामगढ़|bihar|jharkhand|patna|ranchi|dhanbad|jamshedpur|bokaro|giridih|hazaribagh|deoghar|gaya|bhagalpur|muzaffarpur|darbhanga|purnia)/i.test(s);
  const hasMajorCentral = /(पीएम मोदी|नरेंद्र मोदी|प्रधानमंत्री|केंद्र सरकार|कैबिनेट|संसद|लोकसभा|राज्यसभा|सुप्रीम कोर्ट|आरबीआई|रेलवे|मौसम विभाग|आयुष्मान|पीएम किसान|पीएम आवास|pm modi|prime minister|central govt|union cabinet|parliament|supreme court|rbi|railways|imd)/i.test(s);

  // Strictly block UP local news and other non-Bihar/Jharkhand state local news
  const hasUpLocal = /(उत्तर प्रदेश|लखनऊ|वाराणसी|बनारस|काशी|कानपुर|प्रयागराज|इलाहाबाद|आगरा|गोरखपुर|मेरठ|नोएडा|ग्रेटर नोएडा|गाजियाबाद|अयोध्या|मथुरा|बरेली|झाँसी|झांसी|अलीगढ़|मुरादाबाद|सहारनपुर|योगी आदित्यनाथ|uttar pradesh|lucknow|varanasi|kanpur|prayagraj|agra|gorakhpur|noida|ghaziabad|ayodhya|meerut|bareilly)/i.test(s)
    || /(?:^|[\s,।:;!?\-\(\)\[\]'"])यूपी(?:$|[\s,।:;!?\-\(\)\[\]'"])/.test(s);
  const hasOtherStateLocal = /(राजस्थान|जयपुर|जोधपुर|मध्य प्रदेश|भोपाल|इंदौर|छत्तीसगढ़|रायपुर|महाराष्ट्र|मुंबई|पुणे|गुजरात|अहमदाबाद|सूरत|पंजाब|चंडीगढ़|हरियाणा|गुरुग्राम|पश्चिम बंगाल|कोलकाता|तमिलनाडु|चेन्नई|कर्नाटक|बेंगलुरु|केरल|तेलंगाना|हैदराबाद|आंध्र प्रदेश|उत्तराखंड|देहरादून|हिमाचल|शिमला|ओडिशा|भुवनेश्वर|असम|गुवाहाटी|rajasthan|jaipur|madhya pradesh|bhopal|indore|chhattisgarh|raipur|maharashtra|mumbai|gujarat|ahmedabad|punjab|haryana|kolkata|chennai|bengaluru|hyderabad|dehradun|odisha|assam)/i.test(s);
  const hasNonEssentialWorld = /(यूक्रेन|रूस|पुतिन|ट्रंप|अमेरिका|इजरायल|गाजा|ईरान|ब्रिटेन|फ्रांस|पाकिस्तान|चीन|जापान|ukraine|russia|putin|trump|america|usa|israel|gaza|iran|pakistan|china)/i.test(s);

  if (hasUpLocal && !hasBiharJharkhand) return false;
  if (hasOtherStateLocal && !hasBiharJharkhand && !hasMajorCentral) return false;
  if (hasNonEssentialWorld && !hasBiharJharkhand && !/(भारत|इंडिया|india|pm modi|पीएम मोदी)/i.test(s)) return false;

  if (['bihar', 'bihar_districts', 'jharkhand', 'jharkhand_districts', 'dhanbad_local'].includes(categoryKey)) {
    return !hasUpLocal || hasBiharJharkhand;
  }
  if (categoryKey === 'markets_weather') {
    const hasRateOrWeather = /(सोना|चांदी|सर्राफा|पेट्रोल|डीजल|एलपीजी|गैस सिलेंडर|सिलेंडर|मंडी|भाव|रेट|कीमत|gold|silver|petrol|diesel|lpg|rate|price|मौसम|कोहरा|बारिश|ठंड|शीतलहर|तापमान|imd|weather)/i.test(s);
    return hasBiharJharkhand || (!hasUpLocal && !hasOtherStateLocal && hasRateOrWeather);
  }
  if (categoryKey === 'national_central') {
    return hasBiharJharkhand || hasMajorCentral || isImportantCentralNews(s);
  }
  if (['bollywood', 'social_media', 'tech_bank_upi', 'sports', 'entertainment_trends'].includes(categoryKey)) {
    return true;
  }
  if (categoryKey === 'education_train') {
    return hasBiharJharkhand || hasMajorCentral || /(रेलवे|ट्रेन|परीक्षा|रिजल्ट|एडमिट|बोर्ड|स्कूल|कॉलेज|यूनिवर्सिटी|railway|train|exam)/i.test(s);
  }
  return hasBiharJharkhand || hasMajorCentral;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  canonicalizeUrl,
  normalizeTitleTokens,
  jaccardSimilarity,
  computeStoryId,
  loadSeenNews,
  parsePublishTimestampMs,
  filterArticlesByFreshness,
  formatHindiDateIST,
  sanitizeScriptDates,
  hasExactTerm,
  detectLocation,
  validateEntityAndLocationGrounding,
  validateScriptGroundedInSource,
  isErrorOrEmptyPage,
  hasEnoughArticleDetails,
  verifyLinkMatchesStory,
  mergeBatchLlmResponsesByStoryId,
  stripMediaOutletNames,
  isDuplicateStory,
  loadRecentStories,
  recordRecentStories,
  loadClipPool,
  pruneExpiredClipPool,
  pickOldClipsFromPool,
  classifyQuotaBucket,
  buildAudienceSegments,
  SLOTS_META,
  assignStoriesToSlots,
  isAllowedRegionalNews,
  isDuplicateAgainstSeen,
  recordSeenNews,
  stripMetaPhrases,
  hasEnoughArticleDetails,
  hasConcretePriceDetails,
  SLOTS_META,
  OVERNIGHT_WINDOW,
  computeSlotTimestampsIst,
  resolveRunLimits,
  assignStoriesToSlots,
  rewriteCrossSlotFallback,
  detectFocusDistrict,
  balanceDistrictBuckets,
  detectLocation,
  resolveRoundNum
};
