import argparse
import os
import re
import shutil
import sys
import tempfile
from pathlib import Path


def chunk_hindi_script(text: str, max_chars: int = 165) -> list[str]:
    clean = re.sub(r"[^\u0900-\u097FA-Za-z0-9\s,।.?!-]", " ", text or "")
    clean = re.sub(r"\s+", " ", clean).strip()
    if not clean:
        return ["ताजा बड़ी खबर।"]

    # Split cleanly on sentence boundaries
    raw_sents = [s.strip() for s in re.split(r"(?<=[।.?!])\s+", clean) if s.strip()]
    chunks: list[str] = []

    for sent in raw_sents:
        if len(sent) <= max_chars:
            chunks.append(sent)
            continue
        # Only split on commas if single sentence > 160 chars
        parts = [p.strip() for p in re.split(r"(?<=,)\s+", sent) if p.strip()]
        buf = ""
        for p in parts:
            if len(p) > max_chars:
                if buf:
                    chunks.append(buf)
                    buf = ""
                words = p.split()
                wbuf = ""
                for w in words:
                    cand = f"{wbuf} {w}".strip()
                    if len(cand) > max_chars and wbuf:
                        chunks.append(wbuf)
                        wbuf = w
                    else:
                        wbuf = cand
                if wbuf:
                    chunks.append(wbuf)
            elif len(f"{buf} {p}".strip()) > max_chars and buf:
                chunks.append(buf)
                buf = p
            else:
                buf = f"{buf} {p}".strip()
        if buf:
            chunks.append(buf)

    return chunks or ["ताजा बड़ी खबर।"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--cloner-dir", required=True)
    parser.add_argument("--text-file", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--ref", required=True)
    args = parser.parse_args()

    sys.path.insert(0, args.cloner_dir)
    import voice_cloner  # installs spacy/soxr shims

    with open(args.text_file, "r", encoding="utf-8") as f:
        text = f.read().strip()

    if not text:
        raise ValueError("Empty Hindi text")
    if not os.path.isfile(args.ref):
        raise FileNotFoundError(f"Speaker ref WAV not found: {args.ref}")

    os.environ.setdefault("COQUI_TOS_AGREED", "1")
    import numpy as np
    import torch
    import torchaudio
    from scipy.io import wavfile

    _orig_torch_load = torch.load
    def _torch_load_compat(*a, **kw):
        kw.setdefault("weights_only", False)
        return _orig_torch_load(*a, **kw)
    torch.load = _torch_load_compat

    def _ta_load_compat(path, *a, **kw):
        sr, data = wavfile.read(str(path))
        if data.dtype == np.int16:
            data = data.astype(np.float32) / 32768.0
        elif data.dtype == np.int32:
            data = data.astype(np.float32) / 2147483648.0
        else:
            data = data.astype(np.float32)
        t = torch.from_numpy(data).unsqueeze(0) if data.ndim == 1 else torch.from_numpy(data.T)
        return t, sr
    torchaudio.load = _ta_load_compat

    from TTS.api import TTS

    ref_use = Path(args.ref)
    ref_clean = ref_use.parent / "my_anchor_voice_ref.wav"
    if ref_clean.is_file() and ref_clean.stat().st_size > 50_000:
        ref_use = ref_clean
    print(f"[VOICE_CLONE_USED] {ref_use}", flush=True)

    chunks = chunk_hindi_script(text, max_chars=165)
    print(f"[XTTS_CHUNKS] count={len(chunks)}", flush=True)
    for idx, ch in enumerate(chunks, 1):
        print(f"  chunk {idx}/{len(chunks)} ({len(ch)} chars): {ch}", flush=True)

    tts = TTS("tts_models/multilingual/multi-dataset/xtts_v2").to("cpu")
    tmp_dir = Path(tempfile.mkdtemp(prefix="xtts_bridge_"))
    try:
        pause = np.zeros(int(24000 * 0.12), dtype=np.float32)  # 120ms brisk anchor pause
        parts = []
        for idx, chk in enumerate(chunks):
            xtts_text = chk.replace("।", ".").strip()
            if xtts_text and xtts_text[-1] not in ".?!":
                xtts_text += "."
            c_wav = tmp_dir / f"chunk_{idx}.wav"
            try:
                tts.tts_to_file(
                    text=xtts_text,
                    speaker_wav=str(ref_use),
                    language="hi",
                    file_path=str(c_wav),
                    speed=1.15,
                    temperature=0.56,
                    repetition_penalty=2.5,
                    split_sentences=False,
                )
            except TypeError:
                tts.tts_to_file(
                    text=xtts_text,
                    speaker_wav=str(ref_use),
                    language="hi",
                    file_path=str(c_wav),
                    speed=1.15,
                )
            sr, data = wavfile.read(str(c_wav))
            arr = (data.astype(np.float32) / 32768.0) if data.dtype == np.int16 else data.astype(np.float32)
            if arr.ndim > 1:
                arr = arr[:, 0]
            parts.append(arr)
            if idx < len(chunks) - 1:
                parts.append(pause)

        combined = np.concatenate(parts)
        Path(args.out).parent.mkdir(parents=True, exist_ok=True)
        wavfile.write(str(args.out), 24000, (np.clip(combined, -1.0, 1.0) * 32767.0).astype(np.int16))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    if not os.path.isfile(args.out) or os.path.getsize(args.out) < 2048:
        raise RuntimeError("XTTS produced empty output")
    print(f"[LOCAL_XTTS_OK] {args.out}", flush=True)


if __name__ == "__main__":
    main()
