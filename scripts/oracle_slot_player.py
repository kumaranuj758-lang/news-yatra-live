#!/usr/bin/env python3
"""Lightweight Oracle VPS scheduler for exact-time IST slot playback."""

import argparse
import json
import os
import random
import shlex
import subprocess
import sys
import time
from datetime import datetime, timezone, timedelta

IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_QUEUE_PATH = "/home/ubuntu/news_yatra/queue/live_queue.json"


def load_dotenv_if_present():
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    env_path = os.path.join(repo_root, ".env")
    if not os.path.isfile(env_path):
        return
    try:
        with open(env_path, "r", encoding="utf-8") as fh:
            for line in fh:
                s = line.strip()
                if not s or s.startswith("#") or "=" not in s:
                    continue
                k, v = s.split("=", 1)
                k = k.strip()
                v = v.strip().strip('"').strip("'")
                if k and k not in os.environ:
                    os.environ[k] = v
    except OSError:
        pass


def load_json(path, default):
    if not os.path.exists(path):
        return default
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def save_json_atomic(path, data):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp_path = f"{path}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp_path, path)


def find_ready_slots(queue_items, played_state, now_ms, queue_dir):
    ready = []
    for item in queue_items:
        if not isinstance(item, dict):
            continue
        slot_key = str(item.get("slotKey") or item.get("id") or "").strip()
        batch_id = str(item.get("batchId") or item.get("batch_id") or "").strip()
        if not slot_key:
            continue
        dedup_key = f"{batch_id}__{slot_key}"
        if dedup_key in played_state:
            continue

        slot_start_ms = item.get("slotStartMs")
        if slot_start_ms is None:
            continue
        try:
            slot_start_ms = int(slot_start_ms)
        except (TypeError, ValueError):
            continue

        slot_end_ms = item.get("slotEndMs")
        if slot_end_ms is not None:
            try:
                slot_end_ms = int(slot_end_ms)
            except (TypeError, ValueError):
                slot_end_ms = None

        if now_ms < slot_start_ms:
            continue
        if slot_end_ms is not None and now_ms >= slot_end_ms:
            continue

        asset_name = str(item.get("liveAssetName") or item.get("assetName") or "").strip()
        if not asset_name:
            continue
        video_path = os.path.join(queue_dir, asset_name)
        if not os.path.isfile(video_path) or os.path.getsize(video_path) <= 0:
            continue

        ready.append({
            "dedupKey": dedup_key,
            "slotKey": slot_key,
            "batchId": batch_id,
            "videoPath": video_path,
            "slotStartMs": slot_start_ms,
            "slotEndMs": slot_end_ms,
            "item": item,
        })
    ready.sort(key=lambda x: x["slotStartMs"])
    return ready


def probe_stream_compatible(video_path):
    try:
        res = subprocess.run(
            [
                "ffprobe", "-v", "error",
                "-show_entries", "stream=codec_type,codec_name,width,height,r_frame_rate,sample_rate",
                "-of", "json", video_path,
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=True,
        )
        info = json.loads(res.stdout or "{}")
        streams = info.get("streams") or []
        v = next((s for s in streams if s.get("codec_type") == "video"), None)
        a = next((s for s in streams if s.get("codec_type") == "audio"), None)
        if not v or not a:
            return False
        if v.get("codec_name") != "h264" or a.get("codec_name") != "aac":
            return False
        if str(a.get("sample_rate") or "") != "44100":
            return False
        if int(v.get("height") or 0) > 1080:
            return False
        fps_raw = str(v.get("r_frame_rate") or "30/1")
        num, _, den = fps_raw.partition("/")
        fps = float(num) / float(den or 1) if float(den or 1) else 0.0
        return 24.0 <= fps <= 60.0
    except Exception:
        return False


def build_rtmp_ffmpeg_cmd(video_path, rtmp_url, use_copy=None):
    if use_copy is None:
        use_copy = probe_stream_compatible(video_path)
    if use_copy:
        return (
            f'ffmpeg -hide_banner -loglevel warning -stats -re -stream_loop -1 -i {shlex.quote(video_path)} '
            f'-c:v copy -c:a copy -f flv {shlex.quote(rtmp_url)}'
        )
    return (
        f'ffmpeg -hide_banner -loglevel warning -stats -re -stream_loop -1 -i {shlex.quote(video_path)} '
        '-c:v libx264 -preset ultrafast -tune zerolatency '
        '-b:v 2500k -minrate 2500k -maxrate 2500k -bufsize 5000k '
        '-g 60 -keyint_min 60 -sc_threshold 0 '
        f'-c:a aac -b:a 128k -ar 44100 -f flv {shlex.quote(rtmp_url)}'
    )


def stop_duplicate_ffmpeg_processes():
    subprocess.run(["pkill", "-f", "ffmpeg"], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def trigger_slot(slot_info, play_cmd_template="", current_slot_path=None):
    video_path = slot_info["videoPath"]
    slot_key = slot_info["slotKey"]
    batch_id = slot_info["batchId"]
    now_ist = datetime.now(IST).isoformat()
    print(f"[{now_ist}] [PLAY] Triggering slotKey={slot_key} batchId={batch_id} file={video_path}", flush=True)

    if current_slot_path:
        save_json_atomic(current_slot_path, {
            "slotKey": slot_key,
            "batchId": batch_id,
            "videoPath": video_path,
            "triggeredAtIst": now_ist,
            "slotStartMs": slot_info["slotStartMs"],
            "slotEndMs": slot_info["slotEndMs"],
        })

    rtmp_url = (os.getenv("YOUTUBE_RTMP_URL") or "").strip()
    if not rtmp_url and os.getenv("YOUTUBE_STREAM_KEY"):
        rtmp_url = f"rtmp://a.rtmp.youtube.com/live2/{os.getenv('YOUTUBE_STREAM_KEY').strip()}"

    if play_cmd_template:
        stop_duplicate_ffmpeg_processes()
        cmd_str = play_cmd_template.format(
            video=shlex.quote(video_path),
            slot_key=shlex.quote(slot_key),
            batch_id=shlex.quote(batch_id),
        )
        subprocess.run(cmd_str, shell=True, check=True)
    elif rtmp_url:
        stop_duplicate_ffmpeg_processes()
        cmd_str = build_rtmp_ffmpeg_cmd(video_path, rtmp_url)
        repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        log_path = os.path.join(repo_root, "live.log")
        with open(log_path, "ab") as log_fh:
            proc = subprocess.Popen(
                cmd_str,
                shell=True,
                stdout=log_fh,
                stderr=subprocess.STDOUT,
                start_new_session=True,
            )
        print(f"[{now_ist}] [RTMP] Started ffmpeg PID={proc.pid} -> {log_path}", flush=True)


def find_overnight_replay_candidates(queue_items, queue_dir):
    candidates = []
    seen_paths = set()
    ordered = sorted(
        [it for it in queue_items if isinstance(it, dict)],
        key=lambda x: (int(x.get("slotStartMs") or 0), str(x.get("slotKey") or x.get("id") or "")),
    )
    for item in ordered:
        asset_name = str(item.get("liveAssetName") or item.get("assetName") or "").strip()
        if not asset_name or not os.path.basename(asset_name).startswith("live_"):
            continue
        video_path = os.path.join(queue_dir, asset_name)
        if not os.path.isfile(video_path) or os.path.getsize(video_path) <= 0:
            continue
        if video_path in seen_paths:
            continue
        seen_paths.add(video_path)
        slot_key = str(item.get("slotKey") or item.get("id") or os.path.basename(asset_name)).strip()
        batch_id = str(item.get("batchId") or item.get("batch_id") or "").strip()
        candidates.append({
            "dedupKey": f"overnight_replay::{os.path.basename(asset_name)}",
            "slotKey": slot_key,
            "batchId": batch_id,
            "videoPath": video_path,
            "slotStartMs": item.get("slotStartMs"),
            "slotEndMs": item.get("slotEndMs"),
            "item": item,
            "isOvernightReplay": True,
        })
    if not candidates and os.path.isdir(queue_dir):
        for fname in sorted(os.listdir(queue_dir)):
            if not (fname.startswith("live_") and fname.endswith(".mp4")):
                continue
            video_path = os.path.join(queue_dir, fname)
            if os.path.isfile(video_path) and os.path.getsize(video_path) > 0:
                candidates.append({
                    "dedupKey": f"overnight_replay::{fname}",
                    "slotKey": fname,
                    "batchId": "overnight",
                    "videoPath": video_path,
                    "slotStartMs": None,
                    "slotEndMs": None,
                    "item": {},
                    "isOvernightReplay": True,
                })
    return candidates


OVERNIGHT_ACCENT_COLORS = ["#1E3A8A", "#7C2D12", "#064E3B", "#581C87", "#831843"]


def _classify_overnight_bucket(clip):
    cat = str(clip.get("category") or clip.get("bucket") or "").strip().lower()
    state = str(clip.get("state") or "").strip().lower()
    loc = str(clip.get("location") or "").strip().lower()
    if any(k in cat for k in ("bollywood", "social", "entertainment", "बॉलीवुड", "सोशल")):
        return "bollywoodSocial"
    if "jharkhand" in state or "jharkhand" in cat or "झारखंड" in loc or "झारखंड" in cat:
        return "jharkhand"
    if "bihar" in state or "bihar" in cat or "बिहार" in loc or "बिहार" in cat:
        return "bihar"
    return "topDay"


def build_overnight_replay_plan(clips, ist_date, ist_hour):
    """Build deterministic hourly overnight replay plan (max 50 clips: 20 top, 15 Bihar, 10 Jharkhand, 5 Bollywood/Social)."""
    valid_clips = [c for c in (clips or []) if isinstance(c, dict)]
    rng = random.Random(f"{ist_date}:{int(ist_hour)}")
    buckets = {"topDay": [], "bihar": [], "jharkhand": [], "bollywoodSocial": []}
    for clip in valid_clips:
        buckets[_classify_overnight_bucket(clip)].append(clip)
    for key in buckets:
        rng.shuffle(buckets[key])

    quotas = [("topDay", 20), ("bihar", 15), ("jharkhand", 10), ("bollywoodSocial", 5)]
    selected = []
    used_ids = set()
    counts = {"topDay": 0, "bihar": 0, "jharkhand": 0, "bollywoodSocial": 0}
    for key, limit in quotas:
        taken = buckets[key][:limit]
        for item in taken:
            ident = id(item)
            if ident not in used_ids:
                used_ids.add(ident)
                selected.append(item)
                counts[key] += 1

    if len(selected) < 50:
        leftover = [c for c in valid_clips if id(c) not in used_ids]
        rng.shuffle(leftover)
        for item in leftover:
            if len(selected) >= 50:
                break
            used_ids.add(id(item))
            selected.append(item)

    display_hour = 12 if int(ist_hour) % 24 == 0 else int(ist_hour) % 24
    hourly_banner = f"रात के {display_hour} बजे की बड़ी ख़बरें"
    accent = OVERNIGHT_ACCENT_COLORS[int(ist_hour) % len(OVERNIGHT_ACCENT_COLORS)]
    return {
        "istDate": str(ist_date),
        "istHour": int(ist_hour),
        "hourlyBannerText": hourly_banner,
        "frameAccentColor": accent,
        "clips": selected,
        "counts": counts,
    }


def cleanup_expired_queue_files(queue_dir, queue_items, current_slot_path=None, max_age_hours=72, now_ms=None):
    """Safely remove expired (>72h) queue MP4/temp files without touching active, queued, or overnight_alert.mp4."""
    if not queue_dir or not os.path.isdir(queue_dir):
        return []
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    cutoff_sec = (now_ms / 1000.0) - (max_age_hours * 3600)
    protected = {"overnight_alert.mp4"}
    for it in (queue_items or []):
        if isinstance(it, dict):
            asset = str(it.get("liveAssetName") or it.get("assetName") or "").strip()
            if asset:
                protected.add(os.path.basename(asset))
    if current_slot_path and os.path.isfile(current_slot_path):
        cur = load_json(current_slot_path, {})
        if isinstance(cur, dict) and cur.get("videoPath"):
            protected.add(os.path.basename(str(cur["videoPath"])))
    removed = []
    for fname in sorted(os.listdir(queue_dir)):
        if fname in protected:
            continue
        if not (fname.endswith(".mp4") or fname.endswith(".part") or fname.endswith(".tmp")):
            continue
        fpath = os.path.join(queue_dir, fname)
        if not os.path.isfile(fpath):
            continue
        try:
            mtime = os.path.getmtime(fpath)
            if fname.endswith((".part", ".tmp")) or mtime < cutoff_sec:
                os.remove(fpath)
                reason = "stray temp file" if fname.endswith((".part", ".tmp")) else f">{max_age_hours}h expired"
                print(f"[Cleanup] Removed {fpath} ({reason})", flush=True)
                removed.append(fpath)
        except Exception:
            pass
    return removed


def run_tick(queue_path, state_path, now_ms=None, play_cmd_template=""):
    if now_ms is None:
        now_ms = int(time.time() * 1000)
    queue_dir = os.path.dirname(os.path.abspath(queue_path))
    queue_items = load_json(queue_path, [])
    if not isinstance(queue_items, list):
        return []
    played_state = load_json(state_path, {})
    if not isinstance(played_state, dict):
        played_state = {}

    current_slot_path = os.path.join(queue_dir, "current_slot.json")
    ready = find_ready_slots(queue_items, played_state, now_ms, queue_dir)
    triggered = []
    for slot_info in ready:
        trigger_slot(slot_info, play_cmd_template=play_cmd_template, current_slot_path=current_slot_path)
        played_state[slot_info["dedupKey"]] = {
            "slotKey": slot_info["slotKey"],
            "batchId": slot_info["batchId"],
            "videoPath": slot_info["videoPath"],
            "playedAtIst": datetime.now(IST).isoformat(),
            "playedAtMs": now_ms,
        }
        save_json_atomic(state_path, played_state)
        triggered.append(slot_info["dedupKey"])

    if not triggered:
        ist_now = datetime.fromtimestamp(now_ms / 1000.0, tz=IST)
        if 0 <= ist_now.hour < 5:
            overnight_alert = os.path.join(queue_dir, "overnight_alert.mp4")
            candidates = find_overnight_replay_candidates(queue_items, queue_dir)
            if os.path.isfile(overnight_alert) and os.path.getsize(overnight_alert) > 0:
                candidates.insert(0, {
                    "dedupKey": "overnight_alert::overnight_alert.mp4",
                    "slotKey": "overnight_alert",
                    "batchId": "overnight_alert",
                    "videoPath": overnight_alert,
                    "slotStartMs": None,
                    "slotEndMs": None,
                    "item": {},
                    "isOvernightReplay": True,
                })
            if candidates:
                plan = build_overnight_replay_plan(
                    candidates,
                    ist_now.strftime("%Y-%m-%d"),
                    ist_now.hour,
                )
                ordered_candidates = plan["clips"] or candidates
                replay_meta = played_state.get("__overnight_replay__") or {}
                last_idx = int(replay_meta.get("lastIndex", -1))
                next_idx = (last_idx + 1) % len(ordered_candidates)
                chosen = ordered_candidates[next_idx]
                chosen["hourlyBannerText"] = plan["hourlyBannerText"]
                chosen["frameAccentColor"] = plan["frameAccentColor"]
                trigger_slot(chosen, play_cmd_template=play_cmd_template, current_slot_path=current_slot_path)
                played_state["__overnight_replay__"] = {
                    "lastIndex": next_idx,
                    "lastVideo": chosen["videoPath"],
                    "istDate": ist_now.strftime("%Y-%m-%d"),
                    "istHour": ist_now.hour,
                    "hourlyBannerText": plan["hourlyBannerText"],
                    "frameAccentColor": plan["frameAccentColor"],
                    "playedAtIst": ist_now.isoformat(),
                    "playedAtMs": now_ms,
                }
                save_json_atomic(state_path, played_state)
                triggered.append(chosen["dedupKey"])
    if triggered:
        cleanup_expired_queue_files(queue_dir, queue_items, current_slot_path=current_slot_path, now_ms=now_ms)
    return triggered


def main():
    load_dotenv_if_present()
    parser = argparse.ArgumentParser(description="Oracle VPS exact-time IST slot player")
    parser.add_argument("--queue-path", default=os.environ.get("ORACLE_QUEUE_PATH", DEFAULT_QUEUE_PATH))
    parser.add_argument("--state-path", default=os.environ.get("ORACLE_STATE_PATH", ""))
    parser.add_argument("--interval", type=int, default=60, help="Poll interval in seconds (default: 60)")
    parser.add_argument("--once", action="store_true", help="Run one check and exit")
    args = parser.parse_args()

    state_path = args.state_path or os.path.join(os.path.dirname(os.path.abspath(args.queue_path)), "played_slots.json")
    play_cmd = os.environ.get("ORACLE_PLAY_CMD", "").strip()

    if args.once:
        run_tick(args.queue_path, state_path, play_cmd_template=play_cmd)
        return

    print(f"[oracle_slot_player] Watching {args.queue_path} every {args.interval}s...", flush=True)
    while True:
        try:
            run_tick(args.queue_path, state_path, play_cmd_template=play_cmd)
        except Exception as exc:
            print(f"[oracle_slot_player] Error during tick: {exc}", file=sys.stderr, flush=True)
        time.sleep(max(5, args.interval))


if __name__ == "__main__":
    main()
