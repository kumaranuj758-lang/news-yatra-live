import base64
import gc
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

EMBEDDED_STORIES_B64 = ""
EMBEDDED_HF_TOKEN = ""
EMBEDDED_BATCH_ID = ""

EMOTION_MAP = {
    "normal": "anchor_normal.wav",
    "aggressive": "anchor_aggressive.wav",
    "emotional": "anchor_emotional.wav",
}

EMOTION_PROFILES = {
    "aggressive": {"speed": 1.07, "atempo": 1.07},
    "normal": {"speed": 1.0, "atempo": 1.0},
    "emotional": {"speed": 0.94, "atempo": 0.94},
}

# Verified hardcoded Hindi reference transcript for 8-11s anchor reference clips
REF_TEXT_HINDI = "नमस्कार, न्यूज़ यात्रा में आपका स्वागत है। आइए नज़र डालते हैं आज की प्रमुख खबरों पर।"


def resolve_voice_ref(emotion: str) -> Path:
    em = (emotion or "normal").strip().lower()
    if em not in EMOTION_MAP:
        em = "normal"

    search_names = [EMOTION_MAP[em], "anchor_normal.wav", "my_anchor_voice.wav"]
    roots = [Path("/kaggle/input/news-yatra-voice"), Path("/kaggle/working"), Path(".")]
    for name in search_names:
        for root in roots:
            p = root / name
            if p.is_file() and p.stat().st_size > 10000:
                return p
        for p in Path("/kaggle/input").glob(f"**/{name}"):
            if p.is_file() and p.stat().st_size > 10000:
                return p

    raise FileNotFoundError(
        f"No reference audio found for emotion='{em}' (checked anchor_normal.wav / my_anchor_voice.wav in /kaggle/input/news-yatra-voice/)."
    )


def prepare_ref_clip(src_wav: Path, emotion: str, work_dir: Path) -> Path:
    """Trim/normalize reference audio to a clean 8-11s 24kHz mono WAV to prevent clipping & drift."""
    out_ref = work_dir / f"_ref_{emotion}.wav"
    if out_ref.is_file() and out_ref.stat().st_size > 10000:
        return out_ref
    subprocess.run(
        [
            "ffmpeg", "-y", "-i", str(src_wav),
            "-t", "10", "-ar", "24000", "-ac", "1",
            "-af", "highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11",
            str(out_ref),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return out_ref


def find_stories_json() -> Path:
    if EMBEDDED_STORIES_B64:
        target = Path("/kaggle/working/stories.json") if Path("/kaggle/working").is_dir() else Path("stories.json")
        target.write_bytes(base64.b64decode(EMBEDDED_STORIES_B64))
        return target
    for c in [Path("stories.json"), Path("/kaggle/working/stories.json"), Path("/kaggle/input/news-yatra-voice/stories.json")]:
        if c.is_file():
            return c
    raise FileNotFoundError("stories.json not found for Kaggle IndicF5 synthesis.")


def chunk_hindi(text: str, max_chars: int = 165) -> list[str]:
    clean = text or ""
    # Strip LLM prompt/stage labels, bracketed directions & markdown
    clean = re.sub(r"\[[^\]]{1,80}\]", " ", clean)
    clean = re.sub(r"\b(emotion|script)\s*[:=]\s*(normal|aggressive|emotional)?\s*,?", " ", clean, flags=re.IGNORECASE)
    clean = re.sub(r"\bemotion\s+(normal|aggressive|emotional)\s*,?\s*script\b\s*[:,-]?", " ", clean, flags=re.IGNORECASE)
    clean = re.sub(r"\b[a-z-]+(?:\s+[a-z-]+)?\s+यानी\s+", "", clean, flags=re.IGNORECASE)
    clean = re.sub(r"[^\u0900-\u097FA-Za-z0-9\s,।.?!-]", " ", clean)
    clean = re.sub(r"।+", "।", clean)
    clean = re.sub(r",\s*,+", ",", clean)
    clean = re.sub(r"\s+", " ", clean).strip()
    if not clean:
        return ["ताजा बड़ी खबर।"]
    sents = [s.strip() for s in re.split(r"(?<=[।.?!])\s+", clean) if s.strip()]
    out = []
    for s in sents:
        s_clean = s.strip()
        if s_clean and s_clean[-1] not in "।.?!":
            s_clean += "।"
        if len(s_clean) <= max_chars:
            out.append(s_clean)
        else:
            words = s_clean.split()
            buf = ""
            for w in words:
                cand = f"{buf} {w}".strip()
                if len(cand) > max_chars and buf:
                    out.append(buf.rstrip(",") + "।")
                    buf = w
                else:
                    buf = cand
            if buf:
                out.append(buf)
    return out or ["ताजा बड़ी खबर।"]


def main():
    subprocess.check_call(
        [
            sys.executable, "-m", "pip", "install", "-q",
            "f5-tts", "transformers", "accelerate", "soundfile", "scipy", "numpy", "huggingface_hub", "vocos", "cached_path",
        ]
    )
    import f5_tts  # fail fast if f5_tts install failed on Kaggle
    print(f"Verified f5_tts installed: {getattr(f5_tts, '__file__', 'ok')}")

    import numpy as np
    import torch
    from scipy.io import wavfile
    from transformers import AutoModel

    hf_token = (os.getenv("HF_TOKEN", "") or EMBEDDED_HF_TOKEN).strip() or None
    stories_path = find_stories_json()
    data = json.loads(stories_path.read_text(encoding="utf-8"))
    stories = data.get("stories", [])[:165]
    shorts = data.get("shorts", [])[:12]
    if not stories and not shorts:
        raise RuntimeError("No stories or shorts found in stories.json")
    print(f"Loaded {len(stories)} stories + {len(shorts)} shorts for IndicF5 synthesis (from {stories_path}).")

    synth_queue = []
    for idx, st in enumerate(stories, 1):
        synth_queue.append((f"story_{idx:02d}.mp3", st))
    for s_idx, sh in enumerate(shorts, 1):
        out_name = str(sh.get("outName") or f"short_{s_idx:02d}.mp3")
        synth_queue.append((out_name, sh))

    out_dir = Path("/kaggle/working/audio")
    shutil.rmtree(out_dir, ignore_errors=True)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "_batch_meta.json").write_text(
        json.dumps({"batch_id": EMBEDDED_BATCH_ID, "model": "ai4bharat/IndicF5"}),
        encoding="utf-8",
    )
    ref_cache_dir = Path("/kaggle/working/_refs")
    ref_cache_dir.mkdir(parents=True, exist_ok=True)

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    print(f"Loading ai4bharat/IndicF5 on {device}...")
    model = AutoModel.from_pretrained(
        "ai4bharat/IndicF5",
        trust_remote_code=True,
        token=hf_token,
        low_cpu_mem_usage=False,
        device_map=None,
    )
    if device.startswith("cuda") and hasattr(model, "to"):
        model = model.to(device)

    for idx, (mp3_name, story) in enumerate(synth_queue, 1):
        try:
            emotion = str(story.get("emotion", "normal")).strip().lower()
            if emotion not in EMOTION_PROFILES:
                emotion = "normal"
            prof = EMOTION_PROFILES[emotion]
            raw_ref = resolve_voice_ref(emotion)
            ref_wav = prepare_ref_clip(raw_ref, emotion, ref_cache_dir)
            text = story.get("anchorScript") or story.get("headline") or ""
            chunks = chunk_hindi(text)
            parts = []
            target_sr = 24000

            for c_i, chk in enumerate(chunks):
                audio_out = model(chk, ref_audio_path=str(ref_wav), ref_text=REF_TEXT_HINDI)
                if isinstance(audio_out, tuple):
                    arr, sr = audio_out[0], int(audio_out[1])
                    target_sr = sr
                else:
                    arr = audio_out
                if hasattr(arr, "detach"):
                    arr = arr.detach().cpu().numpy()
                f_arr = np.asarray(arr, dtype=np.float32).squeeze()
                if f_arr.ndim > 1:
                    f_arr = f_arr[:, 0]
                if f_arr.dtype == np.int16 or np.max(np.abs(f_arr)) > 1.5:
                    f_arr = f_arr / 32768.0
                parts.append(f_arr)
                if c_i < len(chunks) - 1:
                    parts.append(np.zeros(int(target_sr * 0.12), dtype=np.float32))
                del audio_out, arr, f_arr

            joined_wav = out_dir / f"_joined_{idx}.wav"
            concat_arr = np.clip(np.concatenate(parts), -0.99, 0.99)
            wavfile.write(str(joined_wav), target_sr, (concat_arr * 32767.0).astype(np.int16))
            del parts, concat_arr

            mp3_out = out_dir / mp3_name
            af = (
                f"atempo={prof['atempo']},highpass=f=80,"
                "loudnorm=I=-16:TP=-1.5:LRA=11,alimiter=limit=0.95,apad=pad_dur=0.25"
            )
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(joined_wav), "-af", af, "-ar", "44100", "-ac", "2", "-b:a", "128k", str(mp3_out)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            joined_wav.unlink(missing_ok=True)
            dur_res = subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(mp3_out)],
                capture_output=True, text=True
            )
            dur_s = float(dur_res.stdout.strip() or 0)
            print(f"Generated {mp3_out.name} ({dur_s:.2f}s) [model=IndicF5, emotion={emotion}, speed={prof['atempo']}, ref={raw_ref.name}]")
        except Exception as exc:
            print(f"ERROR on {mp3_name}: {exc} (continuing batch)")
        finally:
            gc.collect()
            if device.startswith("cuda"):
                torch.cuda.empty_cache()

    gh_token = os.getenv("GITHUB_TOKEN", "").strip()
    gh_repo = os.getenv("GITHUB_REPO", "").strip()
    if gh_token and gh_repo:
        bundle = Path("/kaggle/working/f5_audio_bundle.tar.gz")
        subprocess.run(["tar", "-czf", str(bundle), "-C", str(out_dir), "."], check=True)
        subprocess.run(["gh", "release", "upload", "live-latest", str(bundle), "--repo", gh_repo, "--clobber"], check=True)
        print(f"Uploaded {bundle.name} to {gh_repo} release live-latest")


if __name__ == "__main__":
    main()
