import argparse
import json
import os
from datetime import datetime, timezone
from pathlib import Path


def get_api_and_repo():
    from huggingface_hub import HfApi
    token = (os.getenv("HF_TOKEN") or "").strip()
    if not token:
        raise RuntimeError("HF_TOKEN is not set")
    api = HfApi(token=token)
    repo_id = (os.getenv("HF_DATASET_REPO") or "").strip()
    if not repo_id:
        username = api.whoami()["name"]
        repo_id = f"{username}/news-yatra-voice"
    return api, repo_id, token


def push_pending(stories_path: str, session: str):
    api, repo_id, _ = get_api_and_repo()
    api.create_repo(repo_id=repo_id, repo_type="dataset", private=True, exist_ok=True)
    sp = Path(stories_path)
    data = json.loads(sp.read_text(encoding="utf-8"))
    ist_date = data.get("istDate") or datetime.now(timezone.utc).strftime("%Y-%m-%d")
    batch_id = str(data.get("batch_id") or f"{ist_date}_{session}")
    meta = {
        "batch_id": batch_id,
        "istDate": ist_date,
        "session": session,
        "storyCount": len(data.get("stories") or []),
        "shortCount": len(data.get("shorts") or []),
        "uploadedAt": datetime.now(timezone.utc).isoformat(),
    }
    meta_path = sp.parent / "_hf_pending_meta.json"
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    api.upload_file(path_or_fileobj=str(sp), path_in_repo=f"pending/{ist_date}/stories.json", repo_id=repo_id, repo_type="dataset")
    api.upload_file(path_or_fileobj=str(meta_path), path_in_repo=f"pending/{ist_date}/batch_meta.json", repo_id=repo_id, repo_type="dataset")
    meta_path.unlink(missing_ok=True)
    print(f"Uploaded pending/{ist_date}/stories.json (batch_id={batch_id}, {meta['storyCount']} stories, {meta['shortCount']} shorts) to HF dataset {repo_id}")


def set_lock(owner: str, batch_id: str, ist_date: str = ""):
    api, repo_id, _ = get_api_and_repo()
    lock_path = Path("_hf_tts_lock.json")
    lock_path.write_text(json.dumps({"owner": owner, "batch_id": batch_id, "istDate": ist_date, "lockedAt": datetime.now(timezone.utc).isoformat()}), encoding="utf-8")
    repo_lock = f"pending/{ist_date}/tts_lock.json" if ist_date else "pending/tts_lock.json"
    api.upload_file(path_or_fileobj=str(lock_path), path_in_repo=repo_lock, repo_id=repo_id, repo_type="dataset")
    lock_path.unlink(missing_ok=True)


def is_lock_active(lock_info: dict, batch_id: str, max_age_sec: int = 7200) -> bool:
    if not isinstance(lock_info, dict) or lock_info.get("batch_id") != batch_id:
        return False
    locked_at = str(lock_info.get("lockedAt") or "").strip()
    if not locked_at:
        return False
    try:
        ts = datetime.fromisoformat(locked_at.replace("Z", "+00:00")).timestamp()
        return (datetime.now(timezone.utc).timestamp() - ts) < max_age_sec
    except Exception:
        return False


def clear_lock(ist_date: str = ""):
    api, repo_id, _ = get_api_and_repo()
    for candidate in ([f"pending/{ist_date}/tts_lock.json"] if ist_date else []) + ["pending/tts_lock.json"]:
        try:
            api.delete_file(path_in_repo=candidate, repo_id=repo_id, repo_type="dataset")
        except Exception:
            pass


def list_pending_batches():
    from huggingface_hub import hf_hub_download
    api, repo_id, token = get_api_and_repo()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    metas = sorted([f for f in files if f.startswith("pending/") and f.endswith("/batch_meta.json")])
    pending = []
    for mf in metas:
        dl = hf_hub_download(repo_id=repo_id, filename=mf, repo_type="dataset", token=token)
        meta = json.loads(Path(dl).read_text(encoding="utf-8"))
        ist_date = str(meta.get("istDate") or Path(mf).parent.name)
        done_meta = f"completed/{ist_date}/_batch_meta.json"
        is_done = False
        if done_meta in files:
            try:
                cdl = hf_hub_download(repo_id=repo_id, filename=done_meta, repo_type="dataset", token=token)
                cmeta = json.loads(Path(cdl).read_text(encoding="utf-8"))
                if cmeta.get("batch_id") == meta.get("batch_id") and not cmeta.get("failedItems"):
                    is_done = int(cmeta.get("completedCount") or 0) >= int(cmeta.get("expectedCount") or 0) > 0
            except Exception:
                pass
        if not is_done:
            pending.append(meta)
    print(json.dumps(pending, ensure_ascii=False))
    return pending


def pull_pending(stories_path: str, session: str, explicit_date: str = ""):
    from huggingface_hub import hf_hub_download
    api, repo_id, token = get_api_and_repo()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    target_file = f"pending/{explicit_date}/stories.json" if explicit_date else ""
    if not target_file or target_file not in files:
        dated = sorted([f for f in files if f.startswith("pending/") and f.endswith("/stories.json")])
        target_file = dated[-1] if dated else "pending/stories.json"
    sp = Path(stories_path)
    sp.parent.mkdir(parents=True, exist_ok=True)
    dl = hf_hub_download(repo_id=repo_id, filename=target_file, repo_type="dataset", token=token)
    sp.write_bytes(Path(dl).read_bytes())
    data = json.loads(sp.read_text(encoding="utf-8"))
    print(f"Pulled {target_file} from {repo_id} (batch_id={data.get('batch_id')}, istDate={data.get('istDate')}, {len(data.get('stories') or [])} stories, {len(data.get('shorts') or [])} shorts, session={session})")


def pull_completed(stories_path: str, audio_dir: str):
    from huggingface_hub import hf_hub_download
    api, repo_id, token = get_api_and_repo()
    sp = Path(stories_path)
    expected_date = ""
    expected_batch_id = ""
    expected_count = 0
    if sp.is_file():
        try:
            sdata = json.loads(sp.read_text(encoding="utf-8"))
            expected_date = str(sdata.get("istDate") or "")
            expected_batch_id = str(sdata.get("batch_id") or "")
            expected_count = len(sdata.get("stories") or []) + len(sdata.get("shorts") or [])
        except Exception:
            pass
    try:
        files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    except Exception as exc:
        print(f"HF repo {repo_id} not accessible yet: {exc}")
        return 1

    candidates = []
    if expected_date:
        candidates.append(f"completed/{expected_date}/")
    if expected_batch_id:
        candidates.append(f"completed/{expected_batch_id}/")
    candidates.append("completed/latest/")

    chosen_prefix = ""
    for pref in candidates:
        if f"{pref}_batch_meta.json" in files:
            chosen_prefix = pref
            break
    if not chosen_prefix:
        print(f"No _batch_meta.json found on HF for date={expected_date or 'latest'}.")
        return 1

    meta_local = hf_hub_download(repo_id=repo_id, filename=f"{chosen_prefix}_batch_meta.json", repo_type="dataset", token=token)
    meta = json.loads(Path(meta_local).read_text(encoding="utf-8"))
    if expected_batch_id and meta.get("batch_id") != expected_batch_id:
        print(f"HF completed audio batch_id={meta.get('batch_id')} != expected {expected_batch_id}; rejecting stale audio.")
        return 1
    if expected_date and meta.get("istDate") and meta.get("istDate") != expected_date:
        print(f"HF completed audio is from {meta.get('istDate')}, expected {expected_date}; skipping.")
        return 1
    if meta.get("failedItems"):
        print(f"HF completed audio has failedItems={meta.get('failedItems')}; not accepting incomplete batch.")
        return 1
    if expected_count and int(meta.get("completedCount") or 0) < expected_count:
        print(f"HF completedCount={meta.get('completedCount')} < expected {expected_count}; waiting for full batch.")
        return 1

    out_dir = Path(audio_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    mp3_files = [f for f in files if f.startswith(chosen_prefix) and f.endswith(".mp3")]
    if not mp3_files:
        print(f"No MP3 files found in {chosen_prefix} on HF.")
        return 1

    count = 0
    for rf in mp3_files:
        dl = hf_hub_download(repo_id=repo_id, filename=rf, repo_type="dataset", token=token)
        dest = out_dir / Path(rf).name
        dest.write_bytes(Path(dl).read_bytes())
        count += 1
    print(f"HF_AUDIO_PULLED={count} from {repo_id}/{chosen_prefix} -> {out_dir}")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["push-pending", "pull-pending", "pull-completed", "list-pending", "set-lock", "clear-lock"])
    parser.add_argument("--stories", default="stories.json")
    parser.add_argument("--session", default="daily")
    parser.add_argument("--date", default="")
    parser.add_argument("--audio-dir", default="audio")
    parser.add_argument("--owner", default="kaggle")
    parser.add_argument("--batch-id", default="")
    args = parser.parse_args()
    if args.action == "push-pending":
        push_pending(args.stories, args.session)
    elif args.action == "pull-pending":
        pull_pending(args.stories, args.session, args.date)
    elif args.action == "list-pending":
        list_pending_batches()
    elif args.action == "set-lock":
        set_lock(args.owner, args.batch_id, args.date)
    elif args.action == "clear-lock":
        clear_lock(args.date)
    else:
        raise SystemExit(pull_completed(args.stories, args.audio_dir))


if __name__ == "__main__":
    main()
