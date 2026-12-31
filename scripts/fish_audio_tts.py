#!/usr/bin/env python3
"""Fish Audio TTS batch generator for News Yatra.

Synthesizes MP3 audio for every story and short in stories.json via
https://api.fish.audio/v1/tts (model: s3-pro-free), enforces a 10s
rate-limit sleep after each request, retries 429/5xx up to 3 times with
15-30s backoff, and uploads completed/<batch_id>/ to Hugging Face.
"""

import argparse
import hashlib
import json
import os
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_FISH_ENDPOINT = "https://api.fish.audio/v1/tts"
DEFAULT_FISH_MODEL = "s3-pro-free"
DEFAULT_FISH_VOICE_ID = "0db09aea694c4452b1721778e17f90ea"
DEFAULT_SLEEP_SEC = 10.0
RETRY_BACKOFFS_SEC = (15.0, 22.0, 30.0)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def synthesize_fish_audio(
    text: str,
    out_mp3: Path,
    api_key: str,
    voice_id: str = DEFAULT_FISH_VOICE_ID,
    model: str = DEFAULT_FISH_MODEL,
    endpoint: str = DEFAULT_FISH_ENDPOINT,
    sleep_sec: float = DEFAULT_SLEEP_SEC,
    urlopen_fn=None,
    sleep_fn=None,
) -> Path:
    if not api_key:
        raise RuntimeError("FISH_API_KEY is required")
    clean_text = str(text or "").strip()
    if not clean_text:
        raise ValueError("Empty TTS text")

    if urlopen_fn is None:
        urlopen_fn = urllib.request.urlopen
    if sleep_fn is None:
        sleep_fn = time.sleep

    payload = json.dumps({
        "reference_id": voice_id or DEFAULT_FISH_VOICE_ID,
        "format": "mp3",
        "text": clean_text,
    }).encode("utf-8")

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
        "model": model or DEFAULT_FISH_MODEL,
    }

    last_err = None
    audio_bytes = b""
    max_attempts = 1 + len(RETRY_BACKOFFS_SEC)

    for attempt in range(max_attempts):
        req = urllib.request.Request(endpoint, data=payload, headers=headers, method="POST")
        try:
            with urlopen_fn(req, timeout=120) as resp:
                status = getattr(resp, "status", 200)
                if status == 429 or status >= 500:
                    raise urllib.error.HTTPError(endpoint, status, f"HTTP {status}", resp.headers, None)
                audio_bytes = resp.read()
                if not audio_bytes:
                    raise RuntimeError("Fish Audio returned empty audio body")
                break
        except urllib.error.HTTPError as exc:
            last_err = exc
            code = getattr(exc, "code", 0)
            if (code == 429 or code >= 500) and attempt < len(RETRY_BACKOFFS_SEC):
                wait_s = RETRY_BACKOFFS_SEC[attempt]
                print(f"[FishAudio] HTTP {code}; retrying in {wait_s}s (attempt {attempt + 1}/{max_attempts})...", flush=True)
                sleep_fn(wait_s)
                continue
            raise
        except Exception as exc:
            last_err = exc
            if attempt < len(RETRY_BACKOFFS_SEC):
                wait_s = RETRY_BACKOFFS_SEC[attempt]
                print(f"[FishAudio] Request error ({exc}); retrying in {wait_s}s...", flush=True)
                sleep_fn(wait_s)
                continue
            raise RuntimeError(f"Fish Audio synthesis failed after retries: {last_err}") from exc

    out_mp3.parent.mkdir(parents=True, exist_ok=True)
    out_mp3.write_bytes(audio_bytes)
    if sleep_sec > 0:
        sleep_fn(sleep_sec)
    return out_mp3


def run_fish_batch(
    stories_path: str,
    out_dir: str,
    api_key: str = "",
    voice_id: str = "",
    hf_token: str = "",
    hf_repo_id: str = "",
    hf_prefix: str = "",
    sleep_sec: float = DEFAULT_SLEEP_SEC,
    urlopen_fn=None,
    sleep_fn=None,
    hf_api=None,
) -> dict:
    sp = Path(stories_path)
    data = json.loads(sp.read_text(encoding="utf-8"))
    batch_id = str(data.get("batch_id") or "").strip()
    if not batch_id:
        raise RuntimeError("run_fish_batch: stories.json is missing batch_id")
    session = str(data.get("session") or "daily").strip()
    ist_date = str(data.get("istDate") or "").strip()

    key = (api_key or os.getenv("FISH_API_KEY") or "").strip()
    vid = (voice_id or os.getenv("FISH_VOICE_ID") or DEFAULT_FISH_VOICE_ID).strip()

    items = []
    for st in data.get("stories") or []:
        sid = str(st.get("story_id") or st.get("id") or "").strip()
        txt = str(st.get("anchorScript") or st.get("script") or st.get("headline") or "").strip()
        if sid and txt:
            items.append({"story_id": sid, "text": txt, "kind": "story"})
    for sh in data.get("shorts") or []:
        sid = str(sh.get("story_id") or sh.get("id") or "").strip()
        txt = str(sh.get("anchorScript") or sh.get("script") or sh.get("headline") or "").strip()
        if sid and txt:
            items.append({"story_id": sid, "text": txt, "kind": "short"})

    out_path = Path(out_dir)
    out_path.mkdir(parents=True, exist_ok=True)

    if hf_api is None and hf_token:
        from huggingface_hub import HfApi
        hf_api = HfApi(token=hf_token)
        if not hf_repo_id:
            hf_user = hf_api.whoami()["name"]
            hf_repo_id = os.getenv("HF_DATASET_REPO") or f"{hf_user}/news-yatra-voice"

    completed_items = {}
    failed_items = []

    for idx, it in enumerate(items, 1):
        sid = it["story_id"]
        fname = f"{sid}.mp3"
        mp3_path = out_path / fname
        try:
            if mp3_path.is_file() and mp3_path.stat().st_size > 100:
                print(f"[FishAudio] [{idx}/{len(items)}] Reusing existing {fname}", flush=True)
            else:
                print(f"[FishAudio] [{idx}/{len(items)}] Synthesizing {fname}...", flush=True)
                synthesize_fish_audio(
                    it["text"],
                    mp3_path,
                    api_key=key,
                    voice_id=vid,
                    sleep_sec=sleep_sec,
                    urlopen_fn=urlopen_fn,
                    sleep_fn=sleep_fn,
                )
            fhash = sha256_file(mp3_path)
            completed_items[fname] = {
                "story_id": sid,
                "kind": it["kind"],
                "bytes": mp3_path.stat().st_size,
                "sha256": fhash,
            }
            if hf_api and hf_repo_id:
                hf_api.upload_file(
                    path_or_fileobj=str(mp3_path),
                    path_in_repo=f"{hf_prefix}completed/{batch_id}/{fname}",
                    repo_id=hf_repo_id,
                    repo_type="dataset",
                )
        except Exception as exc:
            print(f"[FishAudio] ERROR on {sid}: {exc}", file=sys.stderr, flush=True)
            failed_items.append({"story_id": sid, "error": str(exc)})

    meta = {
        "batch_id": batch_id,
        "istDate": ist_date,
        "session": session,
        "engine": "fish_audio",
        "model": DEFAULT_FISH_MODEL,
        "reference_id": vid,
        "expectedCount": len(items),
        "completedCount": len(completed_items),
        "failedItems": failed_items,
        "items": completed_items,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
    }
    meta_path = out_path / "_batch_meta.json"
    meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")
    if hf_api and hf_repo_id and not failed_items and len(completed_items) == len(items):
        hf_api.upload_file(
            path_or_fileobj=str(meta_path),
            path_in_repo=f"{hf_prefix}completed/{batch_id}/_batch_meta.json",
            repo_id=hf_repo_id,
            repo_type="dataset",
        )
        print(f"[FishAudio] Uploaded {len(completed_items)}/{len(items)} MP3s + _batch_meta.json to {hf_repo_id}/{hf_prefix}completed/{batch_id}/", flush=True)
    return meta


def main():
    parser = argparse.ArgumentParser(description="Fish Audio TTS batch synthesizer")
    parser.add_argument("--stories", default="stories.json")
    parser.add_argument("--out-dir", default="audio")
    parser.add_argument("--sleep-sec", type=float, default=DEFAULT_SLEEP_SEC)
    args = parser.parse_args()

    ref_name = (os.getenv("GITHUB_REF_NAME") or "main").strip()
    hf_prefix = "" if ref_name == "main" else f"test/{ref_name.replace('/', '_')}/"
    meta = run_fish_batch(
        stories_path=args.stories,
        out_dir=args.out_dir,
        api_key=(os.getenv("FISH_API_KEY") or "").strip(),
        voice_id=(os.getenv("FISH_VOICE_ID") or DEFAULT_FISH_VOICE_ID).strip(),
        hf_token=(os.getenv("HF_TOKEN") or "").strip(),
        hf_repo_id=(os.getenv("HF_DATASET_REPO") or "").strip(),
        hf_prefix=hf_prefix,
        sleep_sec=args.sleep_sec,
    )
    if meta["failedItems"] or meta["completedCount"] != meta["expectedCount"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
