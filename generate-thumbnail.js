const fs = require('fs');
const path = require('path');

const HINDI_MONTHS = [
  'जनवरी', 'फ़रवरी', 'मार्च', 'अप्रैल', 'मई', 'जून',
  'जुलाई', 'अगस्त', 'सितंबर', 'अक्टूबर', 'नवंबर', 'दिसंबर'
];

function formatHindiDate(istDateStr = '') {
  const m = String(istDateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    const now = new Date();
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(now).split('-');
    const mon = HINDI_MONTHS[Math.max(0, Math.min(11, Number(parts[1]) - 1))];
    return `${Number(parts[2])} ${mon}`;
  }
  const mon = HINDI_MONTHS[Math.max(0, Math.min(11, Number(m[2]) - 1))];
  return `${Number(m[3])} ${mon}`;
}

function shortenCaption(headline = '', maxWords = 4) {
  const clean = String(headline || '')
    .replace(/[।|!?'"“”]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = clean.split(' ').filter(Boolean);
  if (!words.length) return 'आज की बड़ी खबर';
  return words.slice(0, maxWords).join(' ');
}

function scoreStoryImpact(story = {}) {
  let score = 0;
  const text = `${story.headline || ''} ${story.category || ''} ${story.location || ''}`;
  if (/बड़ी|बड़ा|अलर्ट|फैसला|ऐलान|जारी|लागू|रिजल्ट|भर्ती|कोहरा|मौसम|सोना|चांदी|पेट्रोल|मोदी|नीतीश|हेमंत|कैबिनेट|एक्शन/i.test(text)) {
    score += 10;
  }
  if (story.ogImage || (Array.isArray(story.images) && story.images.length)) score += 5;
  if (story.emotion === 'aggressive') score += 3;
  return score;
}

function pickTopStoriesForThumbnail(stories = [], limit = 4) {
  const arr = Array.isArray(stories) ? [...stories] : [];
  arr.sort((a, b) => scoreStoryImpact(b) - scoreStoryImpact(a));
  return arr.slice(0, limit);
}

function buildSessionBullets(stories = [], slotMeta = {}) {
  const text = stories.map((s) => `${s.headline || ''} ${s.category || ''}`).join(' ');
  const bullets = [];
  if (/बिहार|झारखंड|पटना|रांची|धनबाद|गया|मुजफ्फरपुर|बोकारो/i.test(text)) {
    bullets.push('बिहार-झारखंड की हर बड़ी हलचल');
  } else {
    bullets.push('देश-प्रदेश की ताज़ा और बड़ी खबरें');
  }
  if (/मौसम|कोहरा|ठंड|बारिश|तापमान|अलर्ट/i.test(text)) {
    bullets.push('मौसम और कोहरे का बड़ा अलर्ट');
  } else if (/नौकरी|भर्ती|रिजल्ट|परीक्षा|BPSC|JSSC|योजना/i.test(text)) {
    bullets.push('सरकारी नौकरी, रिज़ल्ट व योजना अपडेट');
  } else if (/सोना|चांदी|पेट्रोल|डीजल|मंडी|भाव/i.test(text)) {
    bullets.push('सोना-चांदी, पेट्रोल-डीज़ल के ताज़ा भाव');
  } else {
    bullets.push('प्रशासन और जनता से जुड़े बड़े फैसले');
  }
  if (/सरकार|फैसला|नियम|कैबिनेट|घोषणा|योजना/i.test(text)) {
    bullets.push('सरकारी फैसले और बड़ी घोषणाएं');
  } else if (/वायरल|टेक|क्रिकेट|बॉलीवुड|भोजपुरी/i.test(text)) {
    bullets.push('ट्रेंडिंग, टेक और मनोरंजन अपडेट');
  } else {
    bullets.push(slotMeta.windowLabel ? `${slotMeta.windowLabel} का पूरा बुलेटिन` : 'फटाफट अंदाज़ में पूरा विश्लेषण');
  }
  return bullets.slice(0, 3);
}

function resolveStoryImageUri(story = {}, workDir = process.cwd()) {
  const candidates = [];
  if (Array.isArray(story.images) && story.images.length) candidates.push(story.images[0]);
  if (story.image) candidates.push(story.image);
  if (story.ogImage) candidates.push(story.ogImage);

  for (const c of candidates) {
    const raw = String(c || '').trim();
    if (!raw) continue;
    if (raw.startsWith('data:image/')) return raw;
    if (/^https?:\/\//i.test(raw)) return raw;
    const localPath = path.isAbsolute(raw) ? raw : path.resolve(workDir, raw);
    if (fs.existsSync(localPath) && fs.statSync(localPath).size > 500) {
      const ext = path.extname(localPath).toLowerCase().replace('.', '') || 'jpeg';
      const mime = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg');
      return `data:${mime};base64,${fs.readFileSync(localPath).toString('base64')}`;
    }
  }
  const fallbackImg = path.join(workDir, 'images', 'default-news.jpg');
  if (fs.existsSync(fallbackImg)) {
    return `data:image/jpeg;base64,${fs.readFileSync(fallbackImg).toString('base64')}`;
  }
  return '';
}

function buildFontFaceCss() {
  const fontCandidates = [
    '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Bold.ttf',
    '/usr/share/fonts/truetype/noto/NotoSansDevanagari-Regular.ttf',
    'C:\\Windows\\Fonts\\NirmalaB.ttf',
    'C:\\Windows\\Fonts\\Nirmala.ttf'
  ];
  const rules = [];
  for (const fp of fontCandidates) {
    if (fs.existsSync(fp)) {
      const weight = /Bold|B\.ttf/i.test(fp) ? '700' : '400';
      const url = 'file:///' + fp.replace(/\\/g, '/');
      rules.push(`@font-face { font-family: 'NYDevanagari'; src: url('${url}') format('truetype'); font-weight: ${weight}; font-style: normal; }`);
    }
  }
  return rules.join('\n');
}

function escapeHtml(s = '') {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function buildThumbnailHtml(opts = {}) {
  const dateLabel = opts.dateLabel || formatHindiDate(opts.istDate);
  const sessionTitle = opts.sessionTitle || 'दिन भर की बड़ी खबरें';
  const count = Number(opts.storyCount || 50);
  const mainHeadline = opts.mainHeadline || `दिन भर की ${count} बड़ी खबरें!`;
  const bullets = Array.isArray(opts.bullets) && opts.bullets.length ? opts.bullets : [
    'बिहार-झारखंड की हर बड़ी हलचल',
    'मौसम और कोहरे का बड़ा अलर्ट',
    'सरकारी फैसले और बड़ी घोषणाएं'
  ];
  const boxes = Array.isArray(opts.boxes) ? opts.boxes.slice(0, 4) : [];
  while (boxes.length < 4) {
    boxes.push({ imageUri: '', caption: 'दिन की बड़ी हलचल' });
  }
  const fontFaceCss = buildFontFaceCss();

  const boxHtml = boxes.map((b, idx) => {
    const imgStyle = b.imageUri
      ? `background-image: url('${b.imageUri}'); background-size: cover; background-position: center;`
      : `background: linear-gradient(135deg, #1e293b 0%, #0f172a 100%);`;
    return `
      <div class="grid-box">
        <div class="grid-img" style="${imgStyle}"></div>
        <div class="grid-num">${idx + 1}</div>
        <div class="grid-cap">${escapeHtml(b.caption || 'बड़ी खबर')}</div>
      </div>
    `;
  }).join('');

  return `<!DOCTYPE html>
<html lang="hi">
<head>
<meta charset="UTF-8" />
<style>
  ${fontFaceCss}
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    width: 1280px;
    height: 720px;
    overflow: hidden;
    font-family: 'NYDevanagari', 'Noto Sans Devanagari', 'Nirmala UI', 'Mangal', sans-serif;
    background: radial-gradient(circle at 20% 25%, #16306e 0%, #081433 55%, #04091a 100%);
    color: #ffffff;
    position: relative;
  }
  .frame {
    width: 1280px;
    height: 720px;
    border: 6px solid #facc15;
    box-shadow: inset 0 0 36px rgba(250, 204, 21, 0.35);
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    position: relative;
  }
  .main-row {
    flex: 1;
    display: flex;
    flex-direction: row;
    align-items: stretch;
    padding: 22px 26px 14px 28px;
    gap: 24px;
  }
  .left-col {
    flex: 1.12;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    padding-right: 6px;
  }
  .brand-row {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: nowrap;
  }
  .brand-pill {
    background: linear-gradient(90deg, #facc15, #f59e0b);
    color: #06122e;
    font-weight: 800;
    font-size: 20px;
    padding: 7px 16px;
    border-radius: 8px;
    letter-spacing: 0.4px;
    box-shadow: 0 4px 14px rgba(250, 204, 21, 0.35);
  }
  .live-pill {
    background: linear-gradient(90deg, #dc2626, #991b1b);
    color: #fff;
    font-weight: 800;
    font-size: 18px;
    padding: 7px 14px;
    border-radius: 8px;
    border: 2px solid #fca5a5;
  }
  .date-pill {
    display: inline-block;
    align-self: flex-start;
    background: rgba(15, 23, 42, 0.85);
    border: 2px solid #facc15;
    color: #fde047;
    font-size: 22px;
    font-weight: 700;
    padding: 7px 18px;
    border-radius: 999px;
    margin-top: 8px;
  }
  .headline-3d {
    font-size: 62px;
    line-height: 1.12;
    font-weight: 900;
    color: #ffffff;
    text-shadow: 0 4px 0 #b91c1c, 0 8px 18px rgba(0, 0, 0, 0.85);
    margin: 6px 0;
  }
  .headline-3d span.gold {
    color: #facc15;
  }
  .sub-banner {
    background: linear-gradient(90deg, #b91c1c 0%, #7f1d1d 100%);
    border-left: 7px solid #facc15;
    padding: 10px 16px;
    font-size: 25px;
    font-weight: 700;
    color: #fff;
    border-radius: 0 10px 10px 0;
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.45);
  }
  .bullets {
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 6px;
  }
  .bullet-item {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 23px;
    font-weight: 700;
    color: #f8fafc;
    background: rgba(15, 23, 42, 0.68);
    border: 1px solid rgba(250, 204, 21, 0.35);
    border-radius: 8px;
    padding: 6px 12px;
  }
  .right-col {
    width: 540px;
    height: 540px;
    align-self: center;
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    grid-template-rows: repeat(2, 1fr);
    gap: 14px;
  }
  .grid-box {
    position: relative;
    border: 3px solid #facc15;
    border-radius: 14px;
    overflow: hidden;
    box-shadow: 0 8px 20px rgba(0, 0, 0, 0.65), 0 0 12px rgba(250, 204, 21, 0.3);
    background: #0f172a;
  }
  .grid-img {
    width: 100%;
    height: 100%;
  }
  .grid-num {
    position: absolute;
    top: 8px;
    left: 8px;
    background: #dc2626;
    color: #fff;
    font-weight: 800;
    font-size: 16px;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    border: 2px solid #facc15;
  }
  .grid-cap {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 0;
    padding: 18px 10px 8px 10px;
    background: linear-gradient(180deg, rgba(15, 23, 42, 0) 0%, rgba(127, 29, 29, 0.92) 48%, rgba(6, 18, 46, 0.98) 100%);
    color: #fde047;
    font-size: 20px;
    font-weight: 800;
    text-align: center;
    line-height: 1.2;
    text-shadow: 0 2px 4px #000;
  }
  .bottom-ticker {
    height: 54px;
    background: linear-gradient(90deg, #991b1b 0%, #dc2626 50%, #991b1b 100%);
    border-top: 4px solid #facc15;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0 20px;
    font-size: 21px;
    font-weight: 800;
    color: #ffffff;
    white-space: nowrap;
    overflow: hidden;
  }
  .bottom-ticker span.tag {
    background: #facc15;
    color: #06122e;
    padding: 3px 10px;
    border-radius: 6px;
    margin-right: 12px;
    font-weight: 900;
  }
</style>
</head>
<body>
  <div class="frame">
    <div class="main-row">
      <div class="left-col">
        <div class="brand-row">
          <div class="brand-pill">NEWS YATRA | न्यूज़ यात्रा</div>
          <div class="live-pill">LIVE • सुपरफास्ट बुलेटिन</div>
        </div>
        <div class="date-pill">${escapeHtml(dateLabel)} | ${escapeHtml(sessionTitle)}</div>
        <div class="headline-3d">${escapeHtml(mainHeadline)}</div>
        <div class="sub-banner">एक क्लिक में जानिए आज की हर बड़ी हलचल!</div>
        <div class="bullets">
          ${bullets.map((b) => `<div class="bullet-item"><span>🔥</span><span>${escapeHtml(b)}</span></div>`).join('')}
        </div>
      </div>
      <div class="right-col">
        ${boxHtml}
      </div>
    </div>
    <div class="bottom-ticker">
      <span class="tag">BREAKING NEWS</span>
      <span>आज की ${count} बड़ी खबरें: बिहार-झारखंड समेत देश-दुनिया की हर बड़ी खबर फटाफट अंदाज़ में!</span>
    </div>
  </div>
</body>
</html>`;
}

async function renderThumbnailJpg(html, outJpgPath) {
  const { chromium } = require('playwright');
  fs.mkdirSync(path.dirname(path.resolve(outJpgPath)), { recursive: true });
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    await page.setContent(html, { waitUntil: 'load', timeout: 15000 });
    await page.evaluate(() => (document.fonts ? document.fonts.ready : Promise.resolve()));
    for (const q of [90, 82, 72]) {
      await page.screenshot({ path: outJpgPath, type: 'jpeg', quality: q });
      if (fs.statSync(outJpgPath).size <= 1950 * 1024) break;
    }
    return outJpgPath;
  } finally {
    await browser.close();
  }
}

async function generateThumbnailsForBatch(storiesPath, outDir, workDir = process.cwd()) {
  const data = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
  const istDate = data.istDate || '';
  const allStories = Array.isArray(data.stories) ? data.stories : [];
  const manifest = Array.isArray(data.slotsManifest) && data.slotsManifest.length
    ? data.slotsManifest
    : [{ slotKey: data.session || 'daily', title: data.title || 'दिन भर की बड़ी खबरें', storyCount: allStories.length }];

  const generated = [];
  for (const m of manifest) {
    const slotKey = m.slotKey || 'slot01';
    const slotStories = allStories.filter((s) => (s.slotKey || slotKey) === slotKey);
    const activeStories = slotStories.length ? slotStories : allStories;
    const top4 = pickTopStoriesForThumbnail(activeStories, 4);
    const boxes = top4.map((st) => ({
      imageUri: resolveStoryImageUri(st, workDir),
      caption: shortenCaption(st.headline, 4)
    }));
    const count = activeStories.length || Number(m.storyCount || 50);
    const html = buildThumbnailHtml({
      istDate,
      dateLabel: formatHindiDate(istDate),
      sessionTitle: m.title || data.title || 'दिन भर की बड़ी खबरें',
      storyCount: count,
      mainHeadline: `दिन भर की ${count} बड़ी खबरें!`,
      bullets: buildSessionBullets(activeStories, m),
      boxes
    });
    const outFile = path.join(outDir, `thumb_${slotKey}.jpg`);
    await renderThumbnailJpg(html, outFile);
    m.thumbnailFile = `thumbnails/thumb_${slotKey}.jpg`;
    generated.push({ slotKey, path: outFile, bytes: fs.statSync(outFile).size });
    console.log(`[Thumbnail] Generated ${outFile} (${fs.statSync(outFile).size} bytes)`);
  }

  fs.writeFileSync(storiesPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  return generated;
}

if (require.main === module) {
  const storiesArg = process.argv.find((a) => a.startsWith('--stories='));
  const outArg = process.argv.find((a) => a.startsWith('--out-dir='));
  const storiesPath = storiesArg ? storiesArg.split('=')[1] : path.join(process.cwd(), 'stories.json');
  const outDir = outArg ? outArg.split('=')[1] : path.join(process.cwd(), 'thumbnails');
  generateThumbnailsForBatch(storiesPath, outDir, process.cwd())
    .then((res) => console.log(`[Thumbnail] Done: ${res.length} thumbnail(s).`))
    .catch((err) => {
      console.error('[Thumbnail Error]', err);
      process.exit(1);
    });
}

module.exports = {
  formatHindiDate,
  shortenCaption,
  pickTopStoriesForThumbnail,
  buildSessionBullets,
  buildThumbnailHtml,
  renderThumbnailJpg,
  generateThumbnailsForBatch
};
