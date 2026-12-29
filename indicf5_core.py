import gc
import inspect
import json
import os
import re
import shutil
import subprocess
import time
from pathlib import Path

INDICF5_COMMIT = "13f7c4d627cc10111aea8fe9c0039462cacacdc7"
INDICF5_MODEL_ID = "ai4bharat/IndicF5"
DEFAULT_TTS_SPEED = float(os.getenv("TTS_SPEED", "0.88") or "0.88")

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


def convert_symbols_to_hindi(text: str) -> str:
    """Convert currency and percentage symbols into spoken Hindi words before cleaning."""
    out = text or ""
    # ₹500 करोड़ -> 500 रुपये करोड़ ; ₹ 500 -> 500 रुपये ; standalone ₹ -> रुपये
    out = re.sub(r"₹\s*([0-9]+(?:[.,][0-9]+)?)", r"\1 रुपये", out)
    out = out.replace("₹", " रुपये ")
    # 7.5% -> 7.5 प्रतिशत ; standalone % -> प्रतिशत
    out = re.sub(r"([0-9]+(?:[.,][0-9]+)?)\s*%", r"\1 प्रतिशत", out)
    out = out.replace("%", " प्रतिशत ")
    return out


def chunk_hindi(text: str, max_chars: int = 165, min_chars: int = 40) -> list[str]:
    clean = convert_symbols_to_hindi(text or "")
    clean = re.sub(r"\[[^\]]{1,80}\]", " ", clean)
    clean = re.sub(r"(?:^|[\s|—:-]+)खास\s+रिपोर्ट\s*[:|—-]*", " ", clean)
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
    merged: list[str] = []
    for seg in out:
        if merged and (len(seg) < min_chars or len(merged[-1]) < min_chars) and (len(merged[-1]) + 1 + len(seg) <= max_chars):
            merged[-1] = f"{merged[-1]} {seg}"
        else:
            merged.append(seg)
    return merged or ["ताजा बड़ी खबर।"]


def get_audio_duration(file_path: Path) -> float:
    try:
        res = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(file_path)],
            capture_output=True,
            text=True,
            check=False,
        )
        return float((res.stdout or "").strip() or 0)
    except Exception:
        return 0.0


def load_ref_texts(ref_texts_path: Path) -> dict[str, str]:
    if not ref_texts_path.is_file():
        raise FileNotFoundError(
            f"Missing {ref_texts_path}. Upload refs/ref_texts.json to Hugging Face dataset (filename -> exact Hindi transcript)."
        )
    data = json.loads(ref_texts_path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"Invalid JSON object in {ref_texts_path}")
    return {str(k).strip(): str(v).strip() for k, v in data.items() if str(v).strip()}


def get_ref_transcript(ref_wav: Path, ref_texts: dict[str, str]) -> str:
    txt = ref_texts.get(ref_wav.name, "").strip()
    if not txt:
        raise ValueError(
            f"Exact transcript missing for '{ref_wav.name}' in refs/ref_texts.json. "
            "Add it to refs/ref_texts.json before running IndicF5."
        )
    return txt


def resolve_voice_ref(emotion: str, search_roots: list[Path]) -> Path:
    em = (emotion or "normal").strip().lower()
    if em not in EMOTION_MAP:
        em = "normal"
    for name in [EMOTION_MAP[em], "anchor_normal.wav", "my_anchor_voice.wav"]:
        for root in search_roots:
            p = root / name
            if p.is_file() and p.stat().st_size > 10000:
                return p
            for sub in root.glob(f"**/{name}"):
                if sub.is_file() and sub.stat().st_size > 10000:
                    return sub
    raise FileNotFoundError(f"No reference WAV found for emotion='{em}' in {[str(r) for r in search_roots]}")


def prepare_ref_clip(src_wav: Path, emotion: str, cache_dir: Path) -> Path:
    out_ref = cache_dir / f"_ref_{emotion}.wav"
    if out_ref.is_file() and out_ref.stat().st_size > 10000:
        return out_ref
    dur = get_audio_duration(src_wav)
    if dur > 10.0:
        print(
            f"⚠️ WARNING: Reference clip '{src_wav.name}' is {dur:.2f}s (> 10s). "
            "Please trim it manually at a sentence boundary so it stays under 10s without cutting a sentence."
        )
    subprocess.run(
        [
            "ffmpeg", "-y", "-i", str(src_wav),
            "-ar", "24000", "-ac", "1",
            "-af", "highpass=f=80,loudnorm=I=-16:TP=-1.5:LRA=11",
            str(out_ref),
        ],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    return out_ref


def build_synth_queue(data: dict) -> list[tuple[str, dict]]:
    stories = data.get("stories") or []
    shorts = data.get("shorts") or []
    queue: list[tuple[str, dict]] = []
    for idx, st in enumerate(stories, 1):
        queue.append((f"story_{idx:02d}.mp3", st))
    for s_idx, sh in enumerate(shorts, 1):
        out_name = str(sh.get("outName") or f"{sh.get('id') or f'short_{s_idx:02d}'}.mp3")
        queue.append((out_name, sh))
    return queue


def should_publish_completed_latest(queue_len: int, failed_items: list[dict]) -> bool:
    """Upload guard: never overwrite completed/latest if queue is empty or any item failed."""
    return queue_len > 0 and len(failed_items) == 0


def build_anchor_master_filter(atempo: float = 1.0, apply_atempo: bool = False) -> str:
    """Broadcast-quality news-anchor FFmpeg mastering chain (60Hz cleanup, 125Hz warmth, compression, loudnorm)."""
    filters = [
        "highpass=f=60",
        "equalizer=f=125:t=q:w=1.2:g=2.5",
        "acompressor=threshold=-18dB:ratio=3:attack=10:release=120:makeup=2",
        "loudnorm=I=-16:TP=-1.5:LRA=11",
        "alimiter=limit=0.95",
        "apad=pad_dur=0.25",
    ]
    if apply_atempo and abs(float(atempo) - 1.0) > 1e-3:
        filters.insert(0, f"atempo={float(atempo)}")
    return ",".join(filters)


def patch_model_infer_process(model, nfe_step: int, speed: float | None = None) -> bool:
    """Wrap infer_process in both model's own module and f5_tts.infer.utils_infer so nfe_step and speed reach infer_process."""
    import functools
    import sys

    patched = False
    target_modules = []
    model_mod_name = getattr(type(model), "__module__", None)
    if model_mod_name and model_mod_name in sys.modules:
        target_modules.append(sys.modules[model_mod_name])
    utils_mod = sys.modules.get("f5_tts.infer.utils_infer")
    if utils_mod is not None and utils_mod not in target_modules:
        target_modules.append(utils_mod)

    for mod in target_modules:
        orig_fn = getattr(mod, "infer_process", None)
        if not callable(orig_fn):
            continue
        if getattr(orig_fn, "_ny_patched_sig", None) == (nfe_step, speed):
            patched = True
            continue
        base_fn = getattr(orig_fn, "_ny_orig_fn", orig_fn)

        @functools.wraps(base_fn)
        def _wrapped_infer(*args, _orig=base_fn, _nfe=nfe_step, _speed=speed, **kwargs):
            kwargs.setdefault("nfe_step", _nfe)
            if _speed is not None:
                kwargs.setdefault("speed", _speed)
            return _orig(*args, **kwargs)

        _wrapped_infer._ny_patched_sig = (nfe_step, speed)
        _wrapped_infer._ny_orig_fn = base_fn
        setattr(mod, "infer_process", _wrapped_infer)
        patched = True
    return patched


def run_batch_synthesis(
    stories_data: dict,
    out_dir: Path,
    ref_cache_dir: Path,
    ref_roots: list[Path],
    ref_texts: dict[str, str],
    hf_token: str,
    batch_id: str,
    hf_api=None,
    hf_repo_id: str = "",
    max_runtime_sec: int = 8 * 3600,
    source_label: str = "gpu",
    nfe_step: int = 16,
    speed: float | None = None,
    apply_atempo: bool | None = None,
    force_regen_files: set[str] | None = None,
) -> dict:
    import numpy as np
    import torch
    from scipy.io import wavfile
    from transformers import AutoModel

    synth_queue = build_synth_queue(stories_data)
    if not synth_queue:
        raise RuntimeError("Synthesis queue is empty (0 stories and 0 shorts).")

    # Always clear reference cache on every run
    shutil.rmtree(ref_cache_dir, ignore_errors=True)
    ref_cache_dir.mkdir(parents=True, exist_ok=True)
    out_dir.mkdir(parents=True, exist_ok=True)

    regen_set = set(force_regen_files or (stories_data.get("forceRegenFiles") or []))

    # Resume support: pull already-completed valid MP3s for THIS batch_id from HF (skipping rejected files)
    if hf_api and hf_repo_id and batch_id:
        try:
            from huggingface_hub import hf_hub_download
            repo_files = hf_api.list_repo_files(repo_id=hf_repo_id, repo_type="dataset")
            prefix = f"completed/{batch_id}/"
            for rf in repo_files:
                if rf.startswith(prefix) and rf.endswith(".mp3"):
                    fname = Path(rf).name
                    if fname in regen_set:
                        print(f"[Regen] Ignoring cached rejected {fname} on HF.")
                        continue
                    dest = out_dir / fname
                    if not (dest.is_file() and dest.stat().st_size > 5120):
                        dl = hf_hub_download(repo_id=hf_repo_id, filename=rf, repo_type="dataset", token=hf_token)
                        dest.write_bytes(Path(dl).read_bytes())
                        print(f"[Resume] Restored {dest.name} from HF {prefix}")
        except Exception as exc:
            print(f"[Resume] HF restore skipped: {exc}")

    # Validate all needed reference transcripts BEFORE loading the GPU model
    needed_emotions = {str(item.get("emotion", "normal")).strip().lower() for _, item in synth_queue}
    for em in needed_emotions:
        wav_path = resolve_voice_ref(em, ref_roots)
        get_ref_transcript(wav_path, ref_texts)

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    print(f"Loading {INDICF5_MODEL_ID} on {device} for {len(synth_queue)} items (batch_id={batch_id})...")
    model = AutoModel.from_pretrained(
        INDICF5_MODEL_ID,
        trust_remote_code=True,
        token=hf_token or None,
        torch_dtype=torch.float32,
        low_cpu_mem_usage=False,
        device_map=None,
    )
    if device.startswith("cuda") and hasattr(model, "to"):
        model = model.to(device)
    tts_speed = float(speed if speed is not None else (os.getenv("TTS_SPEED", str(DEFAULT_TTS_SPEED)) or DEFAULT_TTS_SPEED))
    use_atempo = bool(apply_atempo) if apply_atempo is not None else (os.getenv("APPLY_ATEMPO", "").strip() in {"1", "true", "yes"})
    patched_infer = patch_model_infer_process(model, nfe_step, speed=tts_speed)
    call_params = inspect.signature(model.__call__).parameters
    supports_nfe_step = "nfe_step" in call_params
    supports_speed = "speed" in call_params
    print(f"[IndicF5] nfe_step={nfe_step}, speed={tts_speed}, apply_atempo={use_atempo} (direct_nfe={supports_nfe_step}, direct_speed={supports_speed}, infer_process_patched={patched_infer})")

    start_ts = time.time()
    succeeded: list[str] = []
    skipped_existing: list[str] = []
    failed_items: list[dict] = []

    for idx, (mp3_name, story) in enumerate(synth_queue, 1):
        mp3_out = out_dir / mp3_name
        if mp3_name not in regen_set and mp3_out.is_file() and mp3_out.stat().st_size > 5120:
            skipped_existing.append(mp3_name)
            print(f"[{idx}/{len(synth_queue)}] Skipping already completed {mp3_name}")
            continue

        if time.time() - start_ts > max_runtime_sec:
            msg = f"Wall-clock safety limit ({max_runtime_sec}s) reached; stopping cleanly to preserve partial progress."
            print(f"⚠️ {msg}")
            failed_items.append({"file": mp3_name, "error": msg})
            break

        try:
            emotion = str(story.get("emotion", "normal")).strip().lower()
            if emotion not in EMOTION_PROFILES:
                emotion = "normal"
            prof = EMOTION_PROFILES[emotion]
            raw_ref = resolve_voice_ref(emotion, ref_roots)
            ref_text = get_ref_transcript(raw_ref, ref_texts)
            ref_wav = prepare_ref_clip(raw_ref, emotion, ref_cache_dir)
            text = story.get("anchorScript") or story.get("script") or story.get("headline") or ""
            chunks = chunk_hindi(text)
            parts = []
            target_sr = 24000

            for c_i, chk in enumerate(chunks):
                call_kwargs = {"ref_audio_path": str(ref_wav), "ref_text": ref_text}
                if supports_nfe_step:
                    call_kwargs["nfe_step"] = nfe_step
                if supports_speed:
                    call_kwargs["speed"] = tts_speed
                audio_out = model(chk, **call_kwargs)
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

            af = build_anchor_master_filter(atempo=prof["atempo"], apply_atempo=use_atempo)
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(joined_wav), "-af", af, "-ar", "44100", "-ac", "2", "-b:a", "128k", str(mp3_out)],
                check=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            joined_wav.unlink(missing_ok=True)
            dur_s = get_audio_duration(mp3_out)
            succeeded.append(mp3_name)
            print(f"[{idx}/{len(synth_queue)}] Generated {mp3_name} ({dur_s:.2f}s, emotion={emotion}, ref={raw_ref.name})")

            if hf_api and hf_repo_id and batch_id:
                hf_api.upload_file(
                    path_or_fileobj=str(mp3_out),
                    path_in_repo=f"completed/{batch_id}/{mp3_name}",
                    repo_id=hf_repo_id,
                    repo_type="dataset",
                )
        except Exception as exc:
            print(f"ERROR on {mp3_name}: {exc}")
            failed_items.append({"file": mp3_name, "error": str(exc)})
        finally:
            gc.collect()
            if device.startswith("cuda"):
                torch.cuda.empty_cache()

    meta_out = {
        "batch_id": batch_id,
        "istDate": stories_data.get("istDate", ""),
        "session": stories_data.get("session", "daily"),
        "model": INDICF5_MODEL_ID,
        "indicf5_commit": INDICF5_COMMIT,
        "source": source_label,
        "expectedCount": len(synth_queue),
        "completedCount": len(succeeded) + len(skipped_existing),
        "failedItems": failed_items,
    }
    (out_dir / "_batch_meta.json").write_text(json.dumps(meta_out, indent=2, ensure_ascii=False), encoding="utf-8")

    if should_publish_completed_latest(len(synth_queue), failed_items) and hf_api and hf_repo_id:
        ist_date = str(stories_data.get("istDate") or "").strip()
        target_dir = f"completed/{ist_date}" if ist_date else f"completed/{batch_id}"
        hf_api.upload_folder(
            folder_path=str(out_dir),
            path_in_repo=target_dir,
            repo_id=hf_repo_id,
            repo_type="dataset",
            delete_patterns=["*.mp3", "_batch_meta.json"],
        )
        print(f"✅ All {len(synth_queue)}/{len(synth_queue)} audio files uploaded to {hf_repo_id}/{target_dir}")
    elif failed_items:
        print(f"❌ Upload to completed/<date> BLOCKED: {len(failed_items)} item(s) failed -> {failed_items}")

    return meta_out
