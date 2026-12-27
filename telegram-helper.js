const RETRY_WAITS_MS = [1500, 3000, 5000];

/**
 * Send a plain-text Telegram notification without crashing the main pipeline on failure.
 * Retries up to 3 times (1.5s -> 3s -> 5s) on HTTP 429/5xx or transient network errors.
 */
async function notifyTelegram(text) {
  const token = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!token || !chatId || !text) return false;

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: String(text),
          disable_web_page_preview: true
        }),
        signal: AbortSignal.timeout(10000)
      });
      const raw = await res.text();
      let parsed = {};
      try {
        parsed = JSON.parse(raw);
      } catch {}
      if (res.ok && parsed.ok === true) {
        return true;
      }
      console.error(`[Telegram notify error] Attempt ${attempt + 1}/3: HTTP ${res.status} -> ${raw.slice(0, 200)}`);
      if (res.status !== 429 && res.status < 500) {
        return false;
      }
    } catch (err) {
      console.error(`[Telegram notify error] Attempt ${attempt + 1}/3: ${err.message}`);
    }
    if (attempt < 2) {
      await new Promise((r) => setTimeout(r, RETRY_WAITS_MS[attempt]));
    }
  }
  return false;
}

module.exports = { notifyTelegram };
