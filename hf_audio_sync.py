import argparse
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from huggingface_hub import HfApi, hf_hub_download


def get_api_and_repo():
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
    meta = {
        "istDate": ist_date,
        "session": session,
        "storyCount": len(data.get("stories") or []),
        "shortCount": len(data.get("shorts") or []),
        "uploadedAt": datetime.now(timezone.utc).isoformat(),
    }
    meta_path = sp.parent / "_hf_pending_meta.json"
    meta_path.write_text(json.dumps(meta, indent=2), encoding="utf-8")
    api.upload_file(path_or_fileobj=str(sp), path_in_repo="pending/stories.json", repo_id=repo_id, repo_type="dataset")
    api.upload_file(path_or_fileobj=str(meta_path), path_in_repo="pending/batch_meta.json", repo_id=repo_id, repo_type="dataset")
    meta_path.unlink(missing_ok=True)
    print(f"Uploaded pending/stories.json ({meta['storyCount']} stories, {meta['shortCount']} shorts) to HF dataset {repo_id}")


def pull_pending(stories_path: str, session: str):
    api, repo_id, token = get_api_and_repo()
    sp = Path(stories_path)
    sp.parent.mkdir(parents=True, exist_ok=True)
    dl = hf_hub_download(repo_id=repo_id, filename="pending/stories.json", repo_type="dataset", token=token)
    sp.write_bytes(Path(dl).read_bytes())
    data = json.loads(sp.read_text(encoding="utf-8"))
    print(f"Pulled pending/stories.json from {repo_id} ({len(data.get('stories') or [])} stories, {len(data.get('shorts') or [])} shorts, session={session})")


def pull_completed(stories_path: str, audio_dir: str):
    api, repo_id, token = get_api_and_repo()
    sp = Path(stories_path)
    expected_date = ""
    if sp.is_file():
        try:
            expected_date = str(json.loads(sp.read_text(encoding="utf-8")).get("istDate") or "")
        except Exception:
            pass
    try:
        files = api.list_repo_files(repo_id=repo_id, repo_type="dataset")
    except Exception as exc:
        print(f"HF repo {repo_id} not accessible yet: {exc}")
        return 1

    if "completed/latest/_batch_meta.json" not in files:
        print("No completed/latest/_batch_meta.json found on HF.")
        return 1

    meta_local = hf_hub_download(repo_id=repo_id, filename="completed/latest/_batch_meta.json", repo_type="dataset", token=token)
    meta = json.loads(Path(meta_local).read_text(encoding="utf-8"))
    if expected_date and meta.get("istDate") and meta.get("istDate") != expected_date:
        print(f"HF completed audio is from {meta.get('istDate')}, expected {expected_date}; skipping.")
        return 1

    out_dir = Path(audio_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    mp3_files = [f for f in files if f.startswith("completed/latest/") and f.endswith(".mp3")]
    if not mp3_files:
        print("No MP3 files found in completed/latest/ on HF.")
        return 1

    count = 0
    for rf in mp3_files:
        dl = hf_hub_download(repo_id=repo_id, filename=rf, repo_type="dataset", token=token)
        dest = out_dir / Path(rf).name
        dest.write_bytes(Path(dl).read_bytes())
        count += 1
    print(f"HF_AUDIO_PULLED={count} from {repo_id}/completed/latest -> {out_dir}")
    return 0


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=["push-pending", "pull-pending", "pull-completed"])
    parser.add_argument("--stories", default="stories.json")
    parser.add_argument("--session", default="daily")
    parser.add_argument("--audio-dir", default="audio")
    args = parser.parse_args()
    if args.action == "push-pending":
        push_pending(args.stories, args.session)
    elif args.action == "pull-pending":
        pull_pending(args.stories, args.session)
    else:
        raise SystemExit(pull_completed(args.stories, args.audio_dir))


if __name__ == "__main__":
    main()
