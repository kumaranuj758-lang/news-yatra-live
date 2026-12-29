# News Yatra Live — Automated Hindi News Pipeline

Automated Hindi news channel (`ai4bharat/IndicF5` voice cloning on Kaggle T4 / Google Colab T4 fallback, human approval via `review.html`, selective 16:9 slot & 9:16 Shorts rendering, and 24x7 IST-scheduled streaming).

---

## End-to-End Flow

1. **Stage 1 — Script Drafting (`.github/workflows/fetch-and-draft.yml`)**:
   - Fetches stories + 12 Pan-India Shorts, selects candidate images, and uploads date-scoped `pending/<istDate>/stories.json` + `batch_meta.json` to Hugging Face (`news-yatra-voice`).
   - Evening runs (`>= 16:00 IST`) automatically target tomorrow's IST date (`target_date`) so tomorrow's batch never overwrites today's approvals or audio.
2. **Stage 2 — Voice Synthesis (`.github/workflows/generate-audio-only.yml`)**:
   - Primary GPU: **Kaggle T4** (`kaggle-xtts/generate_f5.py` + `indicf5_core.py`, `nfe_step=16`).
   - Fallback GPU: **Google Colab T4** (`colab_f5_tts.ipynb`).
     > **Important:** When Kaggle fails or times out, GitHub Actions sends the Colab link on Telegram. **Colab is NOT automatic** — you must open the link and manually click **Runtime -> Run all**.
   - Audio is stored date-scoped under `completed/<istDate>/` on Hugging Face (no shared `completed/latest` overwrite).
   - Once complete, deploys the date-preserved review panel (`batches/<istDate>/review.html` with `keep_files: true`) to GitHub Pages and sends the review link on Telegram.
3. **Stage 3 — Manual Approval (`review.html` + Firestore)**:
   - Nothing is rendered, streamed, or published until you explicitly sign in with Firebase Admin Auth and click Approve for a slot or Short.
   - Rejection always wins (`shortApprovals[id].status === 'rejected'` overrides everything).
4. **Stage 4 — Render & Publish (`.github/workflows/render-and-schedule.yml`)**:
   - Uses `stories.json.istDate` (batch date) for output paths, Firestore docs (`<istDate>_<session>`), and GitHub Release tag (`batch-<istDate>`).
   - Keeps rendered MP4 assets on the release for repeat playback.
5. **Stage 5 — 24x7 IST Streaming (`vps-streamer.js` / `.github/workflows/live-24x7.yml`)**:
   - Matches full **IST date + hour** (never plays future-date or future-hour videos).
   - Between `00:00–04:59 IST`, repeats the previous day's last video.
   - Live ticker (`ticker-updater.js`) reads **only approved headlines** from Firestore.

---

## Required GitHub Secrets

| Secret Name | Purpose |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT` | Firebase Admin SDK JSON (Firestore sync, `live_queue`, `shorts_publish_log`) |
| `HF_TOKEN` | Hugging Face **Write** token for `news-yatra-voice` dataset & `ai4bharat/IndicF5` |
| `KAGGLE_USERNAME` | Kaggle account username (must also attach `HF_TOKEN` in Kaggle Notebook Secrets) |
| `KAGGLE_KEY` | Kaggle API key |
| `GEMINI_API_KEY` / `GEMINI_API_KEYS` | Gemini API key(s) for Hindi script rewriting & SEO |
| `GROQ_API_KEY` | Optional free-tier fallback LLM when Gemini returns 503 |
| `TELEGRAM_BOT_TOKEN` | Telegram bot token for alerts & review links |
| `TELEGRAM_CHAT_ID` | Telegram chat/channel ID |
| `YOUTUBE_TOKEN_JSON` | OAuth token JSON for YouTube Shorts scheduling (max 5/day) |
| `FB_PAGE_ID` | Facebook Page ID for Facebook Reels (max 12/day) |
| `FB_PAGE_ACCESS_TOKEN` | Meta Page access token for Facebook Reels & Instagram Reels |
| `IG_USER_ID` | Instagram Business/Creator User ID for Instagram Reels (max 12/day) |
| `YOUTUBE_STREAM_KEY` | YouTube Live RTMP stream key |
| `FACEBOOK_STREAM_KEY` | Optional Facebook Live RTMP stream key for simulcast |
| `GOOGLE_API_KEY` / `GOOGLE_CSE_CX` | Optional Google Custom Search image fallback |
| `UNSPLASH_ACCESS_KEY` / `PEXELS_API_KEY` | Optional stock image fallbacks |
| `GITHUB_TOKEN` | Provided automatically by GitHub Actions (releases, artifacts, `gh-pages`) |

---

## Required Voice Reference Files (Hugging Face Dataset: `news-yatra-voice/refs/`)

Every `.wav` clip should be clean Hindi speech under 10 seconds with an **exact** matching transcript in `refs/ref_texts.json` (see `refs/ref_texts.example.json` for template):

- `refs/ref_texts.json` — JSON map `{ "<filename>.wav": "<exact Hindi spoken transcript>" }`
- `refs/anchor_normal.wav` — Default neutral news anchor voice
- `refs/anchor_aggressive.wav` — Breaking/urgent tone voice
- `refs/anchor_emotional.wav` — Empathetic/human-interest tone voice
- `refs/my_anchor_voice.wav` — Optional personal anchor voice fallback

---

## Running the 24x7 Streamer on Oracle Always Free VM (Ubuntu 22.04/24.04)

`vps-streamer.js` is built for low-RAM/low-CPU VMs (**1/8 OCPU, 1 GB RAM**):
- Uses `ffmpeg -c copy` only (zero re-encoding, zero live `drawtext`).
- Pulls `live_*.mp4` directly from public GitHub Releases (no Firebase key or `gh` CLI login needed).
- Downloads to `.part`, verifies size + `ffprobe`, atomically renames, and deletes old cached `.mp4` files only after the new file is verified.
- Never run GitHub Actions `live-24x7.yml` at the same time as the Oracle VM streamer.

### Step-by-Step Ubuntu Setup Commands

```bash
# 1. Install Node.js 22, FFmpeg & Devanagari/Latin fonts
sudo apt-get update && sudo apt-get install -y curl ffmpeg fonts-noto-core fonts-dejavu-core
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt-get install -y nodejs

# 2. Copy streamer file into /opt/news-yatra
sudo mkdir -p /opt/news-yatra/vps_cache
sudo curl -fsSL https://raw.githubusercontent.com/kumaranuj758-lang/news-yatra-live/main/vps-streamer.js -o /opt/news-yatra/vps-streamer.js

# 3. Create environment file (stream key only)
sudo tee /etc/news-yatra-streamer.env > /dev/null <<'EOF'
YOUTUBE_STREAM_KEY=YOUR_YOUTUBE_STREAM_KEY
# FACEBOOK_STREAM_KEY=OPTIONAL_FB_STREAM_KEY
GITHUB_REPOSITORY=kumaranuj758-lang/news-yatra-live
EOF
sudo chmod 600 /etc/news-yatra-streamer.env

# 4. Install & enable systemd service (auto-starts on reboot)
sudo curl -fsSL https://raw.githubusercontent.com/kumaranuj758-lang/news-yatra-live/main/deploy/news-yatra-streamer.service -o /etc/systemd/system/news-yatra-streamer.service
sudo systemctl daemon-reload
sudo systemctl enable --now news-yatra-streamer

# 5. Check live logs
sudo journalctl -u news-yatra-streamer -f
```
