import json
import os
import re
import subprocess
import sys
from pathlib import Path


def find_voice_ref() -> Path:
    candidates = [
        Path("/kaggle/input/news-yatra-voice/my_anchor_voice.wav"),
        Path("/kaggle/working/my_anchor_voice.wav"),
        Path("my_anchor_voice.wav"),
    ]
    for p in Path("/kaggle/input").glob("**/my_anchor_voice.wav"):
        candidates.insert(0, p)
    for c in candidates:
        if c.is_file() and c.stat().st_size > 10000:
            return c
    raise FileNotFoundError("my_anchor_voice.wav not found in /kaggle/input/news-yatra-voice/")


def find_stories_json() -> Path:
    candidates = [
        Path("stories.json"),
        Path("/kaggle/working/stories.json"),
        Path("/kaggle/input/news-yatra-voice/stories.json"),
    ]
    for c in candidates:
        if c.is_file():
            return c
    raise FileNotFoundError("stories.json not found for Kaggle XTTS synthesis.")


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
    os.environ["COQUI_TOS_AGREED"] = "1"
    subprocess.run([sys.executable, "-m", "pip", "install", "-q", "TTS", "scipy", "numpy"], check=True)

    import numpy as np
    from scipy.io import wavfile
    from TTS.api import TTS

    ref_wav = find_voice_ref()
    stories_path = find_stories_json()
    data = json.loads(stories_path.read_text(encoding="utf-8"))
    stories = data.get("stories", [])[:50]
    if not stories:
        raise RuntimeError("No stories found in stories.json")

    out_dir = Path("/kaggle/working/audio")
    out_dir.mkdir(parents=True, exist_ok=True)

    print(f"Loading XTTS-v2 on GPU with voice ref: {ref_wav}")
    tts = TTS("tts_models/multilingual/multi-dataset/xtts_v2", gpu=True)
    pause = np.zeros(int(24000 * 0.12), dtype=np.float32)

    for idx, story in enumerate(stories, 1):
        text = story.get("anchorScript") or story.get("headline") or ""
        chunks = chunk_hindi(text)
        parts = []
        for c_i, chk in enumerate(chunks):
            c_wav = out_dir / f"_tmp_{idx}_{c_i}.wav"
            tts.tts_to_file(
                text=chk,
                speaker_wav=str(ref_wav),
                language="hi",
                file_path=str(c_wav),
                speed=1.15,
                temperature=0.56,
                repetition_penalty=2.5,
                split_sentences=False,
            )
            sr, arr = wavfile.read(str(c_wav))
            f_arr = (arr.astype(np.float32) / 32768.0) if arr.dtype == np.int16 else arr.astype(np.float32)
            if f_arr.ndim > 1:
                f_arr = f_arr[:, 0]
            parts.append(f_arr)
            if c_i < len(chunks) - 1:
                parts.append(pause)
            c_wav.unlink(missing_ok=True)

        joined_wav = out_dir / f"_joined_{idx}.wav"
        wavfile.write(str(joined_wav), 24000, (np.clip(np.concatenate(parts), -1.0, 1.0) * 32767.0).astype(np.int16))

        mp3_out = out_dir / f"story_{idx:02d}.mp3"
        af = (
            "atempo=1.07,highpass=f=80,equalizer=f=140:t=q:w=1.2:g=3.5,"
            "equalizer=f=320:t=q:w=1.4:g=-1.8,equalizer=f=3500:width_type=o:width=1.2:g=3.5,"
            "acompressor=threshold=-20dB:ratio=4:attack=5:release=60:makeup=3,"
            "loudnorm=I=-14:TP=-1.5:LRA=7,apad=pad_dur=0.25"
        )
        subprocess.run(
            ["ffmpeg", "-y", "-i", str(joined_wav), "-af", af, "-ar", "44100", "-ac", "2", "-b:a", "128k", str(mp3_out)],
            check=True,
        )
        joined_wav.unlink(missing_ok=True)
        print(f"Generated {mp3_out.name}")

    # Optional upload to GitHub Release live-latest if GH_TOKEN & GITHUB_REPO are provided
    gh_token = os.getenv("GITHUB_TOKEN", "").strip()
    gh_repo = os.getenv("GITHUB_REPO", "").strip()
    if gh_token and gh_repo:
        bundle = Path("/kaggle/working/xtts_audio_bundle.tar.gz")
        subprocess.run(["tar", "-czf", str(bundle), "-C", str(out_dir), "."], check=True)
        subprocess.run(["gh", "release", "upload", "live-latest", str(bundle), "--repo", gh_repo, "--clobber"], check=True)
        print(f"Uploaded {bundle.name} to {gh_repo} release live-latest")


if __name__ == "__main__":
    main()
