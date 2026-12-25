const fs = require('fs');
const path = require('path');

const WORK_DIR = __dirname;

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

function updateTicker() {
  const storiesPath = path.join(WORK_DIR, 'stories.json');
  if (!fs.existsSync(storiesPath)) {
    console.warn(`[${formatIST()}] stories.json not found.`);
    return;
  }
  const data = JSON.parse(fs.readFileSync(storiesPath, 'utf8'));
  const headlines = (data.stories || []).map((s) => s.headline).filter(Boolean);
  const tickerText = headlines.length
    ? headlines.join('   ★   ')
    : 'News Yatra झारखंड फटाफट 50 — ताज़ा खबरें';
  const outPath = path.join(WORK_DIR, 'ticker.txt');
  fs.writeFileSync(outPath, `${tickerText}\n`, 'utf8');
  console.log(`[${formatIST()}] Updated ticker.txt (${headlines.length} headlines).`);
}

if (require.main === module) {
  updateTicker();
}

module.exports = { formatIST, updateTicker };
