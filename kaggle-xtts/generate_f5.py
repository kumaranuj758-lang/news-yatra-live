import base64
import gc
import json
import os
import re
import subprocess
import sys
from pathlib import Path

EMBEDDED_STORIES_B64 = ""


EMOTION_MAP = {
    "normal": "anchor_normal.wav",
    "aggressive": "anchor_aggressive.wav",
    "emotional": "anchor_emotional.wav",
}

EMOTION_PROFILES = {
    "aggressive": {"speed": 1.08, "atempo": 1.08, "volume": "+2dB"},
    "normal": {"speed": 1.0, "atempo": 1.0, "volume": "0dB"},
    "emotional": {"speed": 0.92, "atempo": 0.92, "volume": "-1.5dB"},
}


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


def find_stories_json() -> Path:
    if EMBEDDED_STORIES_B64:
        target = Path("/kaggle/working/stories.json") if Path("/kaggle/working").is_dir() else Path("stories.json")
        target.write_bytes(base64.b64decode(EMBEDDED_STORIES_B64))
        return target
    for c in [Path("stories.json"), Path("/kaggle/working/stories.json"), Path("/kaggle/input/news-yatra-voice/stories.json")]:
        if c.is_file():
            return c
    raise FileNotFoundError("stories.json not found for Kaggle F5-TTS synthesis.")


def chunk_hindi(text: str, max_chars: int = 165) -> list[str]:
    clean = re.sub(r"[^\u0900-\u097FA-Za-z0-9\s,।.?!-]", " ", text or "")
    clean = re.sub(r"\s+", " ", clean).strip()
    if not clean:
        return ["ताजा बड़ी खबर."]
    sents = [s.strip() for s in re.split(r"(?<=[।.?!])\s+", clean) if s.strip()]
    out = []
    for s in sents:
        s_dot = s.replace("।", ".").strip()
        if s_dot and s_dot[-1] not in ".?!":
            s_dot += "."
        if len(s_dot) <= max_chars:
            out.append(s_dot)
        else:
            words = s_dot.split()
            buf = ""
            for w in words:
                cand = f"{buf} {w}".strip()
                if len(cand) > max_chars and buf:
                    out.append(buf + ".")
                    buf = w
                else:
                    buf = cand
            if buf:
                out.append(buf)
    return out or ["ताजा बड़ी खबर."]


def main():
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "f5-tts", "scipy", "numpy"], check=True)

    import numpy as np
    import torch
    from scipy.io import wavfile
    from f5_tts.api import F5TTS

    stories_path = find_stories_json()
    data = json.loads(stories_path.read_text(encoding="utf-8"))
    stories = data.get("stories", [])[:50]
    if not stories:
        raise RuntimeError("No stories found in stories.json")
    print(f"Loaded {len(stories)} stories for F5-TTS synthesis (from {stories_path}).")

    out_dir = Path("/kaggle/working/audio")
    out_dir.mkdir(parents=True, exist_ok=True)

    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"Loading F5-TTS on {device}...")
    f5tts = F5TTS(device=device)

    for idx, story in enumerate(stories, 1):
        try:
            emotion = str(story.get("emotion", "normal")).strip().lower()
            if emotion not in EMOTION_PROFILES:
                emotion = "normal"
            prof = EMOTION_PROFILES[emotion]
            ref_wav = resolve_voice_ref(emotion)
            text = story.get("anchorScript") or story.get("headline") or ""
            chunks = chunk_hindi(text)
            parts = []
            target_sr = 24000

            for c_i, chk in enumerate(chunks):
                c_wav = out_dir / f"_tmp_{idx}_{c_i}.wav"
                try:
                    f5tts.infer(
                        ref_file=str(ref_wav),
                        ref_text="",
                        gen_text=chk,
                        file_wave=str(c_wav),
                        speed=prof["speed"],
                    )
                except TypeError:
                    f5tts.infer(
                        ref_file=str(ref_wav),
                        ref_text="",
                        gen_text=chk,
                        file_wave=str(c_wav),
                    )
                sr, arr = wavfile.read(str(c_wav))
                target_sr = sr
                f_arr = (arr.astype(np.float32) / 32768.0) if arr.dtype == np.int16 else arr.astype(np.float32)
                if f_arr.ndim > 1:
                    f_arr = f_arr[:, 0]
                parts.append(f_arr)
                if c_i < len(chunks) - 1:
                    parts.append(np.zeros(int(target_sr * 0.12), dtype=np.float32))
                c_wav.unlink(missing_ok=True)

            joined_wav = out_dir / f"_joined_{idx}.wav"
            wavfile.write(str(joined_wav), target_sr, (np.clip(np.concatenate(parts), -1.0, 1.0) * 32767.0).astype(np.int16))

            mp3_out = out_dir / f"story_{idx:02d}.mp3"
            af = (
                f"atempo={prof['atempo']},highpass=f=80,equalizer=f=140:t=q:w=1.2:g=3.5,"
                "equalizer=f=320:t=q:w=1.4:g=-1.8,equalizer=f=3500:width_type=o:width=1.2:g=3.5,"
                f"acompressor=threshold=-20dB:ratio=4:attack=5:release=60:makeup=3,volume={prof['volume']},"
                "loudnorm=I=-14:TP=-1.5:LRA=7,alimiter=limit=0.95,apad=pad_dur=0.25"
            )
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(joined_wav), "-af", af, "-ar", "44100", "-ac", "2", "-b:a", "128k", str(mp3_out)],
                check=True,
            )
            joined_wav.unlink(missing_ok=True)
            dur_res = subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(mp3_out)],
                capture_output=True, text=True
            )
            dur_s = float(dur_res.stdout.strip() or 0)
            print(f"Generated {mp3_out.name} ({dur_s:.2f}s) [emotion={emotion}, speed={prof['speed']}, vol={prof['volume']}, ref={ref_wav.name}]")
        except Exception as exc:
            print(f"ERROR on story_{idx:02d}: {exc} (continuing batch)")
        finally:
            gc.collect()
            if device == "cuda":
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
