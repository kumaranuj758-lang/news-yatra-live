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


def load_used_audio_ids(path: Path) -> dict:
    if not path.is_file():
        return {"audio_lock_ids": [], "story_ids": [], "sha256s": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return {
            "audio_lock_ids": list(data.get("audio_lock_ids") or []),
            "story_ids": list(data.get("story_ids") or []),
            "sha256s": list(data.get("sha256s") or []),
        }
    except Exception:
        return {"audio_lock_ids": [], "story_ids": [], "sha256s": []}


def verify_audio_batch_lock(meta: dict, expected_batch_id: str, used_ids: dict) -> tuple[bool, str]:
    actual_batch = str(meta.get("batch_id") or "").strip()
    if expected_batch_id and actual_batch and actual_batch != expected_batch_id:
        return False, f"batch_id mismatch: got {actual_batch}, expected {expected_batch_id}"
    used_locks = set(used_ids.get("audio_lock_ids") or [])
    used_stories = set(used_ids.get("story_ids") or [])
    used_hashes = set(used_ids.get("sha256s") or [])
    same_batch_prefix = f"{expected_batch_id}__" if expected_batch_id else ""
    items = meta.get("items") or {}
    for fname, info in items.items():
        if not isinstance(info, dict):
            continue
        lock_id = str(info.get("audio_lock_id") or "")
        sid = str(info.get("story_id") or "")
        sha = str(info.get("sha256") or "")
        # Allow re-pulling / polling the SAME active batch_id when this exact batch+story lock was already recorded
        if same_batch_prefix and lock_id.startswith(same_batch_prefix) and lock_id in used_locks:
            continue
        if lock_id and lock_id in used_locks:
            return False, f"{fname} audio_lock_id={lock_id} already exists in used_audio_ids.json"
        # Ignore bare numeric legacy IDs ("1", "2"); enforce strict check on deterministic story_ids
        if sid and not sid.isdigit() and sid in used_stories:
            return False, f"{fname} story_id={sid} already exists in used_audio_ids.json"
        if sha and sha in used_hashes:
            return False, f"{fname} sha256={sha[:12]} already exists in used_audio_ids.json"
    return True, "ok"


def mark_audio_used(stories_path: str, audio_dir: str, used_path: str = "data/used_audio_ids.json"):
    import hashlib
    sp = Path(stories_path)
    sdata = json.loads(sp.read_text(encoding="utf-8")) if sp.is_file() else {}
    batch_id = str(sdata.get("batch_id") or "")
    up = Path(used_path)
    up.parent.mkdir(parents=True, exist_ok=True)
    used = load_used_audio_ids(up)
    locks, sids, shas = set(used["audio_lock_ids"]), set(used["story_ids"]), set(used["sha256s"])
    meta_file = Path(audio_dir) / "_batch_meta.json"
    if meta_file.is_file():
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
        for info in (meta.get("items") or {}).values():
            if info.get("audio_lock_id"):
                locks.add(str(info["audio_lock_id"]))
            if info.get("story_id"):
                sids.add(str(info["story_id"]))
            if info.get("sha256"):
                shas.add(str(info["sha256"]))
    else:
        for idx, st in enumerate(sdata.get("stories") or [], 1):
            mp3 = Path(audio_dir) / f"story_{idx:02d}.mp3"
            if mp3.is_file():
                sid = str(st.get("story_id") or st.get("id") or f"story_{idx:02d}")
                if batch_id:
                    locks.add(f"{batch_id}__{sid}")
                sids.add(sid)
                shas.add(hashlib.sha256(mp3.read_bytes()).hexdigest())
    out = {"updatedAt": datetime.now(timezone.utc).isoformat(), "audio_lock_ids": sorted(locks), "story_ids": sorted(sids), "sha256s": sorted(shas)}
    up.write_text(json.dumps(out, indent=2), encoding="utf-8")
    try:
        api, repo_id, _ = get_api_and_repo()
        api.upload_file(path_or_fileobj=str(up), path_in_repo="state/used_audio_ids.json", repo_id=repo_id, repo_type="dataset")
    except Exception:
        pass
    print(f"Updated {used_path} ({len(locks)} audio locks, {len(sids)} story_ids).")


def sync_state(direction: str, local_path: str = "data/seen_news.json", remote_path: str = "state/seen_news.json"):
    from huggingface_hub import hf_hub_download
    api, repo_id, token = get_api_and_repo()
    lp = Path(local_path)
    if direction == "pull":
        try:
            dl = hf_hub_download(repo_id=repo_id, filename=remote_path, repo_type="dataset", token=token)
            lp.parent.mkdir(parents=True, exist_ok=True)
            lp.write_bytes(Path(dl).read_bytes())
            print(f"Pulled {remote_path} -> {local_path}")
        except Exception as exc:
            print(f"State pull skipped ({remote_path}): {exc}")
    else:
        if lp.is_file():
            api.upload_file(path_or_fileobj=str(lp), path_in_repo=remote_path, repo_id=repo_id, repo_type="dataset")
            print(f"Pushed {local_path} -> {remote_path}")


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
    if expected_batch_id:
        candidates.append(f"completed/{expected_batch_id}/")
    if expected_date:
        candidates.append(f"completed/{expected_date}/")
    candidates.append("completed/latest/")

    print(f"HF pull-completed: repo={repo_id}, expected_batch_id={expected_batch_id or '(none)'}, expected_date={expected_date or '(none)'}, expected_count={expected_count}, audio_dir={audio_dir}")
    chosen_prefix = ""
    meta = None
    for pref in candidates:
        meta_path = f"{pref}_batch_meta.json"
        pref_mp3s = sorted([
            f for f in files
            if f.startswith(pref)
            and f.endswith(".mp3")
            and (Path(f).name.startswith("story_") or Path(f).name.startswith("short_"))
        ])
        if meta_path not in files:
            if expected_batch_id and pref == f"completed/{expected_batch_id}/" and pref_mp3s:
                if not expected_count or len(pref_mp3s) >= expected_count:
                    print(f"Found {len(pref_mp3s)} MP3s in {pref} without _batch_meta.json; accepting active batch_id folder.")
                    chosen_prefix = pref
                    meta = {
                        "batch_id": expected_batch_id,
                        "istDate": expected_date,
                        "completedCount": len(pref_mp3s),
                        "failedItems": [],
                        "items": {},
                    }
                    break
            continue
        meta_local = hf_hub_download(repo_id=repo_id, filename=meta_path, repo_type="dataset", token=token)
        cand_meta = json.loads(Path(meta_local).read_text(encoding="utf-8"))
        cand_bid = str(cand_meta.get("batch_id") or "").strip()
        cand_date = str(cand_meta.get("istDate") or "").strip()
        if expected_batch_id and cand_bid and cand_bid != expected_batch_id:
            print(f"Skipping {pref}: batch_id={cand_bid} != expected {expected_batch_id}")
            continue
        if expected_batch_id and not cand_bid:
            if expected_date and cand_date and cand_date != expected_date:
                print(f"Skipping {pref}: empty batch_id and istDate={cand_date} != expected {expected_date}")
                continue
            if not pref_mp3s:
                print(f"Skipping {pref}: empty batch_id and no story_*.mp3/short_*.mp3 files found")
                continue
            print(f"Fallback match {pref}: _batch_meta.json has empty batch_id, but {len(pref_mp3s)} valid MP3s exist.")
        elif expected_date and cand_date and cand_date != expected_date:
            print(f"Skipping {pref}: istDate={cand_date} != expected {expected_date}")
            continue
        chosen_prefix = pref
        meta = cand_meta
        break

    if not chosen_prefix or meta is None:
        print(f"No matching _batch_meta.json found on HF for batch_id={expected_batch_id or 'any'} date={expected_date or 'latest'}.")
        return 1

    mp3_files = sorted([
        f for f in files
        if f.startswith(chosen_prefix)
        and f.endswith(".mp3")
        and (Path(f).name.startswith("story_") or Path(f).name.startswith("short_"))
    ])
    if not mp3_files:
        print(f"No story_*.mp3 or short_*.mp3 files found in {chosen_prefix} on HF.")
        return 1

    if meta.get("failedItems"):
        print(f"HF completed audio ({chosen_prefix}) has failedItems={meta.get('failedItems')}; not accepting incomplete batch.")
        return 1
    raw_completed = meta.get("completedCount")
    completed_count = len(mp3_files) if raw_completed is None else int(raw_completed)
    if expected_count and completed_count < expected_count:
        if chosen_prefix == "completed/latest/":
            print(f"Fallback {chosen_prefix}: accepting {len(mp3_files)} available valid MP3s (completedCount={completed_count}, expected={expected_count}).")
        else:
            print(f"HF completedCount={completed_count} < expected {expected_count} in {chosen_prefix}; waiting for full batch.")
            return 1

    used_path = Path("data/used_audio_ids.json")
    if "state/used_audio_ids.json" in files:
        try:
            udl = hf_hub_download(repo_id=repo_id, filename="state/used_audio_ids.json", repo_type="dataset", token=token)
            used_path.parent.mkdir(parents=True, exist_ok=True)
            used_path.write_bytes(Path(udl).read_bytes())
        except Exception:
            pass
    ok_lock, lock_reason = verify_audio_batch_lock(meta, expected_batch_id, load_used_audio_ids(used_path))
    if not ok_lock:
        print(f"❌ Audio ID Lock REJECTED batch: {lock_reason}")
        return 1

    out_dir = Path(audio_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    print(f"HF matched prefix={chosen_prefix} (batch_id={meta.get('batch_id')}): found {len(mp3_files)} MP3s: {[Path(f).name for f in mp3_files]}")

    count = 0
    for rf in mp3_files:
        dl = hf_hub_download(repo_id=repo_id, filename=rf, repo_type="dataset", token=token)
        dest = out_dir / Path(rf).name
        dest.write_bytes(Path(dl).read_bytes())
        print(f"  Downloaded {rf} -> {dest} ({dest.stat().st_size} bytes)")
        count += 1
    print(f"HF_AUDIO_PULLED={count} from {repo_id}/{chosen_prefix} -> {out_dir}")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["push-pending", "pull-pending", "pull-completed", "list-pending", "set-lock", "clear-lock", "mark-audio-used", "pull-state", "push-state"])
    parser.add_argument("--stories", default="stories.json")
    parser.add_argument("--session", default="daily")
    parser.add_argument("--date", default="")
    parser.add_argument("--audio-dir", default="audio")
    parser.add_argument("--owner", default="kaggle")
    parser.add_argument("--batch-id", default="")
    parser.add_argument("--local-path", default="data/seen_news.json")
    parser.add_argument("--remote-path", default="state/seen_news.json")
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
    elif args.action == "mark-audio-used":
        mark_audio_used(args.stories, args.audio_dir)
    elif args.action == "pull-state":
        sync_state("pull", args.local_path, args.remote_path)
    elif args.action == "push-state":
        sync_state("push", args.local_path, args.remote_path)
    else:
        raise SystemExit(pull_completed(args.stories, args.audio_dir))


if __name__ == "__main__":
    main()
