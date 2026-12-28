const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { resolveRunContext } = require('./ist-helper');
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
const GEMINI_MODELS = ['gemini-3.5-flash-lite', 'gemini-2.5-flash'];

async function callGemini(bodyObj, timeoutMs = 15000) {
  if (!GEMINI_KEYS.length) {
    return { ok: false, status: 0, errMsg: 'GEMINI_API_KEY(S) missing' };
  }
  if (geminiExhausted) {
    return { ok: false, status: 429, errMsg: 'All Gemini keys exhausted (circuit breaker)' };
  }

  const backoffMs = [1500, 3000, 5000];
  const maxAttempts = GEMINI_KEYS.length * 2; // max 1 retry per key
  let lastStatus = 0;
  let lastErr = '';
  let consecutive429 = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const elapsed = Date.now() - lastGeminiCallAt;
    if (lastGeminiCallAt > 0 && elapsed < GEMINI_PACING_MS) {
      await new Promise((r) => setTimeout(r, GEMINI_PACING_MS - elapsed));
    }
    const keyIdx = geminiKeyIdx;
    geminiKeyIdx = (keyIdx + 1) % GEMINI_KEYS.length; // round-robin across keys
    const key = GEMINI_KEYS[keyIdx];
    const modelName = GEMINI_MODELS[Math.min(Math.floor(attempt / GEMINI_KEYS.length), GEMINI_MODELS.length - 1)];
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${key}`;
    lastGeminiCallAt = Date.now();
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyObj),
        signal: AbortSignal.timeout(timeoutMs)
      });
      if (res.ok) {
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
      if ((res.status === 503 || res.status === 500 || res.status === 404) && attempt + 1 < maxAttempts) {
        const waitMs = backoffMs[Math.min(attempt, backoffMs.length - 1)];
        console.warn(`[Gemini ${res.status}] (${modelName}) Retrying with backoff ${waitMs}ms...`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      return { ok: false, status: lastStatus, errMsg: lastErr };
    } catch (e) {
      lastErr = e.message || String(e);
      if (attempt + 1 < maxAttempts) {
        await new Promise((r) => setTimeout(r, backoffMs[Math.min(attempt, backoffMs.length - 1)]));
        continue;
      }
      return { ok: false, status: lastStatus || 0, errMsg: lastErr };
    }
  }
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
  ['झारखंड विधानसभा', 'Jharkhand Vidhan Sabha building Ranchi'],
  ['विधानसभा', 'Jharkhand Vidhan Sabha building Ranchi'],
  ['शीतकालीन सत्र', 'Jharkhand Vidhan Sabha building Ranchi'],
  ['सदन की कार्यवाही', 'Jharkhand Vidhan Sabha building Ranchi'],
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

function detectLocation(text) {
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
    if (text.includes(k)) return v;
  }
  const districts = [
    ['धनबाद', 'धनबाद'],
    ['रांची', 'रांची'],
    ['जमशेदपुर', 'जमशेदपुर'],
    ['बोकारो', 'बोकारो'],
    ['देवघर', 'देवघर'],
    ['गिरिडीह', 'गिरिडीह'],
    ['हजारीबाग', 'हजारीबाग'],
    ['दुमका', 'दुमका'],
    ['पलामू', 'पलामू'],
    ['मेदिनीनगर', 'मेदिनीनगर, पलामू'],
    ['चाईबासा', 'चाईबासा'],
    ['सरायकेला', 'सरायकेला'],
    ['रामगढ़', 'रामगढ़'],
    ['चतरा', 'चतरा'],
    ['कोडरमा', 'कोडरमा'],
    ['गोड्डा', 'गोड्डा'],
    ['साहिबगंज', 'साहिबगंज'],
    ['पाकुड़', 'पाकुड़'],
    ['जामताड़ा', 'जामताड़ा'],
    ['लातेहार', 'लातेहार'],
    ['लोहरदगा', 'लोहरदगा'],
    ['गुमला', 'गुमला'],
    ['सिमडेगा', 'सिमडेगा'],
    ['खूंटी', 'खूंटी'],
    ['गढ़वा', 'गढ़वा'],
    ['Ranchi', 'रांची'],
    ['Dhanbad', 'धनबाद'],
    ['Jamshedpur', 'जमशेदपुर'],
    ['Bokaro', 'बोकारो'],
    ['Deoghar', 'देवघर']
  ];
  for (const [k, v] of districts) {
    if (text.includes(k)) return v;
  }
  return 'झारखंड';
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
        generationConfig: { responseMimeType: 'application/json' }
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

function stripMetaPhrases(str = '') {
  let cleaned = (str || '')
    .replace(/Comprehensive up-to-date news coverage,?\s*aggregated from sources all over the world by Google News\.?/gi, ' ')
    .replace(/aggregated from sources all over the world by Google News\.?/gi, ' ')
    .replace(/Comprehensive up-to-date news coverage\.?/gi, ' ')
    // Strip LLM prompt/stage labels & bracketed directions
    .replace(/\[[^\]]{1,80}\]/g, ' ')
    .replace(/\b(emotion|script)\s*[:=]\s*(normal|aggressive|emotional)?\s*,?/gi, ' ')
    .replace(/\bemotion\s+(normal|aggressive|emotional)\s*,?\s*script\b\s*[:,-]?/gi, ' ')
    // Strip stray English duplicate number helpers like "thirty-one यानी"
    .replace(/\b[a-z-]+(?:\s+[a-z-]+)?\s+यानी\s+/gi, '')
    // Strip time-specific spoken intros/hours so audio stays 100% time-agnostic
    .replace(/(सुबह|दोपहर|शाम|रात)\s*(\d{1,2}\s*बजे(\s*तक)?\s*)?(की\s*)?(बड़ी|ताज़ा|फटाफट)\s*खबरें[,।:\s-]*/gi, ' ')
    .replace(/\b\d{1,2}\s*बजे(\s*तक)?\s*की\s*(बड़ी|ताज़ा|फटाफट)\s*खबरें[,।:\s-]*/gi, ' ')
    .replace(/[*_`#"]/g, ' ')
    .replace(/।+/g, '।')
    .replace(/,\s*,+/g, ',')
    .replace(/\s*([।,])\s*/g, '$1 ')
    .replace(/\s+/g, ' ')
    .trim();

  const kept = cleaned
    .split('।')
    .map((s) => s.trim())
    .filter(
      (s) =>
        s &&
        !/वैश्विक समाचार|गूगल न्यूज़|Google News|Comprehensive up-to-date|aggregated from sources|समेकित समाचार|अद्यतन कवरेज|विभिन्न स्रोतों से|RSS|जुड़े रहिए|News Yatra|ताज़ा और भरोसेमंद अपडेट्स|चैनल को सब्सक्राइब|देखते रहिए/i.test(s)
    );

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
  return finalParts.join('। ').trim();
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

async function fetchArticleDetails(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(5000)
    });
    if (!res.ok) return { ogImage: '', bodyText: '' };
    const html = await res.text();
    const imgMatch =
      html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    const descMatch =
      html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
      html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
    const paras = [...html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => decodeHtml(m[1]))
      .filter((p) => p.length > 35)
      .slice(0, 4);
    const bodyText = [descMatch ? decodeHtml(descMatch[1]) : '', ...paras].filter(Boolean).join(' ').slice(0, 1200);
    return {
      ogImage: imgMatch && isCleanImageUrl(imgMatch[1]) ? imgMatch[1] : '',
      bodyText: stripPublisher(bodyText)
    };
  } catch {
    return { ogImage: '', bodyText: '' };
  }
}

async function buildAnchorNarration(headline, description, articleBody, bullets, loc) {
  const cleanDesc = stripPublisher(articleBody || description || '');
  const rssFallback = cleanDesc ? `${headline}। ${cleanDesc.slice(0, 180)}` : headline;
  if (!GEMINI_KEYS.length || geminiExhausted) {
    const errMsg = !GEMINI_KEYS.length ? 'GEMINI_API_KEY(S) missing' : 'All Gemini keys exhausted (circuit breaker)';
    return { script: rssFallback, emotion: 'normal', aiStatus: errMsg };
  }

  try {
    const prompt = `You are an experienced, natural-sounding Hindi news anchor for "News Yatra".
Rewrite the given news story in simple, spoken, human-like Hindi (~105 to 140 words, 45-60 seconds of speaking time) strictly based ONLY on the provided article facts. Do NOT invent or assume extra details.

Return ONLY valid JSON with these exact keys:
{"emotion": "normal|aggressive|emotional", "script": "..."}

Emotion rules:
- "aggressive": breaking news, crime, arrests, protests, clashes, scams, heated political debate.
- "emotional": tragedy, deaths, accidents, mourning, heartfelt human-interest relief.
- "normal": standard government updates, weather, education, schemes, routine civic news.

Script rules:
1. Ban repetitive clichés: NEVER use "नमस्कार दोस्तों", "आज हम बात करेंगे", "आइए जानते हैं", "कमेंट में अपनी राय ज़रूर दें", or canned filler closing lines.
2. Vary the opening (Hook): Jump straight into the main issue, a surprising fact, or how it directly affects the viewer, naming the exact city, district, or locality from the article (never generically say "झारखंड में..." when a specific city/area is in the facts). Never repeat the exact headline verbatim.
3. Match the tone to the news and emotion.
4. Smart pauses for AI voice: Place commas (,) and dashes (—) where a real human would naturally pause or emphasize a point.
5. Natural factual endings (NO sign-offs): STRICTLY FORBIDDEN to end with any sign-off, outro, or channel promotion such as "ऐसे ही ताज़ा और भरोसेमंद अपडेट्स के लिए जुड़े रहिए News Yatra के साथ", "जुड़े रहिए", "देखते रहिए", or "सब्सक्राइब करें". End naturally on the final factual sentence or update so back-to-back stories flow smoothly like a real TV news broadcast. Do NOT force a question at the end.
6. Cleanliness & Time-Agnostic: NEVER mention specific clock times or time-of-day greetings like "सुबह 9 बजे", "दोपहर 12 बजे", or "शाम 6 बजे". No links, no source citations, no channel promotions, no markdown, no bullets, no emojis, no quotes. NEVER mention "Google News", "गूगल न्यूज़", "वैश्विक समाचार स्रोतों", "RSS", or any publisher names (inextlive, Dainik Jagran, Prabhat Khabar, Amar Ujala, ETV Bharat, etc.).
7. Fix stuttering/duplicate city prefixes (never write "जमशेदपुर में जमशेदपुर में...").

Location: ${loc}
Headline: ${headline}
Article Facts: ${cleanDesc || bullets.join('। ')}`;

    const res = await callGemini(
      {
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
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
    const aiText = stripMetaPhrases(
      rawScript
        .replace(/[*_`#"]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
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

async function fetchRss(source, categoryKey) {
  try {
    const res = await fetch(source.url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) return [];
    const xml = await res.text();
    const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].slice(0, 10);
    return items.map((m) => {
      const itemXml = m[1];
      const rawTitle = extractTag(itemXml, 'title');
      const link = extractTag(itemXml, 'link');
      const pubDate = extractTag(itemXml, 'pubDate');
      const desc = extractTag(itemXml, 'description');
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
        categoryKey
      };
    }).filter((x) => x.headline && x.sourceUrl);
  } catch {
    return [];
  }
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
    jharkhand: 'झारखंड विशेष',
    dhanbad_local: 'धनबाद लोकल',
    jobs_schemes: 'रोज़गार / योजना',
    official: 'सरकारी अपडेट'
  };

  const tasks = [];
  for (const [catKey, list] of Object.entries(sources)) {
    if (catKey === 'sensitiveKeywords' || !Array.isArray(list)) continue;
    for (const src of list) {
      tasks.push(fetchRss(src, catKey));
    }
  }

  const earlyCtx = resolveRunContext(workDir, process.argv, 'fetch');
  await notifyTelegram(`News Yatra [${earlyCtx.session}] started: Fetching fresh stories & scripts...`);
  const prevUrls = new Set();
  const prevNorms = new Set();
  const prevHeadlines = [];
  const outputRoot = path.join(workDir, 'output');
  if (fs.existsSync(outputRoot)) {
    const curFolder = `${earlyCtx.istDate}_${earlyCtx.session}`;
    for (const dirName of fs.readdirSync(outputRoot)) {
      if (!dirName.startsWith(`${earlyCtx.istDate}_`) || dirName === curFolder) continue;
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

  const results = (await Promise.all(tasks)).flat();
  const cutoffMs = Date.now() - 18 * 60 * 60 * 1000;
  for (const item of results) {
    const parsedTs = Date.parse(item.publishedAt || '');
    item._pubTs = Number.isFinite(parsedTs) ? parsedTs : 0;
  }
  results.sort((a, b) => b._pubTs - a._pubTs);
  const freshItems = results.filter((it) => it._pubTs >= cutoffMs);
  const olderItems = results.filter((it) => it._pubTs < cutoffMs);
  const orderedResults = [...freshItems, ...olderItems];
  console.log(`RSS items: ${results.length} total (${freshItems.length} within last 18h, ${olderItems.length} older fallback).`);

  const seen = new Set();
  const unique = [];
  for (const item of orderedResults) {
    const urlKey = (item.sourceUrl || '').trim();
    const norm = item.headline.trim().toLowerCase().slice(0, 60);
    if (!norm || seen.has(norm)) continue;
    if (urlKey && prevUrls.has(urlKey)) continue;
    if (prevNorms.has(norm)) continue;
    if (prevHeadlines.some((h) => isSimilarTopic(h, item.headline))) continue;
    if (unique.some((u) => isSimilarTopic(u.headline, item.headline))) continue;
    seen.add(norm);
    unique.push(item);
    if (unique.length >= 50) break;
  }

  const total = unique.length;
  const stories = [];
  const usedImageUrls = new Set();
  const usedImageHashes = new Set();

  let completedScripts = 0;
  let downloadedImagesCount = 0;
  let lastReportedCompleted = -1;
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
    for (let idx = 0; idx < unique.length; idx++) {
    const item = unique[idx];
    const rawCleanHeadline = stripLeadingEnglishPrefix(
      stripPublisher(item.headline).split(/\s+[-–—]\s+(?=[A-Za-z])/)[0].trim()
    );
    const cleanHeadline = stripLeadingJharkhand(rawCleanHeadline) || rawCleanHeadline;
    const cleanDesc = stripLeadingEnglishPrefix(stripPublisher(item.description));
    const fullText = `${cleanHeadline} ${cleanDesc}`;
    const orderKey = classifyStory(fullText, item.categoryKey);
    const orderObj = BROADCAST_ORDER.find((o) => o.key === orderKey) || BROADCAST_ORDER[0];

    const isExtremeSensitive = ['हत्या', 'शव', 'खून', 'बलात्कार', 'आत्महत्या', 'मर्डर'].some((kw) =>
      fullText.includes(kw)
    );
    const isAccident = ['दुर्घटना', 'एक्सीडेंट', 'सड़क हादसा', 'टक्कर', 'ओवरटेक', 'मौत'].some((kw) =>
      fullText.includes(kw)
    );

    const details = await fetchArticleDetails(item.sourceUrl);
    const loc = detectLocation(fullText);
    const { script: anchorScript, emotion, aiStatus } = await buildAnchorNarration(
      cleanHeadline,
      cleanDesc,
      details.bodyText,
      [],
      loc
    );
    const wordCount = anchorScript.split(/\s+/).filter(Boolean).length;

    const ogCandidate = details.ogImage || (isCleanImageUrl(item.image) ? item.image : '');
    const skipImages = process.argv.includes('--skip-images');
    let localImages = [];
    let imageSource = skipImages ? 'Deferred to Review Bundle' : 'Python Image Selector';
    let namedEntities = [];
    let imageDetails = [];
    let beatAudit = [];
    let searchQuery = '';

    if (!isExtremeSensitive && !skipImages) {
      try {
        const fullSummaryForImage = [anchorScript, cleanDesc].filter(Boolean).join('\n');
        const pyArgs = [
          path.join(workDir, 'image_selector.py'),
          '--headline', cleanHeadline,
          '--summary', fullSummaryForImage,
          '--story-id', String(idx + 1),
          '--out-dir', imagesDir
        ];
        if (ogCandidate) {
          pyArgs.push('--og-image', ogCandidate);
        }
        const pyOut = execFileSync(process.platform === 'win32' ? 'py' : 'python3', pyArgs, { encoding: 'utf8', timeout: 360000 });
        const match = pyOut.match(/SELECTED_JSON:(\[.*\])/);
        if (match) {
          const absList = JSON.parse(match[1]);
          localImages = absList.map((p) => 'images/' + path.basename(p));
          imageSource = localImages.some((p) => p.includes('_slide.jpg')) ? 'Headline Slide' : 'Python AI Selector';
        }
        const metaMatch = pyOut.match(/META_JSON:(\{.*\})/);
        if (metaMatch) {
          const metaObj = JSON.parse(metaMatch[1]);
          namedEntities = metaObj.named_entities || [];
          imageDetails = metaObj.image_details || [];
          beatAudit = metaObj.beat_audit || [];
        }
      } catch (err) {
        console.error(`image_selector.py failed for story ${idx + 1}:`, err.message);
      }
    }

    if (localImages.length === 0) {
      const defaultNews = path.join(imagesDir, 'default-news.jpg');
      if (!fs.existsSync(defaultNews)) {
        execFileSync(
          'ffmpeg',
          ['-y', '-f', 'lavfi', '-i', 'color=c=#061838:s=1920x1080:d=1', '-frames:v', '1', '-q:v', '2', defaultNews],
          { stdio: 'ignore' }
        );
      }
      localImages = ['images/default-news.jpg'];
      imageSource = 'Safe Fallback';
    }

    const normHead = cleanHeadline.toLowerCase().slice(0, 35);

    let bullets = [];
    if (cleanDesc) {
      bullets = cleanDesc
        .split(/[।|,;]|(?<!\d)\.(?!\d)/)
        .map((s) => stripPublisher(s.trim()))
        .filter((s) => s.length > 10 && !s.toLowerCase().startsWith(normHead));
    }
    if (bullets.length < 3) {
      const headParts = cleanHeadline
        .split(/[,:–—]/)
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
      index: `खबर ${idx + 1}/${total}`,
      duration: 15,
      category: orderObj.label,
      location: loc,
      credit: `फोटो/स्रोत: ${item.sourceName}`,
      sourceName: item.sourceName,
      sourceUrl: item.sourceUrl,
      publishedAt: item.publishedAt,
      ogImage: ogCandidate,
      imageMode: 'photo',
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
    'News Yatra', 'Hindi News', 'Breaking News', 'Aaj Ki Taaza Khabar', 'Jharkhand News',
    'Ranchi News', 'Dhanbad News', 'Sarkari Yojana', 'Mausam Samachar', 'Gold Silver Rate',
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
        generationConfig: { responseMimeType: 'application/json' }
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

  const ctx = resolveRunContext(workDir, process.argv, 'fetch');
  fs.mkdirSync(ctx.runDir, { recursive: true });
  const sessionKey = ctx.session;
  const seoMeta = await generateYouTubeSeo(stories, sessionKey, ctx.sessionTitle, ctx.istDate);
  const out = {
    istDate: ctx.istDate,
    session: sessionKey,
    title: ctx.sessionTitle,
    introDuration: 4,
    ytTitle: seoMeta.ytTitle,
    ytDescription: seoMeta.ytDescription,
    ytTags: seoMeta.ytTags,
    stories
  };

  const storiesPath = path.join(workDir, 'stories.json');
  fs.writeFileSync(storiesPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(ctx.runDir, 'stories.json'), JSON.stringify(out, null, 2) + '\n', 'utf8');
  console.log(`Fetched ${stories.length} stories -> ${ctx.runDir}/stories.json (session: ${sessionKey}, Gemini AI: ${GEMINI_KEYS.length ? `ON (${GEMINI_KEYS.length} key(s))` : 'OFF'}, Google CSE: ${GOOGLE_API_KEY && GOOGLE_CSE_CX ? 'ON' : 'OFF (using Bing Clean Search)'})`);
  await notifyTelegram(
    `Scripts DONE [${sessionKey}]: ${stories.length} scripts ready. Starting Kaggle IndicF5 audio generation...`
  );
  for (const s of stories) {
    console.log(`  [${s.id}] (${s.imageMode}) ${s.headline}`);
    if (s.searchQuery) console.log(`       QUERY  -> "${s.searchQuery}"`);
    console.log(`       IMAGES ->`, s.images);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
