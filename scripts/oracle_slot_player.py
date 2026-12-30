#!/usr/bin/env python3
"""Lightweight Oracle VPS scheduler for exact-time IST slot playback."""

import argparse
import json
import os
import shlex
import subprocess
import sys
import time
from datetime import datetime, timezone, timedelta

IST = timezone(timedelta(hours=5, minutes=30))
DEFAULT_QUEUE_PATH = "/home/ubuntu/news_yatra/queue/live_queue.json"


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

    if play_cmd_template:
        cmd_str = play_cmd_template.format(
            video=shlex.quote(video_path),
            slot_key=shlex.quote(slot_key),
            batch_id=shlex.quote(batch_id),
        )
        subprocess.run(cmd_str, shell=True, check=True)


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
    return triggered


def main():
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
