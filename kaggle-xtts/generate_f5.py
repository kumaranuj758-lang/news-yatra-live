import base64
import json
import os
import subprocess
import sys
from pathlib import Path

EMBEDDED_STORIES_B64 = ""
EMBEDDED_BATCH_ID = ""
EMBEDDED_INDICF5_CORE_B64 = ""


def resolve_hf_token() -> str:
    tok = (os.getenv("HF_TOKEN") or "").strip()
    if tok:
        return tok
    try:
        from kaggle_secrets import UserSecretsClient
        tok = (UserSecretsClient().get_secret("HF_TOKEN") or "").strip()
        if tok:
            return tok
    except Exception:
        pass
    return ""


def find_stories_json() -> Path:
    if EMBEDDED_STORIES_B64:
        target = Path("/kaggle/working/stories.json") if Path("/kaggle/working").is_dir() else Path("stories.json")
        target.write_bytes(base64.b64decode(EMBEDDED_STORIES_B64))
        return target
    for c in [Path("stories.json"), Path("/kaggle/working/stories.json"), Path("/kaggle/input/news-yatra-voice/stories.json")]:
        if c.is_file():
            return c
    raise FileNotFoundError("stories.json not found for Kaggle IndicF5 synthesis.")


def main():
    subprocess.check_call(
        [
            sys.executable, "-m", "pip", "install", "-q", "--no-deps",
            "git+https://github.com/ai4bharat/IndicF5.git@13f7c4d627cc10111aea8fe9c0039462cacacdc7",
        ]
    )
    subprocess.check_call(
        [
            sys.executable, "-m", "pip", "install", "-q",
            "transformers==4.49.0", "accelerate", "soundfile", "scipy", "huggingface_hub",
            "vocos", "cached_path", "torchaudio", "einops", "ema_pytorch", "hydra-core",
            "omegaconf", "pydantic", "jieba", "pypinyin", "librosa", "x_transformers",
            "tomli", "torchdiffeq", "pydub", "safetensors", "datasets", "click", "tqdm",
        ]
    )
    if EMBEDDED_INDICF5_CORE_B64:
        core_target = Path("/kaggle/working/indicf5_core.py") if Path("/kaggle/working").is_dir() else Path("indicf5_core.py")
        core_target.write_bytes(base64.b64decode(EMBEDDED_INDICF5_CORE_B64))
    sys.path.insert(0, "/kaggle/working")
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    sys.path.insert(0, "/kaggle/src")
    import indicf5_core

    hf_token = resolve_hf_token()
    if not hf_token:
        raise RuntimeError(
            "HF_TOKEN not found. Attach HF_TOKEN in Kaggle Notebook Add-ons -> Secrets (never embed tokens in code)."
        )

    stories_path = find_stories_json()
    data = json.loads(stories_path.read_text(encoding="utf-8"))
    batch_id = str(data.get("batch_id") or EMBEDDED_BATCH_ID or "")
    if not batch_id:
        raise RuntimeError("Missing batch_id in stories.json")

    from huggingface_hub import HfApi, hf_hub_download
    api = HfApi(token=hf_token)
    hf_user = api.whoami()["name"]
    hf_repo = (os.getenv("HF_DATASET_REPO") or f"{hf_user}/news-yatra-voice").strip()

    ref_dir = Path("/kaggle/working/_hf_refs")
    ref_dir.mkdir(parents=True, exist_ok=True)
    ref_texts_path = ref_dir / "ref_texts.json"
    local_ref_texts = Path("/kaggle/input/news-yatra-voice/ref_texts.json")
    if local_ref_texts.is_file():
        ref_texts_path.write_bytes(local_ref_texts.read_bytes())
    else:
        dl = hf_hub_download(repo_id=hf_repo, filename="refs/ref_texts.json", repo_type="dataset", token=hf_token)
        ref_texts_path.write_bytes(Path(dl).read_bytes())

    ref_texts = indicf5_core.load_ref_texts(ref_texts_path)
    out_dir = Path("/kaggle/working/audio")
    ref_cache_dir = Path("/kaggle/working/_refs")
    ref_roots = [Path("/kaggle/input/news-yatra-voice"), ref_dir, Path("/kaggle/working"), Path(".")]

    tts_speed = float(os.getenv("TTS_SPEED", str(indicf5_core.DEFAULT_TTS_SPEED)))
    branch_ref = (os.getenv("GITHUB_REF_NAME") or "").strip()
    hf_prefix = "" if not branch_ref or branch_ref == "main" else f"test/{branch_ref.replace('/', '_')}/"
    meta_out = indicf5_core.run_batch_synthesis(
        stories_data=data,
        out_dir=out_dir,
        ref_cache_dir=ref_cache_dir,
        ref_roots=ref_roots,
        ref_texts=ref_texts,
        hf_token=hf_token,
        batch_id=batch_id,
        hf_api=api,
        hf_repo_id=hf_repo,
        hf_prefix=hf_prefix,
        max_runtime_sec=8 * 3600,
        source_label="kaggle_t4",
        speed=tts_speed,
    )
    if meta_out["failedItems"]:
        raise RuntimeError(f"IndicF5 synthesis failed for {len(meta_out['failedItems'])} item(s): {meta_out['failedItems']}")


if __name__ == "__main__":
    main()
