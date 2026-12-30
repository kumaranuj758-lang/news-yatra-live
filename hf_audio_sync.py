import argparse
import hashlib
import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path


def _branch_prefix() -> str:
    ref = (os.getenv("HF_BRANCH_REF") or os.getenv("GITHUB_REF_NAME") or "").strip()
    if not ref or ref == "main":
        return ""
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", ref).strip("_")
    return f"test/{safe}/" if safe else ""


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


def _norm_text(v) -> str:
    return re.sub(r"\s+", " ", str(v or "")).strip()


def compute_script_hash(item: dict) -> str:
    payload = {
        "headline": _norm_text(item.get("headline")),
        "script": _norm_text(item.get("anchorScript") or item.get("script") or item.get("tts_text") or ""),
        "points": [_norm_text(p) for p in (item.get("points") or [])],
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def get_item_story_id(item: dict) -> str:
    sid = str(item.get("story_id") or "").strip()
    if sid and not sid.isdigit():
        return sid
    iid = str(item.get("id") or "").strip()
    if iid and not iid.isdigit():
        return iid
    return ""


def push_pending(stories_path: str, session: str):
    api, repo_id, _ = get_api_and_repo()
    api.create_repo(repo_id=repo_id, repo_type="dataset", private=True, exist_ok=True)
    sp = Path(stories_path)
    data = json.loads(sp.read_text(encoding="utf-8"))
    batch_id = str(data.get("batch_id") or "").strip()
    if not batch_id:
        raise RuntimeError("push_pending: stories.json is missing required batch_id")
    ist_date = str(data.get("istDate") or "").strip()
    sess = str(data.get("session") or session or "").strip()
    if not sess:
        raise RuntimeError("push_pending: session is required")
    meta = {
        "batch_id": batch_id,
        "istDate": ist_date,
        "session": sess,
        "storyCount": len(data.get("stories") or []),
        "shortCount": len(data.get("shorts") or []),
        "uploadedAt": datetime.now(timezone.utc).isoformat(),
    }
    meta_path = sp.parent / "_hf_pending_meta.json"
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    pref = _branch_prefix()
    api.upload_file(path_or_fileobj=str(sp), path_in_repo=f"{pref}pending/{batch_id}/stories.json", repo_id=repo_id, repo_type="dataset")
    api.upload_file(path_or_fileobj=str(meta_path), path_in_repo=f"{pref}pending/{batch_id}/batch_meta.json", repo_id=repo_id, repo_type="dataset")
    manifest = data.get("manifest")
    if isinstance(manifest, dict):
        m_path = sp.parent / "_hf_pending_manifest.json"
        m_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
        api.upload_file(path_or_fileobj=str(m_path), path_in_repo=f"{pref}pending/{batch_id}/manifest.json", repo_id=repo_id, repo_type="dataset")
        m_path.unlink(missing_ok=True)
    meta_path.unlink(missing_ok=True)
    print(f"Uploaded {pref}pending/{batch_id}/stories.json (session={sess}, {meta['storyCount']} stories, {meta['shortCount']} shorts) to HF dataset {repo_id}")


def set_lock(owner: str, batch_id: str, ist_date: str = ""):
    bid = str(batch_id or "").strip()
    if not bid:
        raise RuntimeError("set_lock: batch_id is required")
    api, repo_id, _ = get_api_and_repo()
    pref = _branch_prefix()
    lock_path = Path("_hf_tts_lock.json")
    lock_path.write_text(json.dumps({"owner": owner, "batch_id": bid, "istDate": ist_date, "lockedAt": datetime.now(timezone.utc).isoformat()}), encoding="utf-8")
    api.upload_file(path_or_fileobj=str(lock_path), path_in_repo=f"{pref}pending/{bid}/tts_lock.json", repo_id=repo_id, repo_type="dataset")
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


def clear_lock(batch_id: str = ""):
    bid = str(batch_id or "").strip()
    if not bid:
        return
    api, repo_id, _ = get_api_and_repo()
    pref = _branch_prefix()
    try:
        api.delete_file(path_in_repo=f"{pref}pending/{bid}/tts_lock.json", repo_id=repo_id, repo_type="dataset")
    except Exception:
        pass


def set_active_batch(batch_id: str, session: str, branch: str = ""):
    from huggingface_hub import hf_hub_download
    bid = str(batch_id or "").strip()
    sess = str(session or "").strip()
    br = str(branch or os.getenv("GITHUB_REF_NAME") or "main").strip()
    if not bid or not sess:
        raise RuntimeError("set_active_batch: batch_id and session are required")
    api, repo_id, token = get_api_and_repo()
    pref = _branch_prefix()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    active_file = f"{pref}active_batch.json"

    if active_file in files:
        dl = hf_hub_download(repo_id=repo_id, filename=active_file, repo_type="dataset", token=token)
        existing = json.loads(Path(dl).read_text(encoding="utf-8"))
        prev_bid = str(existing.get("batch_id") or "").strip()
        if prev_bid and prev_bid != bid:
            done_meta = f"{pref}completed/{prev_bid}/_batch_meta.json"
            prev_done = False
            if done_meta in files:
                try:
                    cdl = hf_hub_download(repo_id=repo_id, filename=done_meta, repo_type="dataset", token=token)
                    cmeta = json.loads(Path(cdl).read_text(encoding="utf-8"))
                    prev_done = (
                        cmeta.get("batch_id") == prev_bid
                        and not cmeta.get("failedItems")
                        and int(cmeta.get("completedCount") or 0) >= int(cmeta.get("expectedCount") or 0) > 0
                    )
                except Exception:
                    prev_done = False
            if not prev_done:
                raise RuntimeError(
                    f"ACTIVE_BATCH_CONFLICT: Another batch is still pending in {active_file}: "
                    f"batch_id={prev_bid}, session={existing.get('session')}, branch={existing.get('branch')}. "
                    "Refusing to overwrite."
                )

    payload = {
        "batch_id": bid,
        "session": sess,
        "branch": br,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    tmp_p = Path("_hf_active_batch.json")
    tmp_p.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    api.upload_file(path_or_fileobj=str(tmp_p), path_in_repo=active_file, repo_id=repo_id, repo_type="dataset")
    tmp_p.unlink(missing_ok=True)
    print(f"Wrote {active_file} in {repo_id}: {json.dumps(payload)}")


def get_active_batch() -> dict:
    from huggingface_hub import hf_hub_download
    api, repo_id, token = get_api_and_repo()
    pref = _branch_prefix()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    active_file = f"{pref}active_batch.json"
    if active_file not in files:
        raise RuntimeError(f"{active_file} not found in HF repo {repo_id} (no fallback to latest/date/newest).")
    dl = hf_hub_download(repo_id=repo_id, filename=active_file, repo_type="dataset", token=token)
    data = json.loads(Path(dl).read_text(encoding="utf-8"))
    print(json.dumps(data, ensure_ascii=False))
    return data


def cancel_active_batch(batch_id: str):
    from huggingface_hub import hf_hub_download
    bid = str(batch_id or "").strip()
    if not bid:
        raise RuntimeError("cancel_active_batch: --batch-id is strictly required")
    api, repo_id, token = get_api_and_repo()
    pref = _branch_prefix()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    active_file = f"{pref}active_batch.json"
    if active_file not in files:
        print(f"No {active_file} present in {repo_id}; nothing to cancel.")
        return False
    dl = hf_hub_download(repo_id=repo_id, filename=active_file, repo_type="dataset", token=token)
    existing = json.loads(Path(dl).read_text(encoding="utf-8"))
    actual_bid = str(existing.get("batch_id") or "").strip()
    if actual_bid != bid:
        raise RuntimeError(
            f"CANCEL_MISMATCH: {active_file} has batch_id='{actual_bid}', "
            f"does not match entered batch_id='{bid}'. Refusing to cancel."
        )
    api.delete_file(path_in_repo=active_file, repo_id=repo_id, repo_type="dataset")
    lock_file = f"{pref}pending/{bid}/tts_lock.json"
    if lock_file in files:
        try:
            api.delete_file(path_in_repo=lock_file, repo_id=repo_id, repo_type="dataset")
        except Exception:
            pass
    print(f"Cancelled active_batch.json for exact batch_id={bid} in {repo_id}/{pref}")
    return True


def cleanup_batch(batch_id: str) -> dict:
    from huggingface_hub import hf_hub_download
    bid = str(batch_id or "").strip()
    if not bid:
        raise RuntimeError("cleanup_batch: --batch-id is strictly required")
    api, repo_id, token = get_api_and_repo()
    pref = _branch_prefix()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")

    cleared_active = False
    active_file = f"{pref}active_batch.json"
    if active_file in files:
        dl = hf_hub_download(repo_id=repo_id, filename=active_file, repo_type="dataset", token=token)
        existing = json.loads(Path(dl).read_text(encoding="utf-8"))
        actual_bid = str(existing.get("batch_id") or "").strip()
        if actual_bid == bid:
            api.delete_file(path_in_repo=active_file, repo_id=repo_id, repo_type="dataset")
            cleared_active = True
        else:
            print(f"Preserved {active_file} (belongs to different batch_id={actual_bid!r} != {bid!r})")

    completed_prefix = f"{pref}completed/{bid}/"
    pending_prefix = f"{pref}pending/{bid}/"
    deleted_completed = 0
    deleted_pending = 0
    for f in files:
        if f.startswith(completed_prefix):
            api.delete_file(path_in_repo=f, repo_id=repo_id, repo_type="dataset")
            deleted_completed += 1
        elif f.startswith(pending_prefix):
            api.delete_file(path_in_repo=f, repo_id=repo_id, repo_type="dataset")
            deleted_pending += 1

    print(
        f"HF cleanup-batch complete for batch_id={bid} in {repo_id}/{pref}: "
        f"deleted_completed={deleted_completed}, deleted_pending={deleted_pending}, cleared_active_batch={cleared_active}"
    )
    return {
        "batch_id": bid,
        "deleted_completed": deleted_completed,
        "deleted_pending": deleted_pending,
        "cleared_active_batch": cleared_active,
    }


def list_pending_batches():
    from huggingface_hub import hf_hub_download
    api, repo_id, token = get_api_and_repo()
    pref = _branch_prefix()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    p_root = f"{pref}pending/"
    metas = sorted([f for f in files if f.startswith(p_root) and f.endswith("/batch_meta.json") and len(f[len(pref):].split("/")) == 3])
    pending = []
    for mf in metas:
        dl = hf_hub_download(repo_id=repo_id, filename=mf, repo_type="dataset", token=token)
        meta = json.loads(Path(dl).read_text(encoding="utf-8"))
        bid = str(meta.get("batch_id") or "").strip()
        if not bid:
            continue
        done_meta = f"{pref}completed/{bid}/_batch_meta.json"
        is_done = False
        if done_meta in files:
            try:
                cdl = hf_hub_download(repo_id=repo_id, filename=done_meta, repo_type="dataset", token=token)
                cmeta = json.loads(Path(cdl).read_text(encoding="utf-8"))
                if cmeta.get("batch_id") == bid and not cmeta.get("failedItems"):
                    is_done = int(cmeta.get("completedCount") or 0) >= int(cmeta.get("expectedCount") or 0) > 0
            except Exception:
                pass
        if not is_done:
            pending.append(meta)
    print(json.dumps(pending, ensure_ascii=False))
    return pending


def pull_pending(stories_path: str, session: str = "", batch_id: str = ""):
    from huggingface_hub import hf_hub_download
    bid = str(batch_id or "").strip()
    if not bid:
        raise RuntimeError("pull_pending: --batch-id is strictly required (no fallback to newest/date folder)")
    api, repo_id, token = get_api_and_repo()
    files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    pref = _branch_prefix()
    target_file = f"{pref}pending/{bid}/stories.json"
    if target_file not in files:
        raise RuntimeError(f"pull_pending: {target_file} not found in HF repo {repo_id}")
    sp = Path(stories_path)
    sp.parent.mkdir(parents=True, exist_ok=True)
    dl = hf_hub_download(repo_id=repo_id, filename=target_file, repo_type="dataset", token=token)
    sp.write_bytes(Path(dl).read_bytes())
    data = json.loads(sp.read_text(encoding="utf-8"))
    if str(data.get("batch_id") or "").strip() != bid:
        raise RuntimeError(f"pull_pending: batch_id mismatch in {target_file}: got {data.get('batch_id')}, expected {bid}")
    if session and str(data.get("session") or "").strip() != session:
        raise RuntimeError(f"pull_pending: session mismatch in {target_file}: got {data.get('session')}, expected {session}")
    print(f"Pulled {target_file} from {repo_id} (batch_id={bid}, session={data.get('session')}, {len(data.get('stories') or [])} stories, {len(data.get('shorts') or [])} shorts)")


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
    exp_bid = str(expected_batch_id or "").strip()
    if not exp_bid:
        return False, "expected_batch_id is required"
    actual_batch = str(meta.get("batch_id") or "").strip()
    if not actual_batch or actual_batch != exp_bid:
        return False, f"batch_id mismatch: got '{actual_batch}', expected '{exp_bid}'"
    used_locks = set(used_ids.get("audio_lock_ids") or [])
    used_stories = set(used_ids.get("story_ids") or [])
    used_hashes = set(used_ids.get("sha256s") or [])
    same_batch_prefix = f"{exp_bid}__"
    items = meta.get("items") or {}
    for fname, info in items.items():
        if not isinstance(info, dict):
            continue
        lock_id = str(info.get("audio_lock_id") or "")
        sid = str(info.get("story_id") or "")
        sha = str(info.get("sha256") or "")
        if lock_id.startswith(same_batch_prefix) and lock_id in used_locks:
            continue
        if lock_id and lock_id in used_locks:
            return False, f"{fname} audio_lock_id={lock_id} already exists in used_audio_ids.json"
        if sid and not sid.isdigit() and sid in used_stories:
            return False, f"{fname} story_id={sid} already exists in used_audio_ids.json"
        if sha and sha in used_hashes:
            return False, f"{fname} sha256={sha[:12]} already exists in used_audio_ids.json"
    return True, "ok"


def verify_manifest_py(stories_data: dict, audio_dir: str, manifest: dict | None = None, expected_batch_id: str = "", expected_session: str = "") -> dict:
    errors = []
    missing_ids = []
    mismatch_ids = []
    edited_ids = []

    bid = str(stories_data.get("batch_id") or "").strip()
    sess = str(stories_data.get("session") or "").strip()
    if not bid:
        errors.append("missing batch_id in stories.json")
    if expected_batch_id and bid != expected_batch_id:
        mismatch_ids.append(f"batch_id:{bid}!={expected_batch_id}")
        errors.append(f"batch_id mismatch: got {bid}, expected {expected_batch_id}")
    if expected_session and sess != expected_session:
        mismatch_ids.append(f"session:{sess}!={expected_session}")
        errors.append(f"session mismatch: got {sess}, expected {expected_session}")

    m = manifest if isinstance(manifest, dict) else stories_data.get("manifest")
    if not isinstance(m, dict) or not isinstance(m.get("items"), dict):
        errors.append("missing manifest")
        m_items = {}
    else:
        if m.get("batch_id") != bid:
            mismatch_ids.append(f"manifest.batch_id:{m.get('batch_id')}!={bid}")
            errors.append(f"manifest batch_id mismatch: {m.get('batch_id')} != {bid}")
        m_items = m.get("items") or {}

    adir = Path(audio_dir)
    for kind, lst in (("story", stories_data.get("stories") or []), ("short", stories_data.get("shorts") or [])):
        for it in lst:
            sid = get_item_story_id(it)
            if not sid:
                missing_ids.append(f"missing_story_id({kind})")
                errors.append(f"Missing permanent story_id on {kind}")
                continue
            entry = m_items.get(sid)
            if not isinstance(entry, dict):
                missing_ids.append(f"manifest:{sid}")
                errors.append(f"Manifest missing {sid}")
                continue
            if entry.get("status") == "invalidated":
                edited_ids.append(sid)
                errors.append(f"Script invalidated for {sid}")
            cur_sh = compute_script_hash(it)
            if entry.get("script_hash") != cur_sh:
                edited_ids.append(sid)
                errors.append(f"Script edited for {sid}")
            mp3 = adir / f"{sid}.mp3"
            if not mp3.is_file() or mp3.stat().st_size <= 5120:
                missing_ids.append(f"audio:{sid}.mp3")
                errors.append(f"Missing audio {sid}.mp3")
            else:
                cur_ah = hashlib.sha256(mp3.read_bytes()).hexdigest()
                if not entry.get("audio_hash"):
                    mismatch_ids.append(f"audio_hash_missing:{sid}")
                    errors.append(f"Manifest missing audio_hash for {sid}")
                elif entry.get("audio_hash") != cur_ah:
                    mismatch_ids.append(f"audio_hash:{sid}")
                    errors.append(f"Audio hash mismatch for {sid}.mp3")

    return {
        "ok": not (errors or missing_ids or mismatch_ids or edited_ids),
        "batch_id": bid,
        "session": sess,
        "missingIds": sorted(set(missing_ids)),
        "mismatchIds": sorted(set(mismatch_ids)),
        "editedIds": sorted(set(edited_ids)),
        "errors": errors,
    }


def mark_audio_used(stories_path: str, audio_dir: str, used_path: str = "data/used_audio_ids.json"):
    sp = Path(stories_path)
    sdata = json.loads(sp.read_text(encoding="utf-8")) if sp.is_file() else {}
    batch_id = str(sdata.get("batch_id") or "").strip()
    if not batch_id:
        raise RuntimeError("mark_audio_used: batch_id is required")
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
        for it in (sdata.get("stories") or []) + (sdata.get("shorts") or []):
            sid = get_item_story_id(it)
            if not sid:
                continue
            mp3 = Path(audio_dir) / f"{sid}.mp3"
            if mp3.is_file():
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


def pull_completed(stories_path: str, audio_dir: str, batch_id: str = ""):
    from huggingface_hub import hf_hub_download
    sp = Path(stories_path)
    if not sp.is_file():
        print(f"ERROR: stories.json not found at {stories_path}")
        return 1
    sdata = json.loads(sp.read_text(encoding="utf-8"))
    expected_batch_id = str(batch_id or sdata.get("batch_id") or "").strip()
    if not expected_batch_id:
        print("ERROR: batch_id is missing (strict ID mode: no fallback to latest or date folders).")
        return 1
    expected_session = str(sdata.get("session") or "").strip()
    expected_ids = [get_item_story_id(it) for it in (sdata.get("stories") or []) + (sdata.get("shorts") or [])]
    if any(not x for x in expected_ids) or not expected_ids:
        print("ERROR: missing permanent story_id in stories.json.")
        return 1

    api, repo_id, token = get_api_and_repo()
    try:
        files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    except Exception as exc:
        print(f"HF repo {repo_id} not accessible yet: {exc}")
        return 1

    pref = _branch_prefix()
    chosen_prefix = f"{pref}completed/{expected_batch_id}/"
    meta_path = f"{chosen_prefix}_batch_meta.json"
    print(f"HF pull-completed (strict ID): repo={repo_id}, prefix={chosen_prefix}, expected_ids={len(expected_ids)}, audio_dir={audio_dir}")
    if meta_path not in files:
        print(f"Waiting: {meta_path} not found on HF yet.")
        return 1

    meta_local = hf_hub_download(repo_id=repo_id, filename=meta_path, repo_type="dataset", token=token)
    meta = json.loads(Path(meta_local).read_text(encoding="utf-8"))
    actual_bid = str(meta.get("batch_id") or "").strip()
    if actual_bid != expected_batch_id:
        print(f"ERROR: {meta_path} batch_id='{actual_bid}' != expected '{expected_batch_id}'.")
        return 1
    if meta.get("failedItems"):
        print(f"ERROR: {meta_path} has failedItems={meta.get('failedItems')}.")
        return 1

    missing_remote = [f"{sid}.mp3" for sid in expected_ids if f"{chosen_prefix}{sid}.mp3" not in files]
    if missing_remote:
        print(f"Waiting: missing {len(missing_remote)} MP3(s) in {chosen_prefix}: {missing_remote}")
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
        print(f"ERROR: Audio ID Lock REJECTED batch: {lock_reason}")
        return 1

    out_dir = Path(audio_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    for sid in expected_ids:
        rf = f"{chosen_prefix}{sid}.mp3"
        dl = hf_hub_download(repo_id=repo_id, filename=rf, repo_type="dataset", token=token)
        dest = out_dir / f"{sid}.mp3"
        dest.write_bytes(Path(dl).read_bytes())
        print(f"  Downloaded {rf} -> {dest} ({dest.stat().st_size} bytes)")

    manifest_obj = None
    manifest_rf = f"{chosen_prefix}manifest.json"
    if manifest_rf in files:
        mdl = hf_hub_download(repo_id=repo_id, filename=manifest_rf, repo_type="dataset", token=token)
        manifest_obj = json.loads(Path(mdl).read_text(encoding="utf-8"))
        (out_dir.parent / "manifest.json").write_text(json.dumps(manifest_obj, indent=2, ensure_ascii=False), encoding="utf-8")
    else:
        manifest_obj = sdata.get("manifest")

    # Merge audio_hashes from meta/manifest if manifest on disk didn't have them yet
    if isinstance(manifest_obj, dict) and isinstance(manifest_obj.get("items"), dict):
        items_meta = meta.get("items") or {}
        for sid in expected_ids:
            entry = manifest_obj["items"].get(sid)
            info = items_meta.get(f"{sid}.mp3") or {}
            if isinstance(entry, dict) and not entry.get("audio_hash") and info.get("sha256"):
                entry["audio_hash"] = info["sha256"]
                entry["status"] = "audio_ready"

    v = verify_manifest_py(sdata, str(out_dir), manifest_obj, expected_batch_id, expected_session)
    if not v["ok"]:
        print(f"ERROR: Manifest/ID verification failed: {json.dumps(v, ensure_ascii=False)}")
        return 1

    print(f"HF_AUDIO_PULLED={len(expected_ids)} from {repo_id}/{chosen_prefix} -> {out_dir}")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["push-pending", "pull-pending", "pull-completed", "list-pending", "set-lock", "clear-lock", "set-active-batch", "get-active-batch", "cancel-batch", "cleanup-batch", "mark-audio-used", "pull-state", "push-state", "verify-manifest"])
    parser.add_argument("--stories", default="stories.json")
    parser.add_argument("--session", default="")
    parser.add_argument("--date", default="")
    parser.add_argument("--audio-dir", default="audio")
    parser.add_argument("--owner", default="kaggle")
    parser.add_argument("--batch-id", default="")
    parser.add_argument("--branch", default="")
    parser.add_argument("--local-path", default="data/seen_news.json")
    parser.add_argument("--remote-path", default="state/seen_news.json")
    args = parser.parse_args()
    if args.action == "push-pending":
        push_pending(args.stories, args.session)
    elif args.action == "pull-pending":
        pull_pending(args.stories, args.session, args.date_or_batch if hasattr(args, "date_or_batch") else args.batch_id)
    elif args.action == "list-pending":
        list_pending_batches()
    elif args.action == "set-lock":
        set_lock(args.owner, args.batch_id, args.date)
    elif args.action == "clear-lock":
        clear_lock(args.batch_id)
    elif args.action == "set-active-batch":
        try:
            set_active_batch(args.batch_id, args.session, args.branch)
        except RuntimeError as exc:
            print(f"ERROR: {exc}")
            raise SystemExit(2)
    elif args.action == "get-active-batch":
        get_active_batch()
    elif args.action == "cancel-batch":
        cancel_active_batch(args.batch_id)
    elif args.action == "cleanup-batch":
        cleanup_batch(args.batch_id)
    elif args.action == "mark-audio-used":
        mark_audio_used(args.stories, args.audio_dir)
    elif args.action == "pull-state":
        sync_state("pull", args.local_path, args.remote_path)
    elif args.action == "push-state":
        sync_state("push", args.local_path, args.remote_path)
    elif args.action == "verify-manifest":
        sdata = json.loads(Path(args.stories).read_text(encoding="utf-8"))
        m_file = Path(args.audio_dir).parent / "manifest.json"
        m_obj = json.loads(m_file.read_text(encoding="utf-8")) if m_file.is_file() else sdata.get("manifest")
        res = verify_manifest_py(sdata, args.audio_dir, m_obj, args.batch_id, args.session)
        print(json.dumps(res, ensure_ascii=False))
        raise SystemExit(0 if res["ok"] else 1)
    else:
        raise SystemExit(pull_completed(args.stories, args.audio_dir, args.batch_id))


if __name__ == "__main__":
    main()
