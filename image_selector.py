import os
import re
import json
import time
import base64
import logging
import shutil
from urllib.parse import quote_plus
import requests
import cv2
import imagehash
from PIL import Image
from dotenv import load_dotenv

load_dotenv(os.path.join(os.path.dirname(__file__), ".env"))

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
GEMINI_KEYS = list(dict.fromkeys([
    k.strip() for k in (os.getenv("GEMINI_API_KEYS", "") or GEMINI_API_KEY).split(",") if k.strip()
]))
_gemini_key_idx = 0
_gemini_exhausted = False
ENABLE_GEMINI_VISION = os.getenv("ENABLE_GEMINI_VISION", "").strip().lower() in ("1", "true", "yes")
PEXELS_API_KEY = os.getenv("PEXELS_API_KEY", "").strip()
UNSPLASH_ACCESS_KEY = os.getenv("UNSPLASH_ACCESS_KEY", "").strip()
GOOGLE_API_KEY = os.getenv("GOOGLE_API_KEY", "").strip()
GOOGLE_CSE_CX = os.getenv("GOOGLE_CSE_CX", "").strip()

GEMINI_MODEL = "gemini-3.5-flash-lite"
GEMINI_MODELS = ["gemini-3.5-flash-lite", "gemini-3.5-flash", "gemini-flash-latest"]
GROQ_API_KEY = os.getenv("GROQ_API_KEY", "").strip()
_consecutive_503_or_timeout = 0
_gemini_cooldown_until = 0.0
GEMINI_503_COOLDOWN_SEC = 600.0
_groq_models_cache: list[str] = []
_last_groq_call_at = 0.0
HEADERS = {"User-Agent": "NewsYatraLive/1.0 (https://github.com/newsyatra)"}
WEB_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    "Accept-Language": "en-IN,en;q=0.9,hi;q=0.8",
}

BLOCKED_DOMAINS = (
    "shutterstock", "gettyimages", "alamy", "istockphoto", "dreamstime",
    "vecteezy", "123rf", "depositphotos", "adobestock", "stock.adobe",
    "ftcdn", "jagranjosh", "ytimg.com", "pinterest", "freepik",
    "watermark", "clipart", "vector", "logo", "poster", "banner",
    "thumbnail", "meme", "infographic",
)


def setup_logger(log_path: str) -> logging.Logger:
    logger = logging.getLogger("image_selector")
    logger.setLevel(logging.INFO)
    logger.handlers.clear()
    fmt = logging.Formatter("%(asctime)s | %(levelname)s | %(message)s")
    fh = logging.FileHandler(log_path, encoding="utf-8", mode="w")
    fh.setFormatter(fmt)
    sh = logging.StreamHandler()
    sh.setFormatter(fmt)
    logger.addHandler(fh)
    logger.addHandler(sh)
    return logger


def is_clean_url(url: str) -> bool:
    if not url or not url.startswith("http"):
        return False
    low = url.lower()
    return not any(b in low for b in BLOCKED_DOMAINS)


class _SyntheticJsonResponse:
    def __init__(self, status_code: int, body: dict):
        self.status_code = status_code
        self._body = body

    def json(self) -> dict:
        return self._body


def _get_groq_models(logger: logging.Logger) -> list[str]:
    global _groq_models_cache
    if _groq_models_cache:
        return _groq_models_cache
    if not GROQ_API_KEY:
        return []
    try:
        r = requests.get(
            "https://api.groq.com/openai/v1/models",
            headers={"Authorization": f"Bearer {GROQ_API_KEY}"},
            timeout=6,
        )
        if r.status_code == 200:
            raw = [
                str(m.get("id"))
                for m in (r.json().get("data") or [])
                if m and m.get("id") and m.get("active", True) is not False
            ]
            filtered = [
                mid for mid in raw
                if not re.search(r"whisper|tts|playai|guard|safeguard|embed|vision-preview|orpheus", mid, re.I)
            ]
            if filtered:
                _groq_models_cache = filtered
                return _groq_models_cache
    except Exception as exc:
        logger.debug(f"Groq models discovery skipped: {exc}")
    _groq_models_cache = ["llama-3.1-8b-instant"]
    return _groq_models_cache


def _call_groq_fallback(payload: dict, timeout: int, logger: logging.Logger, label: str):
    global _last_groq_call_at
    if not GROQ_API_KEY:
        return None
    parts = ((payload.get("contents") or [{}])[0].get("parts") or [{}])
    prompt = parts[0].get("text", "") if parts else ""
    if not prompt:
        return None
    models = _get_groq_models(logger)
    for model_id in models[:2]:
        elapsed = time.time() - _last_groq_call_at
        if _last_groq_call_at > 0 and elapsed < 1.5:
            time.sleep(1.5 - elapsed)
        _last_groq_call_at = time.time()
        try:
            r = requests.post(
                "https://api.groq.com/openai/v1/chat/completions",
                headers={
                    "Content-Type": "application/json",
                    "Authorization": f"Bearer {GROQ_API_KEY}",
                },
                json={
                    "model": model_id,
                    "messages": [{"role": "user", "content": prompt}],
                    "temperature": 0.3,
                    "response_format": {"type": "json_object"},
                },
                timeout=min(timeout, 8),
            )
            if r.status_code == 200:
                text = (((r.json().get("choices") or [{}])[0].get("message") or {}).get("content") or "")
                if text:
                    return _SyntheticJsonResponse(200, {"candidates": [{"content": {"parts": [{"text": text}]}}]})
            elif r.status_code == 404 and model_id in _groq_models_cache:
                _groq_models_cache.remove(model_id)
        except Exception:
            continue
    return None


def _safe_parse_json(raw: str):
    if not raw:
        return None
    txt = str(raw).strip()
    txt = re.sub(r"^```(?:json)?\s*", "", txt, flags=re.I)
    txt = re.sub(r"\s*```$", "", txt)
    start = txt.find("{")
    end = txt.rfind("}")
    if start >= 0 and end > start:
        txt = txt[start:end + 1]
    txt = re.sub(r"\\u(?![0-9a-fA-F]{4})", r"\\\\u", txt)
    txt = re.sub(r",\s*([}\]])", r"\1", txt)
    try:
        return json.loads(txt, strict=False)
    except Exception:
        return None


def call_gemini_with_retry(url_template: str, payload: dict, timeout: int, logger: logging.Logger, label: str):
    global _gemini_key_idx, _gemini_exhausted, _consecutive_503_or_timeout, _gemini_cooldown_until
    if time.time() < _gemini_cooldown_until:
        return _call_groq_fallback(payload, timeout, logger, label)
    if not GEMINI_KEYS or _gemini_exhausted:
        return _call_groq_fallback(payload, timeout, logger, label)
    max_attempts = min(4, max(2, len(GEMINI_KEYS) + len(GEMINI_MODELS)))
    consecutive_429 = 0
    model_idx = 0
    res = None
    req_timeout = min(timeout, 8)
    for attempt in range(max_attempts):
        idx = _gemini_key_idx
        key = GEMINI_KEYS[idx]
        model_name = GEMINI_MODELS[model_idx % len(GEMINI_MODELS)]
        url = url_template.replace(GEMINI_MODEL, model_name)
        url = url.format(key=key) if "{key}" in url else url
        try:
            res = requests.post(url, json=payload, timeout=req_timeout)
        except requests.RequestException as exc:
            _consecutive_503_or_timeout += 1
            _gemini_key_idx = (idx + 1) % len(GEMINI_KEYS)
            model_idx += 1
            logger.warning(f"{label}: Gemini timeout/error ({model_name}): {exc}")
            if _consecutive_503_or_timeout >= 2:
                _gemini_cooldown_until = time.time() + GEMINI_503_COOLDOWN_SEC
                logger.warning(f"{label}: [Gemini Cooldown] 2 consecutive 503/timeouts; skipping Gemini for 10m.")
                return _call_groq_fallback(payload, req_timeout, logger, label)
            continue
        if res.status_code == 200:
            _consecutive_503_or_timeout = 0
            time.sleep(0.3)
            return res
        if res.status_code == 429:
            consecutive_429 += 1
            _gemini_key_idx = (idx + 1) % len(GEMINI_KEYS)
            logger.warning(f"{label}: Gemini HTTP 429 on key #{idx + 1}/{len(GEMINI_KEYS)} ({model_name}), rotating...")
            if consecutive_429 >= max_attempts:
                _gemini_exhausted = True
                logger.error(f"{label}: All Gemini keys exhausted (circuit breaker).")
                return _call_groq_fallback(payload, req_timeout, logger, label)
            if len(GEMINI_KEYS) == 1 or consecutive_429 >= len(GEMINI_KEYS):
                time.sleep(1.0)
            continue
        if res.status_code == 503:
            _consecutive_503_or_timeout += 1
            if _consecutive_503_or_timeout >= 2:
                _gemini_cooldown_until = time.time() + GEMINI_503_COOLDOWN_SEC
                logger.warning(f"{label}: [Gemini Cooldown] 2 consecutive HTTP 503s; skipping Gemini for 10m.")
                return _call_groq_fallback(payload, req_timeout, logger, label)
        else:
            _consecutive_503_or_timeout = 0
        if res.status_code in (503, 500, 404) and attempt + 1 < max_attempts:
            _gemini_key_idx = (idx + 1) % len(GEMINI_KEYS)
            model_idx += 1
            logger.warning(f"{label}: Gemini HTTP {res.status_code} ({model_name}), failing over to next model/key...")
            time.sleep(0.8)
            continue
        return res
    if res is not None and res.status_code in (503, 429, 500):
        return _call_groq_fallback(payload, req_timeout, logger, label) or res
    return res


# ---------------------------------------------------------------------------
# STEP 1: Deep Script Analysis (who, where, what, story_type, 4 scenes)
# ---------------------------------------------------------------------------
def analyze_script_with_gemini(full_script: str, headline: str, logger: logging.Logger) -> dict:
    fallback = {
        "who": "Local officials and citizens",
        "where": "Bihar-Jharkhand, India",
        "what": headline[:80],
        "story_type": "general_issue",
        "scenes": [
            {
                "scene_index": 1,
                "spoken_part": headline[:90],
                "location_context": "Bihar-Jharkhand, India",
                "entity_queries": [],
                "scene_queries": ["Bihar Jharkhand India news press briefing", "Patna Ranchi Bihar Jharkhand city road"],
            },
            {
                "scene_index": 2,
                "spoken_part": full_script[:90] or headline[:90],
                "location_context": "Bihar-Jharkhand, India",
                "entity_queries": [],
                "scene_queries": ["Indian government office Patna Ranchi Bihar Jharkhand", "India public meeting officials"],
            },
            {
                "scene_index": 3,
                "spoken_part": full_script[90:180] or headline[:90],
                "location_context": "Bihar-Jharkhand, India",
                "entity_queries": [],
                "scene_queries": ["Bihar Jharkhand India citizens street market", "India administrative building"],
            },
            {
                "scene_index": 4,
                "spoken_part": full_script[180:270] or headline[:90],
                "location_context": "Bihar-Jharkhand, India",
                "entity_queries": [],
                "scene_queries": ["Bihar Jharkhand India public gathering", "India highway city skyline"],
            },
        ],
    }
    if not GEMINI_KEYS or _gemini_exhausted:
        logger.warning("Step 1: Gemini keys missing or exhausted; using fallback analysis.")
        return fallback

    prompt = (
        "Analyze this full Hindi TV news anchor script and return ONLY valid JSON with these exact keys:\n"
        '{"who": "...", "where": "City/State, India", "what": "...", '
        '"story_type": "famous_person|ordinary_person|incident|general_issue", '
        '"scenes": [{"scene_index": 1, "spoken_part": "...", "location_context": "City/State, India", "entity_queries": ["..."], "scene_queries": ["...", "..."]}]}\n'
        "CRITICAL RULES:\n"
        "- story_type MUST be one of: famous_person, ordinary_person, incident, general_issue.\n"
        "  * Use famous_person if a named politician, MLA, MP, minister, CM, PM, or celebrity is central.\n"
        "  * Use incident for protests, clashes, police actions, accidents, or sudden events.\n"
        "  * Use ordinary_person for schemes/events about common citizens, workers, or students.\n"
        "  * Use general_issue for weather, policy committees, civic administration, or broad updates.\n"
        "- scenes MUST have exactly 4 sequential visual scenes covering the script from start to end.\n"
        "- location_context MUST include 'India' or the Indian state/city (e.g., 'Patna, Bihar, India' or 'Ranchi, Jharkhand, India').\n"
        "- entity_queries: exact real person/institution names in English if mentioned in that scene.\n"
        "- scene_queries: 2 concrete English image search queries ALWAYS anchored to India/Bihar/Jharkhand (e.g., 'Bihar Jharkhand India school students classroom', 'Patna Ranchi protest police').\n"
        f"Headline: {headline}\n"
        f"Full Hindi Script:\n{full_script}"
    )
    try:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent?key={{key}}"
        res = call_gemini_with_retry(
            url,
            {
                "contents": [{"parts": [{"text": prompt}]}],
                "generationConfig": {"responseMimeType": "application/json"},
            },
            8,
            logger,
            "Step 1 Analysis",
        )
        if res is None:
            return fallback
        if res.status_code != 200:
            logger.warning(f"Step 1 Analysis: LLM HTTP {res.status_code}")
            return fallback
        raw = res.json()["candidates"][0]["content"]["parts"][0]["text"]
        data = _safe_parse_json(raw)
        if not isinstance(data, dict):
            logger.debug("Step 1 Analysis: malformed JSON from LLM, using deterministic fallback")
            return fallback
        st = str(data.get("story_type") or "general_issue").strip()
        if st not in ("famous_person", "ordinary_person", "incident", "general_issue"):
            st = "general_issue"
        raw_scenes = data.get("scenes") or []
        scenes = []
        for idx in range(4):
            item = raw_scenes[idx] if idx < len(raw_scenes) else (raw_scenes[-1] if raw_scenes else fallback["scenes"][idx])
            loc = str(item.get("location_context") or data.get("where") or "Bihar-Jharkhand, India").strip()
            if "india" not in loc.lower() and "jharkhand" not in loc.lower() and "bihar" not in loc.lower():
                loc = f"{loc}, India"
            ents = [str(e).strip() for e in (item.get("entity_queries") or []) if str(e).strip()]
            sc_q = [str(s).strip() for s in (item.get("scene_queries") or []) if str(s).strip()]
            if not sc_q:
                sc_q = [f"{loc} news scene"]
            scenes.append({
                "scene_index": idx + 1,
                "spoken_part": str(item.get("spoken_part") or headline).strip(),
                "location_context": loc,
                "entity_queries": ents[:3],
                "scene_queries": sc_q[:2],
            })
        return {
            "who": str(data.get("who") or fallback["who"]).strip(),
            "where": str(data.get("where") or fallback["where"]).strip(),
            "what": str(data.get("what") or fallback["what"]).strip(),
            "story_type": st,
            "scenes": scenes,
        }
    except Exception as exc:
        logger.warning(f"Step 1 Analysis exception: {exc}")
        return fallback


# ---------------------------------------------------------------------------
# STEP 2 & 3: Multi-Source Collectors
# ---------------------------------------------------------------------------
def search_wikipedia_entity_photo(entity_name: str, logger: logging.Logger = None) -> list[dict]:
    if not entity_name:
        return []
    results = []
    for lang in ("en", "hi"):
        try:
            api = f"https://{lang}.wikipedia.org/w/api.php"
            params = {
                "action": "query",
                "titles": entity_name,
                "prop": "pageimages",
                "piprop": "original",
                "redirects": 1,
                "format": "json",
            }
            res = requests.get(api, params=params, headers=HEADERS, timeout=5)
            if res.status_code != 200:
                continue
            pages = res.json().get("query", {}).get("pages", {}).values()
            for p in pages:
                orig = p.get("original") or {}
                url = orig.get("source", "")
                w = orig.get("width", 0)
                h = orig.get("height", 0)
                if url and is_clean_url(url) and w >= 1280 and w > h:
                    results.append({"url": url, "source": f"wikipedia_{lang}", "query": entity_name})
        except Exception as exc:
            if logger:
                logger.warning(f"Wikipedia ({lang}) error for '{entity_name}': {exc}")
    return results


def search_wikimedia(query: str, limit: int = 8, logger: logging.Logger = None) -> list[dict]:
    results = []
    try:
        api = "https://commons.wikimedia.org/w/api.php"
        params = {
            "action": "query",
            "generator": "search",
            "gsrnamespace": 6,
            "gsrsearch": query,
            "gsrlimit": limit,
            "prop": "imageinfo",
            "iiprop": "url|size|mime",
            "format": "json",
        }
        res = requests.get(api, params=params, headers=HEADERS, timeout=5)
        if res.status_code != 200:
            return results
        pages = res.json().get("query", {}).get("pages", {}).values()
        for p in pages:
            info = (p.get("imageinfo") or [{}])[0]
            url = info.get("url", "")
            mime = info.get("mime", "")
            w = info.get("width", 0)
            h = info.get("height", 0)
            if url and is_clean_url(url) and mime in ("image/jpeg", "image/png", "image/webp") and w >= 1280 and w > h:
                results.append({"url": url, "source": "wikimedia", "query": query})
    except Exception as exc:
        if logger:
            logger.warning(f"Wikimedia error for '{query}': {exc}")
    return results


def search_unsplash(query: str, limit: int = 8, logger: logging.Logger = None) -> list[dict]:
    if not UNSPLASH_ACCESS_KEY:
        return []
    results = []
    try:
        res = requests.get(
            "https://api.unsplash.com/search/photos",
            headers={"Authorization": f"Client-ID {UNSPLASH_ACCESS_KEY}"},
            params={"query": query, "per_page": limit, "orientation": "landscape"},
            timeout=5,
        )
        if res.status_code != 200:
            return results
        for photo in res.json().get("results", []):
            raw_url = photo.get("urls", {}).get("raw")
            url = f"{raw_url}&w=1920&q=85&fm=jpg&fit=max" if raw_url else photo.get("urls", {}).get("full")
            if url:
                results.append({"url": url, "source": "unsplash", "query": query})
    except Exception as exc:
        if logger:
            logger.warning(f"Unsplash error for '{query}': {exc}")
    return results


def search_web_images(query: str, limit: int = 10, logger: logging.Logger = None) -> list[dict]:
    results = []
    try:
        clean_q = f"{query} -shutterstock -gettyimages -alamy -istockphoto -dreamstime -vecteezy -123rf -thumbnail -poster"
        url = (
            f"https://www.bing.com/images/search?q={quote_plus(clean_q)}"
            "&qft=+filterui:imagesize-large+filterui:aspect-wide+filterui:photo-photo&form=IRFLTR"
        )
        res = requests.get(url, headers=WEB_HEADERS, timeout=5)
        if res.status_code != 200:
            return results
        matches = re.findall(r'murl&quot;:&quot;(https?://[^&"]+)&quot;', res.text, flags=re.IGNORECASE)
        seen = set()
        for raw in matches:
            img_url = raw.replace("\\u002f", "/").replace("\\/", "/")
            low = img_url.lower()
            if low in seen or not is_clean_url(img_url):
                continue
            seen.add(low)
            results.append({"url": img_url, "source": "web_search", "query": query})
            if len(results) >= limit:
                break
    except Exception as exc:
        if logger:
            logger.warning(f"Web image search error for '{query}': {exc}")
    return results


# ---------------------------------------------------------------------------
# STEP 5: Fast Code Filtering (width >= 1280, landscape, phash, blur, >15KB)
# ---------------------------------------------------------------------------
def download_and_initial_filter(
    candidates: list[dict],
    temp_dir: str,
    seen_hashes: list,
    stats: dict,
    logger: logging.Logger,
    max_pass: int = 3,
    story_type: str = "general_issue",
) -> list[dict]:
    os.makedirs(temp_dir, exist_ok=True)
    passed = []
    for idx, cand in enumerate(candidates):
        if len(passed) >= max_pass:
            break
        url = cand["url"]
        if not is_clean_url(url):
            stats["removed_http"] += 1
            continue
        try:
            res = requests.get(url, headers=WEB_HEADERS if cand["source"] == "web_search" else HEADERS, timeout=5)
            if res.status_code != 200:
                stats["removed_http"] += 1
                continue
            ctype = res.headers.get("content-type", "").lower()
            if not ctype.startswith("image/"):
                stats["removed_non_image"] += 1
                continue
            if len(res.content) <= 15 * 1024:
                stats["removed_too_small"] += 1
                continue

            ext = "png" if "png" in ctype else "webp" if "webp" in ctype else "jpg"
            fpath = os.path.join(temp_dir, f"cand_{cand['source']}_{idx}_{int(time.time()*1000)}.{ext}")
            with open(fpath, "wb") as f:
                f.write(res.content)

            min_w = 800 if (story_type == "famous_person" or cand["source"] in ("web_search", "wikipedia_en", "wikipedia_hi", "og_image")) else 1280
            with Image.open(fpath) as im:
                w, h = im.size
                if w < min_w or w <= h:
                    stats["removed_low_res"] += 1
                    os.remove(fpath)
                    continue
                phash = imagehash.phash(im.convert("RGB"))
                if any(phash - old <= 6 for old in seen_hashes):
                    stats["removed_duplicate_hash"] += 1
                    os.remove(fpath)
                    continue

            img_cv = cv2.imread(fpath)
            if img_cv is None:
                stats["removed_corrupt"] += 1
                os.remove(fpath)
                continue
            gray = cv2.cvtColor(img_cv, cv2.COLOR_BGR2GRAY)
            blur_var = cv2.Laplacian(gray, cv2.CV_64F).var()
            if blur_var < 50.0:
                stats["removed_blurry"] += 1
                os.remove(fpath)
                continue

            seen_hashes.append(phash)
            passed.append({**cand, "path": fpath, "width": w, "height": h, "blur_var": round(float(blur_var), 2)})
        except Exception:
            stats["removed_http"] += 1
    return passed


# ---------------------------------------------------------------------------
# STEP 6: AI Vision Scoring & Ranking
# ---------------------------------------------------------------------------
def score_image_with_vision(image_path: str, scene_context: str, location_context: str, logger: logging.Logger) -> dict:
    fallback = {
        "relevance_score": 0,
        "matches_india_context": False,
        "has_watermark": True,
        "has_logo_or_text_overlay": True,
        "has_wrong_person_or_scene": True,
    }
    if not ENABLE_GEMINI_VISION or not GEMINI_KEYS or _gemini_exhausted:
        return {**fallback, "relevance_score": 8, "matches_india_context": True, "has_watermark": False, "has_logo_or_text_overlay": False, "has_wrong_person_or_scene": False, "rate_limited": False}

    try:
        with open(image_path, "rb") as f:
            b64 = base64.b64encode(f.read()).decode("utf-8")
        mime = "image/png" if image_path.endswith(".png") else "image/webp" if image_path.endswith(".webp") else "image/jpeg"
        prompt = (
            "Score this candidate photo for an Indian/Bihar-Jharkhand Hindi TV news scene.\n"
            f"Scene Context: {scene_context}\n"
            f"Location Context: {location_context}\n"
            "Return ONLY valid JSON:\n"
            '{"relevance_score": <0-10 int>, "matches_india_context": <bool>, "has_watermark": <bool>, "has_logo_or_text_overlay": <bool>, "has_wrong_person_or_scene": <bool>}\n'
            "Rules:\n"
            "- matches_india_context: true only if genuinely Indian/South Asian or neutral weather/nature. False for Western classrooms/police/buildings.\n"
            "- Natural real-world signage is allowed (has_logo_or_text_overlay: false); edited headlines/thumbnails/watermarks are forbidden."
        )
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{GEMINI_MODEL}:generateContent?key={{key}}"
        res = call_gemini_with_retry(
            url,
            {
                "contents": [{"parts": [{"text": prompt}, {"inline_data": {"mime_type": mime, "data": b64}}]}],
                "generationConfig": {"responseMimeType": "application/json"},
            },
            18,
            logger,
            "Step 6 Vision",
        )
        if res is None or res.status_code != 200:
            code = res.status_code if res is not None else "NO_RESP"
            if code == 429:
                return {"relevance_score": 6, "matches_india_context": True, "has_watermark": False, "has_logo_or_text_overlay": False, "has_wrong_person_or_scene": False, "rate_limited": True}
            return fallback
        data = json.loads(res.json()["candidates"][0]["content"]["parts"][0]["text"])
        return {
            "relevance_score": int(data.get("relevance_score", 0)),
            "matches_india_context": bool(data.get("matches_india_context", False)),
            "has_watermark": bool(data.get("has_watermark", False)),
            "has_logo_or_text_overlay": bool(data.get("has_logo_or_text_overlay", False)),
            "has_wrong_person_or_scene": bool(data.get("has_wrong_person_or_scene", False)),
        }
    except Exception:
        return fallback


def resize_16_9(image_path: str, out_path: str):
    with Image.open(image_path) as im:
        im = im.convert("RGB")
        w, h = im.size
        target_ratio = 16 / 9
        cur_ratio = w / h
        if cur_ratio > target_ratio:
            new_w = int(h * target_ratio)
            left = (w - new_w) // 2
            im = im.crop((left, 0, left + new_w, h))
        elif cur_ratio < target_ratio:
            new_h = int(w / target_ratio)
            top = (h - new_h) // 2
            im = im.crop((0, top, w, top + new_h))
        im = im.resize((1920, 1080), Image.Resampling.LANCZOS)
        im.save(out_path, "JPEG", quality=92)


def load_bulletin_hashes(hashes_file: str) -> list:
    if not hashes_file or not os.path.exists(hashes_file):
        return []
    try:
        with open(hashes_file, "r", encoding="utf-8") as f:
            return [imagehash.hex_to_hash(h) for h in json.load(f) if isinstance(h, str)]
    except Exception:
        return []


def save_bulletin_hashes(hashes_file: str, seen_hashes: list):
    if not hashes_file:
        return
    try:
        with open(hashes_file, "w", encoding="utf-8") as f:
            json.dump([str(h) for h in seen_hashes], f)
    except Exception:
        pass


def gather_candidates_for_scene(scene: dict, story_type: str, og_image: str, logger: logging.Logger) -> list[dict]:
    """Step 2-4: Collect raw candidates per scene in story_type priority order."""
    cands = []
    if og_image.startswith("http"):
        cands.append({"url": og_image, "source": "og_image", "query": "og:image"})

    if story_type == "famous_person":
        for ent in scene["entity_queries"][:2]:
            cands.extend(search_wikipedia_entity_photo(ent, logger))
        for q in (scene["entity_queries"] + scene["scene_queries"])[:2]:
            if len(cands) >= 6:
                break
            cands.extend(search_wikimedia(q, 4, logger))
        for q in ([f"{e} {scene['location_context']}" for e in scene["entity_queries"]] + scene["scene_queries"])[:1]:
            if len(cands) >= 6:
                break
            cands.extend(search_web_images(q, 5, logger))
        if len(cands) < 4:
            for q in scene["scene_queries"][:1]:
                cands.extend(search_unsplash(q, 4, logger))
    else:
        for q in scene["scene_queries"][:1]:
            cands.extend(search_web_images(q, 5, logger))
        if len(cands) < 4:
            for q in (scene["entity_queries"] + scene["scene_queries"][:1])[:1]:
                cands.extend(search_wikimedia(q, 3, logger))
        if len(cands) < 4:
            for q in scene["scene_queries"][:1]:
                cands.extend(search_unsplash(q, 4, logger))

    # Deduplicate by URL preserving priority order (~4 per scene => ~12-16 total per story)
    seen_urls = set()
    unique = []
    for c in cands:
        u = c.get("url", "")
        if u and u not in seen_urls and is_clean_url(u):
            seen_urls.add(u)
            unique.append(c)
    return unique[:4]


def process_story_for_review(story: dict, output_dir: str, hashes_file: str, logger: logging.Logger) -> dict:
    story_id = story.get("id", 1)
    headline = story.get("headline", "")
    full_script = story.get("anchorScript") or " ".join(story.get("bullets") or []) or headline
    og_image = (story.get("ogImage") or "").strip()

    temp_dir = os.path.join(output_dir, "_tmp_candidates")
    cand_dir = os.path.join(output_dir, "review_candidates")
    os.makedirs(cand_dir, exist_ok=True)

    logger.info(f"=== REVIEW PIPELINE STORY {story_id}: {headline} ===")
    analysis = analyze_script_with_gemini(full_script, headline, logger)
    story_type = analysis["story_type"]
    logger.info(f"Analysis: story_type={story_type}, who={analysis['who']}, where={analysis['where']}")

    stats = {
        "fetched_total": 0, "removed_http": 0, "removed_non_image": 0,
        "removed_too_small": 0, "removed_low_res": 0, "removed_duplicate_hash": 0,
        "removed_corrupt": 0, "removed_blurry": 0, "removed_vision": 0,
    }
    seen_hashes = load_bulletin_hashes(hashes_file)
    scenes_out = []

    for scene in analysis["scenes"]:
        s_idx = scene["scene_index"]
        raw_cands = gather_candidates_for_scene(scene, story_type, og_image if s_idx == 1 else "", logger)
        stats["fetched_total"] += len(raw_cands)
        filtered = download_and_initial_filter(raw_cands, temp_dir, seen_hashes, stats, logger, max_pass=3, story_type=story_type)

        ranked = []
        if ENABLE_GEMINI_VISION and GEMINI_KEYS and not _gemini_exhausted:
            for opt_idx, cand in enumerate(filtered):
                if len(ranked) >= 3:
                    break
                v = score_image_with_vision(cand["path"], f"{headline} | {scene['spoken_part']}", scene["location_context"], logger)
                if v["has_watermark"] or v["has_logo_or_text_overlay"] or v["has_wrong_person_or_scene"] or not v["matches_india_context"]:
                    stats["removed_vision"] += 1
                    continue
                out_name = f"s{story_id}_sc{s_idx}_opt{len(ranked) + 1}.jpg"
                out_path = os.path.join(cand_dir, out_name)
                resize_16_9(cand["path"], out_path)
                ranked.append({
                    "file": f"images/review_candidates/{out_name}",
                    "source": f"{cand['source']}_unverified_429" if v.get("rate_limited") else cand["source"],
                    "query": cand["query"],
                    "score": v["relevance_score"],
                    "india_context": v["matches_india_context"],
                })
        else:
            # Fast local mode (ENABLE_GEMINI_VISION=false): pick highest-resolution valid filtered images
            by_res = sorted(
                filtered,
                key=lambda c: (c.get("width", 0) * c.get("height", 0), c.get("blur_var", 0.0)),
                reverse=True,
            )
            for cand in by_res[:3]:
                out_name = f"s{story_id}_sc{s_idx}_opt{len(ranked) + 1}.jpg"
                out_path = os.path.join(cand_dir, out_name)
                resize_16_9(cand["path"], out_path)
                ranked.append({
                    "file": f"images/review_candidates/{out_name}",
                    "source": cand["source"],
                    "query": cand["query"],
                    "score": 8,
                    "india_context": True,
                })

        # Ensure at least 2-3 options using Step 5 clean candidates + India-anchored Unsplash fill
        if len(ranked) < 2 and filtered:
            existing_files = {r["file"] for r in ranked}
            for cand in filtered:
                if len(ranked) >= 3:
                    break
                out_name = f"s{story_id}_sc{s_idx}_opt{len(ranked) + 1}.jpg"
                rel_file = f"images/review_candidates/{out_name}"
                if rel_file in existing_files:
                    continue
                resize_16_9(cand["path"], os.path.join(cand_dir, out_name))
                ranked.append({
                    "file": rel_file,
                    "source": f"{cand['source']}_fallback",
                    "query": cand["query"],
                    "score": 5,
                    "india_context": True,
                })

        if len(ranked) < 2:
            fill_queries = [f"{scene['location_context']} news", "India government building", "Bihar Jharkhand India city street"]
            fill_cands = []
            for fq in fill_queries:
                fill_cands.extend(search_unsplash(fq, 4, logger))
                if len(fill_cands) >= 6:
                    break
            fill_filtered = download_and_initial_filter(fill_cands, temp_dir, seen_hashes, stats, logger, max_pass=4, story_type="general_issue")
            for cand in fill_filtered:
                if len(ranked) >= 3:
                    break
                out_name = f"s{story_id}_sc{s_idx}_opt{len(ranked) + 1}.jpg"
                resize_16_9(cand["path"], os.path.join(cand_dir, out_name))
                ranked.append({
                    "file": f"images/review_candidates/{out_name}",
                    "source": "unsplash_scene_fill",
                    "query": cand["query"],
                    "score": 6,
                    "india_context": True,
                })

        ranked.sort(key=lambda x: x["score"], reverse=True)
        scenes_out.append({
            "scene_index": s_idx,
            "spoken_part": scene["spoken_part"],
            "location_context": scene["location_context"],
            "options": ranked[:3],
            "selected_index": 0,
            "approved": False,
        })

    save_bulletin_hashes(hashes_file, seen_hashes)
    shutil.rmtree(temp_dir, ignore_errors=True)
    logger.info(f"Story {story_id} stats: {stats}")
    return {
        "id": story_id,
        "slotKey": story.get("slotKey", "slot01"),
        "slotLabel": story.get("slotLabel", ""),
        "slotThemeColor": story.get("slotThemeColor", "#1d4ed8"),
        "headline": headline,
        "sourceUrl": story.get("sourceUrl") or story.get("canonical_url") or story.get("url") or story.get("source_url") or "",
        "sourceName": story.get("sourceName") or "",
        "sourceFacts": story.get("sourceFacts") or story.get("description") or "",
        "canonical_url": story.get("canonical_url") or "",
        "story_id": story.get("story_id") or "",
        "category": story.get("category", ""),
        "audioFile": story.get("audioFile", ""),
        "audioDuration": story.get("duration", 0),
        "script": full_script,
        "who": analysis["who"],
        "where": analysis["where"],
        "what": analysis["what"],
        "story_type": story_type,
        "scenes": scenes_out,
    }


def build_review_bundle(stories_json_path: str, work_dir: str, rerun_flagged: bool = False):
    log_path = os.path.join(work_dir, "image_selector_review.log")
    logger = setup_logger(log_path)
    images_dir = os.path.join(work_dir, "images")
    os.makedirs(images_dir, exist_ok=True)
    hashes_file = os.path.join(images_dir, "_bulletin_hashes.json")
    cand_dir = os.path.join(images_dir, "review_candidates")

    with open(stories_json_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    review_json_path = os.path.join(work_dir, "review_data.json")
    flagged_path = os.path.join(work_dir, "flagged_stories.json")
    flagged_ids = set()
    if rerun_flagged and os.path.exists(flagged_path):
        with open(flagged_path, "r", encoding="utf-8") as ff:
            flagged_ids = {s.get("id") for s in json.load(ff).get("stories", []) if s.get("id")}

    if rerun_flagged and flagged_ids and os.path.exists(review_json_path):
        with open(review_json_path, "r", encoding="utf-8") as rf:
            existing_rev = json.load(rf)
        existing_map = {s.get("id"): s for s in existing_rev.get("stories", [])}
        review_stories = []
        for story in data.get("stories", []):
            sid = story.get("id")
            if sid in flagged_ids or sid not in existing_map:
                review_stories.append(process_story_for_review(story, images_dir, hashes_file, logger))
            else:
                review_stories.append(existing_map[sid])
        logger.info(f"Re-ran only {len(flagged_ids)} flagged stories; kept remaining approved stories intact.")
    else:
        if os.path.exists(hashes_file):
            os.remove(hashes_file)
        shutil.rmtree(cand_dir, ignore_errors=True)
        review_stories = []
        for story in data.get("stories", []):
            review_stories.append(process_story_for_review(story, images_dir, hashes_file, logger))

    review_data = {
        "generated_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "title": data.get("title", "News Yatra"),
        "ytTitle": data.get("ytTitle", ""),
        "ytDescription": data.get("ytDescription", ""),
        "ytTags": data.get("ytTags", ""),
        "slotsManifest": data.get("slotsManifest", []),
        "stories": review_stories,
    }
    with open(review_json_path, "w", encoding="utf-8") as f:
        json.dump(review_data, f, ensure_ascii=False, indent=2)
    logger.info(f"Saved review_data.json -> {review_json_path}")

    # Inject inline data into review.html if present so file:// works seamlessly
    review_html_path = os.path.join(work_dir, "review.html")
    if os.path.exists(review_html_path):
        with open(review_html_path, "r", encoding="utf-8") as f:
            html = f.read()
        marker_re = re.compile(r'(<script id="inline-review-data">)[\s\S]*?(</script>)')
        payload = f"window.__REVIEW_DATA__ = {json.dumps(review_data, ensure_ascii=False)};"
        if marker_re.search(html):
            html = marker_re.sub(rf"\1\n{payload}\n\2", html, count=1)
            with open(review_html_path, "w", encoding="utf-8") as f:
                f.write(html)
            logger.info(f"Updated inline data in {review_html_path}")


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument("--review-all", action="store_true")
    parser.add_argument("--rerun-flagged", action="store_true")
    parser.add_argument("--headline", default="")
    parser.add_argument("--summary", default="")
    parser.add_argument("--og-image", default="")
    parser.add_argument("--story-id", type=int, default=1)
    parser.add_argument("--out-dir", default="")
    parser.add_argument("--hashes-file", default="")
    args = parser.parse_args()

    work_dir = os.path.dirname(__file__)
    if args.review_all or args.rerun_flagged:
        build_review_bundle(os.path.join(work_dir, "stories.json"), work_dir, rerun_flagged=args.rerun_flagged)
    elif args.headline:
        out_dir = args.out_dir or os.path.join(work_dir, "images")
        log_file = os.path.join(work_dir, "image_selector_test.log")
        logger = setup_logger(log_file)
        story_obj = {"id": args.story_id, "headline": args.headline, "anchorScript": args.summary, "ogImage": args.og_image}
        res = process_story_for_review(story_obj, out_dir, args.hashes_file or os.path.join(out_dir, "_bulletin_hashes.json"), logger)
        paths = [os.path.join(work_dir, sc["options"][0]["file"]) for sc in res["scenes"] if sc.get("options")]
        print("SELECTED_JSON:" + json.dumps(paths, ensure_ascii=False))
        print("META_JSON:" + json.dumps(res, ensure_ascii=False))
